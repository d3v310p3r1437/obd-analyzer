/* SECURITY-REVIEW: ESP-IDF glue of the vehicle-state service (see obda_vehicle_service.h). */
#include "obda_vehicle_service.h"

#include <string.h>

#include "esp_attr.h"
#include "esp_log.h"
#include "esp_private/esp_clk.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "obda_can_twai.h"
#include "obda_cmd_service.h"
#include "obda_gnss.h"
#include "obda_profiles.h"
#include "obda_vident.h"
#include "obda_vread.h"
#include "obda_vstate.h"
#include "obda_startmod.h"
#include "driver/gpio.h"
#include "sdkconfig.h"

/* Wired inputs of a remote-start install (obda_vstate.h). Compiled in every build; read only
 * with CONFIG_OBDA_STARTMOD and a pin set. All active low, `unverified` (PCB input stage, P3-08). */
#if defined(CONFIG_OBDA_STARTMOD)
#define W_IGN CONFIG_OBDA_WIRED_IGN_GPIO
#define W_STATUS CONFIG_OBDA_WIRED_STATUS_GPIO
#define W_HANDBRAKE CONFIG_OBDA_WIRED_HANDBRAKE_GPIO
#define W_DOORS CONFIG_OBDA_WIRED_DOORS_GPIO
#define W_HOOD CONFIG_OBDA_WIRED_HOOD_GPIO
#define W_BRAKE CONFIG_OBDA_WIRED_BRAKE_GPIO
#else
#define W_IGN (-1)
#define W_STATUS (-1)
#define W_HANDBRAKE (-1)
#define W_DOORS (-1)
#define W_HOOD (-1)
#define W_BRAKE (-1)
#endif

/* Compiled in every build (so CI checks it), used only with the option on. */
#if CONFIG_OBDA_CMD_CAN_EXECUTOR
#define CAN_READS_ON 1
#define OBD_TX CONFIG_OBDA_VEHICLE_OBD_TX
#define OBD_RX CONFIG_OBDA_VEHICLE_OBD_RX
#if CONFIG_OBDA_VEHICLE_PROFILE_REQUIRE_CALID
#define REQUIRE_CALID true
#else
#define REQUIRE_CALID false
#endif
#else
#define CAN_READS_ON 0
#define OBD_TX 0x7E0
#define OBD_RX 0x7E8
#define REQUIRE_CALID true
#endif

static const char *TAG = "obda_vehicle";

#define IDENT_RETRY_MS 10000u /* between VIN/CALID attempts */
#define IDENT_ATTEMPTS 3u     /* per ignition cycle */
#define SEL_MAGIC 0x4F425653u /* "OBVS" */

/* Survives deep sleep, lost on a power loss (then a moved device starts without a profile). */
typedef struct {
    uint32_t magic;
    uint32_t index;
    char sha256[65];
} rtc_selection_t;

RTC_DATA_ATTR static rtc_selection_t s_rtc_sel;
RTC_DATA_ATTR static obda_power_sm_t s_power_sm;
RTC_DATA_ATTR static uint32_t s_power_magic;

static SemaphoreHandle_t s_lock;
static obda_vs_t s_vs;
static bool s_can_ready;
static obda_vread_t s_reader;
static obda_vs_reader_t s_reader_port;
static const obda_profile_entry_t *s_entry; /* selected entry, NULL = none */
static const obda_profile_t *s_profile;

static const int k_wired_gpio[OBDA_VS_WIRED_COUNT] = {
    [OBDA_VS_WIRED_IGNITION] = W_IGN,           [OBDA_VS_WIRED_MODULE_RUNNING] = W_STATUS,
    [OBDA_VS_WIRED_HANDBRAKE] = W_HANDBRAKE,     [OBDA_VS_WIRED_DOORS_CLOSED] = W_DOORS,
    [OBDA_VS_WIRED_HOOD_CLOSED] = W_HOOD,       [OBDA_VS_WIRED_BRAKE] = W_BRAKE,
};
/* Brake edge (pressed) seen by the interrupt since the last sample: a short press between two
 * samples still counts as "pressed since" (obda_vstate.h BRAKE). */
static volatile bool s_brake_edge;

static void IRAM_ATTR brake_isr(void *arg)
{
    (void)arg;
    s_brake_edge = true;
}
/* Manual-gearbox reservation (obda_startmod.h). RAM only: a reboot never leaves a car reserved. */
static obda_mt_resv_t s_mt;
static bool s_ident_done;     /* this ignition cycle: a result that will not change */
static uint8_t s_ident_tries; /* this ignition cycle */
static bool s_ident_has_last;
static uint64_t s_ident_last_ms;

