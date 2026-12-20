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
#include "sdkconfig.h"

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

static void hook_snapshot(obda_il_vehicle_t *out)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    uint64_t now = mono_ms(NULL);
    if (CAN_READS_ON && s_can_ready) {
        (void)obda_vs_refresh(&s_vs, &s_reader_port, now);
    }
    obda_vs_snapshot(&s_vs, mono_ms(NULL), out);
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
    (void)obda_vs_init(&s_vs, NULL); /* defaults: `unverified`, bench check (OWNER-ACTIONS) */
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

    const obda_cmd_vehicle_hooks_t hooks = {hook_snapshot, hook_report, hook_poll};
    obda_cmd_service_set_vehicle_hooks(&hooks);
    ESP_LOGI(TAG, "vehicle state ready (%u compiled profiles, CAN reads %s)", (unsigned)OBDA_PROFILES_COUNT,
             s_can_ready ? "on" : "off");
    return err;
}