static uint64_t mono_ms(void *user)
{
    (void)user;
    return esp_clk_rtc_time() / 1000u; /* the clock of obda_power / obda_interlock */
}

/* ---- profile selection ---- */

static void select_profile(const obda_profile_entry_t *entry, size_t index, const char *how)
{
    if (obda_vs_set_profile(&s_vs, entry) != OBDA_OK) {
        entry = NULL;
    }
    s_entry = entry;
    s_profile = entry != NULL ? entry->profile : NULL;
    if (entry != NULL && entry->content_sha256 != NULL && strlen(entry->content_sha256) < sizeof s_rtc_sel.sha256) {
        s_rtc_sel.magic = SEL_MAGIC;
        s_rtc_sel.index = (uint32_t)index;
        strcpy(s_rtc_sel.sha256, entry->content_sha256);
    } else {
        memset(&s_rtc_sel, 0, sizeof s_rtc_sel);
    }
    if (entry != NULL) {
        ESP_LOGI(TAG, "profile %s (%s)", entry->profile->id != NULL ? entry->profile->id : "?", how);
    } else {
        ESP_LOGI(TAG, "no profile (%s): STATUS/LOCATE only", how);
    }
}

static void restore_selection(void)
{
    if (s_rtc_sel.magic != SEL_MAGIC) {
        return;
    }
    s_rtc_sel.sha256[sizeof s_rtc_sel.sha256 - 1u] = '\0';
    const obda_profile_entry_t *e = obda_vsel_find(obda_profiles, s_rtc_sel.index, s_rtc_sel.sha256);
    if (e == NULL) {
        memset(&s_rtc_sel, 0, sizeof s_rtc_sel); /* other firmware tables: select again */
        return;
    }
    select_profile(e, s_rtc_sel.index, "kept across deep sleep");
}

/*
 * Once per ignition cycle, ignition on only (rule 4): VIN/CALID -> profile. Runs also when a
 * profile was kept across deep sleep, so a device moved to another car loses it (obda_vsel_after_ident).
 * Caller holds s_lock.
 */
static void ident_step(uint64_t now)
{
    if (!obda_vs_power_allows_reads(&s_vs, now)) {
        if (s_vs.power_seen && s_vs.power.state != OBDA_POWER_DRIVING) {
            s_ident_done = false; /* parked: the next ignition cycle identifies again */
            s_ident_tries = 0u;
            s_ident_has_last = false;
        }
        return;
    }
    if (!CAN_READS_ON || !s_can_ready || s_ident_done || s_ident_tries >= IDENT_ATTEMPTS ||
        (s_ident_has_last && now - s_ident_last_ms < IDENT_RETRY_MS)) {
        return;
    }
    s_ident_tries++;
    s_ident_has_last = true;
    s_ident_last_ms = now;
    const obda_profile_ecu_t obd = {"obd", OBD_TX, OBD_RX, OBD_TX > 0x7FF, true};
    obda_vident_t id;
    obda_err_t err = obda_vident_read(&s_reader_port, &obd, &id);
    obda_vsel_t sel = {OBDA_VSEL_NONE, NULL, 0u, false, false};
    if (err == OBDA_OK) {
        sel = obda_vsel_select(obda_profiles, &id, REQUIRE_CALID);
    } else {
        ESP_LOGW(TAG, "vehicle identification not read (%s, try %u)", obda_err_name(err), (unsigned)s_ident_tries);
    }
    memset(&id, 0, sizeof id);
    bool last = s_ident_tries >= IDENT_ATTEMPTS;
    if (err == OBDA_OK || last) {
        s_ident_done = true;
    }
    const obda_profile_entry_t *next = obda_vsel_after_ident(s_entry, err, &sel, last);
    if (next == s_entry) {
        return;
    }
    if (next != NULL) {
        select_profile(next, sel.index, sel.by_calid ? (sel.by_wmi ? "calid+wmi" : "calid") : "wmi");
    } else {
        select_profile(NULL, 0u, err == OBDA_OK ? obda_vsel_status_name(sel.status) : "not identified");
    }
}

/* ---- command-service hooks (called with the command service's lock held) ---- */

static void wired_setup(void)
{
    for (int i = 0; i < (int)OBDA_VS_WIRED_COUNT; i++) {
        int pin = k_wired_gpio[i];
        if (pin < 0) {
            continue;
        }
        bool brake = i == (int)OBDA_VS_WIRED_BRAKE;
        const gpio_config_t in = {
            .pin_bit_mask = 1ull << (pin & 63),
            .mode = GPIO_MODE_INPUT,
            .pull_up_en = GPIO_PULLUP_ENABLE,
            .pull_down_en = GPIO_PULLDOWN_DISABLE,
            .intr_type = brake ? GPIO_INTR_NEGEDGE : GPIO_INTR_DISABLE, /* low = pressed */
        };
        if (gpio_config(&in) != ESP_OK) {
            ESP_LOGW(TAG, "wired input %d not set up: stays unknown", i);
            continue;
        }
        if (brake) {
            esp_err_t e = gpio_install_isr_service(0);
            if ((e != ESP_OK && e != ESP_ERR_INVALID_STATE) ||
                gpio_isr_handler_add((gpio_num_t)pin, brake_isr, NULL) != ESP_OK) {
                /* sampled only: a press shorter than a sample may be missed */
                ESP_LOGW(TAG, "brake edge interrupt not set up");
            }
        }
    }
}

/* Samples the wired inputs and advances the manual reservation. Under s_lock. */
static void wired_sample(uint64_t now)
{
    bool any = false;
    if (s_brake_edge) {
        s_brake_edge = false;
        (void)obda_vs_on_wired(&s_vs, OBDA_VS_WIRED_BRAKE, OBDA_YES, now); /* latched press */
    }
    for (int i = 0; i < (int)OBDA_VS_WIRED_COUNT; i++) {
        int pin = k_wired_gpio[i];
        if (pin < 0) {
            continue;
        }
        any = true;
        bool low = gpio_get_level((gpio_num_t)pin) == 0;
        /* low = ignition on / running / handbrake on / door open / hood open */
        bool closed_input = i == (int)OBDA_VS_WIRED_DOORS_CLOSED || i == (int)OBDA_VS_WIRED_HOOD_CLOSED;
        obda_tristate_t v = (low != closed_input) ? OBDA_YES : OBDA_NO;
        (void)obda_vs_on_wired(&s_vs, (obda_vs_wired_t)i, v, now);
    }
    if (!any) {
        return;
    }
    obda_il_vehicle_t snap;
    obda_il_config_t il;
    obda_il_config_default(&il);
    obda_vs_snapshot(&s_vs, now, &snap);
    bool hood_readable = W_HOOD >= 0 || (s_profile != NULL && (s_profile->caps & OBDA_PROFILE_CAP_HOOD) != 0u);
    obda_mt_inputs_t in = {
        snap.engine_running.value,
        snap.handbrake_on.value,
        snap.doors_closed.value,
        snap.hood_closed.value,
        hood_readable,
        obda_il_speed_state(&snap, &il, now) == OBDA_IL_SPEED_STATE_STILL ? OBDA_YES : OBDA_UNKNOWN,
    };
    obda_mt_state_t before = s_mt.state;
    obda_mt_state_t after = obda_mt_update(&s_mt, &in, now);
    if (after != before) {
        ESP_LOGI(TAG, "manual reservation %d -> %d", (int)before, (int)after);
    }
}

static void hook_snapshot(obda_il_vehicle_t *out)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    uint64_t now = mono_ms(NULL);
    if (CAN_READS_ON && s_can_ready) {
        (void)obda_vs_refresh(&s_vs, &s_reader_port, now);
    }
    wired_sample(mono_ms(NULL));
    obda_vs_snapshot(&s_vs, mono_ms(NULL), out);
    out->mt_reserved = obda_mt_reserved(&s_mt);
    xSemaphoreGive(s_lock);
}

/* Without reading the car: the re-checks while a plan or a relay start runs (no bus). */
static void hook_peek(obda_il_vehicle_t *out)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    wired_sample(mono_ms(NULL));
    obda_vs_snapshot(&s_vs, mono_ms(NULL), out);
    out->mt_reserved = obda_mt_reserved(&s_mt);
    xSemaphoreGive(s_lock);
}

static void hook_report(const obda_pipe_exec_request_t *req, obda_pipe_exec_result_t *out)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    obda_vs_report(&s_vs, (req != NULL && req->cmd != NULL) ? req->cmd->id : OBDA_CMD_COUNT, mono_ms(NULL), out);
    xSemaphoreGive(s_lock);
}

static const obda_profile_t *hook_poll(void)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    wired_sample(mono_ms(NULL));
    ident_step(mono_ms(NULL));
    const obda_profile_t *p = s_profile;
    xSemaphoreGive(s_lock);
    return p;
}

/* ---- feed ---- */

void obda_vehicle_service_power_sample(bool battery_valid, uint32_t battery_mv, obda_tristate_t can_active,
                                       obda_tristate_t motion)
{
    if (s_lock == NULL) {
        return;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    obda_power_input_t in = {mono_ms(NULL), battery_valid, battery_mv, can_active, motion};
    obda_power_transition_t tr;
    if (obda_power_update(&s_power_sm, &in, &tr) == OBDA_OK) {
        obda_vs_power_t sample = {in.now_ms, battery_valid, battery_mv, can_active, obda_power_state(&s_power_sm)};
        (void)obda_vs_on_power(&s_vs, &sample);
        if (tr.changed) {
            ESP_LOGI(TAG, "power %s -> %s (%s)", obda_power_state_name(tr.from), obda_power_state_name(tr.to),
                     obda_power_reason_name(tr.reason));
        }
    }
    xSemaphoreGive(s_lock);
}

void obda_vehicle_service_gnss_rmc(const char *sentence)
{
    if (s_lock == NULL || sentence == NULL) {
        return;
    }
    obda_gnss_fix_t fix;
    memset(&fix, 0, sizeof fix);
    if (obda_nmea_parse_rmc(sentence, &fix) != OBDA_OK) {
        return;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    (void)obda_vs_on_gnss(&s_vs, &fix, mono_ms(NULL));
    xSemaphoreGive(s_lock);
    /* Trusted wall time for command expiry (command-protocol.md section 10.3): only a real 'A' fix.
     * Outside s_lock: the command service takes its own lock and calls back into our hooks. */
    uint32_t unix_s;
    if (obda_nmea_rmc_time(sentence, &unix_s) == OBDA_OK) {
        obda_cmd_service_set_wall_time(unix_s, true);
    }
}

obda_err_t obda_vehicle_service_start(void)
{
    if (s_lock != NULL) {
        return OBDA_ERR_RATE_LIMITED;
    }
    s_lock = xSemaphoreCreateMutex();
    if (s_lock == NULL) {
        return OBDA_ERR_NOT_IMPLEMENTED;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    obda_vs_config_t vcfg;
    obda_vs_config_default(&vcfg); /* `unverified`, bench check (OWNER-ACTIONS) */
    vcfg.can_reads = CAN_READS_ON != 0; /* a profile speed signal is a standstill source only then */
    (void)obda_vs_init(&s_vs, &vcfg);
    (void)obda_mt_init(&s_mt, 0u, mono_ms(NULL));
    wired_setup();
    if (s_power_magic != SEL_MAGIC || obda_power_state(&s_power_sm) == OBDA_POWER_DRIVING ||
        s_power_sm.last_ms > mono_ms(NULL)) {
        /* cold boot, a state that must not survive a reset, or a clock that restarted: parked,
         * never DRIVING (obda_power.h) */
        (void)obda_power_init(&s_power_sm, NULL, mono_ms(NULL));
        s_power_magic = SEL_MAGIC;
    }
    obda_err_t err = OBDA_OK;
    if (CAN_READS_ON) {
        obda_can_bus_t bus;
        obda_vread_config_t rcfg;
        obda_vread_config_default(&rcfg); /* `unverified` timings: bench check */
        if (obda_can_twai_init() != OBDA_OK) {
            err = OBDA_ERR_NOT_IMPLEMENTED;
        } else {
            obda_can_twai_bus(&bus);
            /* Shares the executor's 10/s rate; both run under the command service's lock. */
            if (obda_vread_init(&s_reader, &bus, &rcfg, obda_cmd_service_can_rate(), mono_ms, NULL) == OBDA_OK) {
                obda_vread_port(&s_reader, &s_reader_port);
                s_can_ready = true;
            } else {
                err = OBDA_ERR_NOT_IMPLEMENTED;
            }
        }
    }
    restore_selection();
    xSemaphoreGive(s_lock);

    const obda_cmd_vehicle_hooks_t hooks = {hook_snapshot, hook_report, hook_poll, hook_peek};
    obda_cmd_service_set_vehicle_hooks(&hooks);
    ESP_LOGI(TAG, "vehicle state ready (%u compiled profiles, CAN reads %s)", (unsigned)OBDA_PROFILES_COUNT,
             s_can_ready ? "on" : "off");
    return err;
}
