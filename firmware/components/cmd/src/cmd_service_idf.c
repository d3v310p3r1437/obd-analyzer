/* SECURITY-REVIEW: ESP-IDF glue for the command pipeline (see obda_cmd_service.h). */
#include "obda_cmd_service.h"

#include <string.h>

#include "esp_log.h"
#include "esp_private/esp_clk.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "nvs_flash.h"
#include "obda_cmd_clock.h"
#include "obda_cmd_pipeline.h"
#include "obda_cmd_store_nvs.h"
#include "obda_modem_port.h"
#include "obda_can_twai.h"
#include "obda_cmd_exec.h"
#include "obda_startmod.h"
#include "obda_startmod_exec.h"
#include "obda_relay_start.h"
#include "driver/gpio.h"
#include "sdkconfig.h"

#include <stdio.h>

/* Compiled in every build (so CI checks it), used only with the option on. */
#if CONFIG_OBDA_CMD_CAN_EXECUTOR
#define CAN_EXECUTOR_ON 1
#else
#define CAN_EXECUTOR_ON 0
#endif

/* Remote-start module (P4-04): compiled in every build, used only with CONFIG_OBDA_STARTMOD and an
 * output pin. Every value `unverified` until the bench check (docs/OWNER-ACTIONS.md). */
#if defined(CONFIG_OBDA_STARTMOD) && CONFIG_OBDA_STARTMOD_OUT_GPIO >= 0
#define STARTMOD_ON 1
#define STARTMOD_GPIO CONFIG_OBDA_STARTMOD_OUT_GPIO
#define STARTMOD_PULSES CONFIG_OBDA_STARTMOD_PULSES
#define STARTMOD_PULSE_MS CONFIG_OBDA_STARTMOD_PULSE_MS
#else
#define STARTMOD_ON 0
#define STARTMOD_GPIO (-1)
#define STARTMOD_PULSES 0
#define STARTMOD_PULSE_MS 0
#endif
#if defined(CONFIG_OBDA_STARTMOD_COMPUSTAR)
#define STARTMOD_KIND OBDA_SM_COMPUSTAR
#elif defined(CONFIG_OBDA_STARTMOD_GENERIC)
#define STARTMOD_KIND OBDA_SM_GENERIC_PULSE
#elif defined(CONFIG_OBDA_STARTMOD_DIRECT_RELAY)
#define STARTMOD_KIND OBDA_SM_DIRECT_RELAY
#else
#define STARTMOD_KIND OBDA_SM_DIRECTED
#endif
#if defined(CONFIG_OBDA_TRANSMISSION_AUTOMATIC)
#define STARTMOD_TRANS OBDA_IL_TRANS_AUTOMATIC
#elif defined(CONFIG_OBDA_TRANSMISSION_MANUAL)
#define STARTMOD_TRANS OBDA_IL_TRANS_MANUAL
#else
#define STARTMOD_TRANS OBDA_IL_TRANS_UNKNOWN
#endif
/* Owner decision 2026-12-24: manual remote start only on an install that opted in. */
#if defined(CONFIG_OBDA_MANUAL_REMOTE_START_OPT_IN)
#define MANUAL_OPT_IN true
#else
#define MANUAL_OPT_IN false
#endif

/* The device's own relay stage (T2 rev-B). Pins come with the PCB (P3-08); `unverified`. */
#if defined(CONFIG_OBDA_STARTMOD_DIRECT_RELAY)
#define RELAY_PIN_IGN1 CONFIG_OBDA_RELAY_IGN1_GPIO
#define RELAY_PIN_IGN2 CONFIG_OBDA_RELAY_IGN2_GPIO
#define RELAY_PIN_ACC CONFIG_OBDA_RELAY_ACC_GPIO
#define RELAY_PIN_START CONFIG_OBDA_RELAY_START_GPIO
#define RELAY_PIN_BYPASS CONFIG_OBDA_RELAY_BYPASS_GPIO
#define RELAY_PIN_START_SENSE CONFIG_OBDA_RELAY_START_SENSE_GPIO
#define RELAY_PIN_BRAKE CONFIG_OBDA_WIRED_BRAKE_GPIO
#define RELAY_PIN_TACH CONFIG_OBDA_WIRED_STATUS_GPIO
/* The starter readback is required: without it every start would end in FAULT. */
#define RELAY_ON                                                                                                       \
    (RELAY_PIN_IGN1 >= 0 && RELAY_PIN_IGN2 >= 0 && RELAY_PIN_ACC >= 0 && RELAY_PIN_START >= 0 &&                     \
     RELAY_PIN_BRAKE >= 0 && RELAY_PIN_TACH >= 0 && RELAY_PIN_START_SENSE >= 0)
#if defined(CONFIG_OBDA_RELAY_HW_TIMER_FITTED)
#define RELAY_HW_TIMER true
#else
#define RELAY_HW_TIMER false
#endif
#else
#define RELAY_PIN_IGN1 (-1)
#define RELAY_PIN_IGN2 (-1)
#define RELAY_PIN_ACC (-1)
#define RELAY_PIN_START (-1)
#define RELAY_PIN_BYPASS (-1)
#define RELAY_PIN_START_SENSE (-1)
#define RELAY_PIN_BRAKE (-1)
#define RELAY_PIN_TACH (-1)
#define RELAY_ON 0
#define RELAY_HW_TIMER false
#endif

static const char *TAG = "obda_cmd";

#define OUTBOX_LEN 4u

typedef struct {
    char topic[OBDA_PIPE_TOPIC_MAX];
    char payload[OBDA_PIPE_JSON_MAX];
    size_t len;
} outbox_msg_t;

static SemaphoreHandle_t s_lock;
static obda_pipe_t s_pipe;
static obda_il_config_t s_config;
static obda_il_vehicle_t s_vehicle;
static obda_clock_t s_clock; /* trusted wall time (GNSS), command-protocol.md section 10.3 */
static obda_clock_update_t s_clock_last = OBDA_CLOCK_FORGOTTEN; /* logged only when it changes */
static outbox_msg_t s_outbox[OUTBOX_LEN];
static size_t s_out_head;
static size_t s_out_count;
static bool s_in_flight;

/* ---- platform ---- */

static uint64_t mono_ms(void *user)
{
    (void)user;
    return esp_clk_rtc_time() / 1000u; /* RTC time keeps counting in deep sleep */
}

static bool wall_s(void *user, uint32_t *now)
{
    return obda_clock_now(&s_clock, mono_ms(user), now);
}

static obda_cmd_vehicle_hooks_t s_hooks; /* vehicle-state service; all NULL = none */

static void vehicle(void *user, obda_il_vehicle_t *out)
{
    (void)user;
    if (s_hooks.snapshot != NULL) {
        s_hooks.snapshot(out);
        return;
    }
    *out = s_vehicle;
}

/* Vehicle snapshot without reading the car (wired inputs only, no bus); all unknown without it. */
static void peek(obda_il_vehicle_t *out)
{
    memset(out, 0, sizeof *out);
    if (s_hooks.peek != NULL) {
        s_hooks.peek(out);
    }
}

/* Start of the plan or relay sequence that runs now (obda_il_continue's since_ms). */
static uint64_t s_seq_since_ms;
static obda_cmd_id_t s_seq_cmd = OBDA_CMD_COUNT;

/* Re-check between the steps of a running sequence (finding C). Under s_lock (execute). */
static bool seq_may_continue(obda_cmd_id_t id)
{
    const obda_cmd_def_t *cmd = obda_cmd_get(id);
    if (cmd == NULL) {
        return false;
    }
    obda_il_vehicle_t v;
    peek(&v);
    uint64_t now = esp_clk_rtc_time() / 1000u;
    obda_il_reason_t r = obda_il_continue(cmd, &v, &s_config, s_pipe.cfg.profile, s_seq_since_ms, now);
    if (r != OBDA_IL_ALLOW) {
        ESP_LOGW(TAG, "%s stopped mid-sequence: %s", cmd->name, obda_il_reason_name(r));
        return false;
    }
    return true;
}

static bool exec_may_continue(void *user, const obda_cmd_plan_t *plan)
{
    (void)user;
    return plan != NULL && seq_may_continue(plan->cmd);
}

static bool relay_may_continue(void *user)
{
    (void)user;
    return seq_may_continue(s_seq_cmd);
}

static obda_cmd_exec_t s_exec;
static obda_pipe_executor_t s_exec_port;
static obda_sm_router_t s_sm_router;
static obda_relay_t s_relay;
static bool s_relay_ready;

static const int k_relay_pin[OBDA_RELAY_COUNT] = {
    [OBDA_RELAY_IGN1] = RELAY_PIN_IGN1,   [OBDA_RELAY_IGN2] = RELAY_PIN_IGN2,     [OBDA_RELAY_ACC] = RELAY_PIN_ACC,
    [OBDA_RELAY_START] = RELAY_PIN_START, [OBDA_RELAY_BYPASS] = RELAY_PIN_BYPASS,
};

/* Coils through the driver: high = on. BYPASS is the iDatalink's (-) input: low = on. */
static obda_err_t relay_set(void *user, obda_relay_out_t out, bool on)
{
    (void)user;
    if ((unsigned)out >= (unsigned)OBDA_RELAY_COUNT) {
        return OBDA_ERR_INVALID_ARG;
    }
    int pin = k_relay_pin[out];
    if (pin < 0) {
        return out == OBDA_RELAY_BYPASS && !on ? OBDA_OK : OBDA_ERR_INVALID_ARG;
    }
    uint32_t level = out == OBDA_RELAY_BYPASS ? (on ? 0u : 1u) : (on ? 1u : 0u);
    return gpio_set_level((gpio_num_t)pin, level) == ESP_OK ? OBDA_OK : OBDA_ERR_INVALID_ARG;
}

static obda_err_t relay_read_back(void *user, obda_relay_out_t out, bool *on)
{
    (void)user;
    if (out != OBDA_RELAY_START || RELAY_PIN_START_SENSE < 0) {
        return OBDA_ERR_NOT_IMPLEMENTED;
    }
    *on = gpio_get_level((gpio_num_t)RELAY_PIN_START_SENSE) == 0; /* contact closed pulls low, `unverified` */
    return OBDA_OK;
}

/* The stage's tach comparator, read directly (fast, no bus): low = running. */
static obda_tristate_t relay_engine(void *user)
{
    (void)user;
    if (RELAY_PIN_TACH < 0) {
        return OBDA_UNKNOWN;
    }
    return gpio_get_level((gpio_num_t)RELAY_PIN_TACH) == 0 ? OBDA_YES : OBDA_NO;
}

static bool relay_battery(void *user, uint32_t *mv)
{
    (void)user;
    obda_il_vehicle_t v;
    memset(&v, 0, sizeof v);
    if (s_hooks.snapshot == NULL) {
        return false;
    }
    s_hooks.snapshot(&v);
    uint64_t now = esp_clk_rtc_time() / 1000u;
    if (!v.battery_valid || v.battery_at_ms > now || now - v.battery_at_ms > 5000u) {
        return false;
    }
    *mv = v.battery_mv;
    return true;
}

static void sm_sleep_relay(void *user, uint32_t ms)
{
    (void)user;
    vTaskDelay(pdMS_TO_TICKS(ms));
}

static obda_err_t relay_setup(void)
{
    uint64_t mask = 0u;
    for (int i = 0; i < (int)OBDA_RELAY_COUNT; i++) {
        if (k_relay_pin[i] >= 0) {
            mask |= 1ull << (k_relay_pin[i] & 63);
            /* off before the pin turns into an output */
            gpio_set_level((gpio_num_t)k_relay_pin[i], i == (int)OBDA_RELAY_BYPASS ? 1u : 0u);
        }
    }
    const gpio_config_t out = {
        .pin_bit_mask = mask,
        .mode = GPIO_MODE_OUTPUT,
        .pull_up_en = GPIO_PULLUP_DISABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    if (mask == 0u || gpio_config(&out) != ESP_OK) {
        return OBDA_ERR_NOT_IMPLEMENTED;
    }
    uint64_t in_mask = 0u;
    /* The brake is the vehicle service's wired input (edge interrupt, obda_vehicle_service). */
    const int inputs[] = {RELAY_PIN_START_SENSE, RELAY_PIN_TACH};
    for (size_t i = 0; i < sizeof inputs / sizeof inputs[0]; i++) {
        if (inputs[i] >= 0) {
            in_mask |= 1ull << (inputs[i] & 63);
        }
    }
    const gpio_config_t in = {
        .pin_bit_mask = in_mask,
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    if (in_mask != 0u && gpio_config(&in) != ESP_OK) {
        return OBDA_ERR_NOT_IMPLEMENTED;
    }
    const obda_relay_port_t port = {NULL,         relay_set,     relay_read_back,   sm_sleep_relay,
                                    relay_engine, relay_battery, relay_may_continue};
    if (obda_relay_init(&s_relay, &port) != OBDA_OK) {
        return OBDA_ERR_INVALID_ARG;
    }
    obda_relay_release(&s_relay);
    s_relay_ready = true;
    return OBDA_OK;
}

static uint64_t s_relay_started_ms; /* presses before this start are not a takeover */

/* Once a second from the watchdog, under s_lock: stall release and brake takeover. */
static void relay_watch(obda_il_rs_action_t action, uint64_t now)
{
    if (!s_relay_ready) {
        return;
    }
    if (action == OBDA_IL_RS_ENDED_ENGINE_OFF || action == OBDA_IL_RS_START_FAILED) {
        obda_relay_release(&s_relay);
    }
    if (!s_relay.latched) {
        return;
    }
    if (obda_relay_tick(&s_relay, now)) {
        ESP_LOGW(TAG, "relay stage: engine not running, outputs released");
        return;
    }
    /* Brake pressed now, or a press latched since the start (edge interrupt). `unverified` */
    obda_il_vehicle_t v;
    peek(&v);
    uint64_t t = esp_clk_rtc_time() / 1000u;
    bool pressed = (v.brake_pressed.value == OBDA_YES && v.brake_pressed.at_ms <= t &&
                    t - v.brake_pressed.at_ms <= (uint64_t)s_config.state_max_age_ms) ||
                   (v.brake_press_seen && v.brake_press_ms >= s_relay_started_ms);
    if (!pressed) {
        return;
    }
    /* Finding A: the first press after our start, before any motion, is the driver's takeover
     * (an automatic cannot leave P without it), with or without a car speed. Never while moving. */
    obda_tristate_t still = obda_il_takeover_still(&s_pipe.vol.history, &v, &s_config, t);
    if (obda_relay_on_brake(&s_relay, OBDA_YES, still)) {
        ESP_LOGI(TAG, "relay stage: brake at standstill, outputs released (takeover)");
    }
}
static obda_pipe_executor_t s_sm_port; /* execute NULL = no module */

static obda_err_t sm_set_level(void *user, bool high)
{
    (void)user;
    return gpio_set_level((gpio_num_t)STARTMOD_GPIO, high ? 1u : 0u) == ESP_OK ? OBDA_OK : OBDA_ERR_INVALID_ARG;
}

static void sm_sleep(void *user, uint32_t ms)
{
    (void)user;
    vTaskDelay(pdMS_TO_TICKS(ms));
}

/* Output pin at its inactive level, then the router (module pulses here, CAN plans inside). */
static obda_err_t startmod_setup(void)
{
    obda_sm_spec_t spec;
    if (obda_sm_spec_default(STARTMOD_KIND, &spec) != OBDA_OK) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (STARTMOD_PULSES > 0) {
        spec.start_pulses = (uint8_t)STARTMOD_PULSES;
        spec.stop_pulses = (uint8_t)STARTMOD_PULSES;
    }
    if (STARTMOD_PULSE_MS > 0) {
        spec.pulse_ms = (uint16_t)STARTMOD_PULSE_MS;
    }
    if (obda_sm_spec_check(&spec) != OBDA_OK) {
        return OBDA_ERR_INVALID_ARG;
    }
    const gpio_config_t out = {
        .pin_bit_mask = STARTMOD_GPIO >= 0 ? (1ull << (STARTMOD_GPIO & 63)) : 0ull,
        .mode = GPIO_MODE_OUTPUT_OD,
        .pull_up_en = GPIO_PULLUP_DISABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    /* Inactive level first (open drain released = high for an active-low input). */
    gpio_set_level((gpio_num_t)STARTMOD_GPIO, spec.output_active_low ? 1u : 0u);
    if (gpio_config(&out) != ESP_OK) {
        return OBDA_ERR_NOT_IMPLEMENTED;
    }
    gpio_set_level((gpio_num_t)STARTMOD_GPIO, spec.output_active_low ? 1u : 0u);
    const obda_sm_output_t port = {NULL, sm_set_level, sm_sleep};
    if (obda_sm_router_init(&s_sm_router, &port, s_exec_port.execute != NULL ? &s_exec_port : NULL) != OBDA_OK) {
        return OBDA_ERR_INVALID_ARG;
    }
    obda_sm_router_port(&s_sm_router, &s_sm_port);
    s_config.start_module = spec;
    s_config.remote_start_module_present = true;
    ESP_LOGI(TAG, "remote-start module %s, %u pulse(s), gearbox %d", obda_sm_kind_name(spec.kind),
             (unsigned)spec.start_pulses, (int)STARTMOD_TRANS);
    return OBDA_OK;
}

/*
 * With CONFIG_OBDA_CMD_CAN_EXECUTOR off (default) nothing runs: every command answers
 * UNSUPPORTED and nothing reaches the bus. With it on, the CAN executor; the log has only the
 * outcome names and the step index (no ids, no data).
 */
static void execute(void *user, const obda_pipe_exec_request_t *req, obda_pipe_exec_result_t *out)
{
    (void)user;
    s_seq_since_ms = mono_ms(NULL);
    s_seq_cmd = (req != NULL && req->plan != NULL) ? req->plan->cmd : OBDA_CMD_COUNT;
    if (req != NULL && req->plan != NULL && req->plan->kind == OBDA_PLAN_NONE && s_hooks.report != NULL) {
        s_hooks.report(req, out); /* STATUS / LOCATE: no bus */
        return;
    }
    if (req != NULL && req->plan != NULL && req->plan->kind == OBDA_PLAN_RELAY_SEQ) {
        if (!RELAY_ON || !s_relay_ready) {
            out->status = OBDA_SMS_STATUS_UNSUPPORTED;
            return;
        }
        if (req->plan->relay.start) {
            s_relay_started_ms = s_seq_since_ms;
        }
        obda_relay_run_t rr = obda_relay_run(&s_relay, req->plan);
        out->status = obda_relay_run_status(rr);
        ESP_LOGI(TAG, "relay plan %s: %s", req->cmd != NULL ? req->cmd->name : "?", obda_relay_run_name(rr));
        return;
    }
    if (req != NULL && req->plan != NULL && req->plan->kind == OBDA_PLAN_MODULE_PULSES) {
        if (!STARTMOD_ON || s_sm_port.execute == NULL) {
            out->status = OBDA_SMS_STATUS_UNSUPPORTED;
            return;
        }
        s_sm_port.execute(s_sm_port.user, req, out);
        ESP_LOGI(TAG, "module plan %s: %d", req->cmd != NULL ? req->cmd->name : "?", (int)s_sm_router.last);
        return;
    }
    if (!CAN_EXECUTOR_ON || s_exec_port.execute == NULL) {
        out->status = OBDA_SMS_STATUS_UNSUPPORTED;
        return;
    }
    s_exec_port.execute(s_exec_port.user, req, out);
    if (req != NULL && req->plan != NULL && req->plan->kind == OBDA_PLAN_CAN_STEPS) {
        const obda_exec_report_t *r = &s_exec.last;
        ESP_LOGI(TAG, "plan %s: %s step %u/%u nrc 0x%02X tp %s%s%s", req->cmd != NULL ? req->cmd->name : "?",
                 obda_exec_status_name(r->status), (unsigned)r->failed_step, (unsigned)req->plan->step_count,
                 (unsigned)r->nrc, obda_isotp_result_name(r->transport), r->woke ? " woke" : "",
                 r->cleanup ? " cleanup" : "");
    }
}

/* ---- replies ---- */

static void outbox_flush(void)
{
    while (!s_in_flight && s_out_count > 0u) {
        outbox_msg_t *m = &s_outbox[s_out_head];
        obda_err_t err = obda_modem_port_publish(m->topic, (const uint8_t *)m->payload, m->len, 1u);
        if (err == OBDA_ERR_RATE_LIMITED) {
            return; /* not online or busy: try again on the next publish-done or message */
        }
        if (err == OBDA_OK) {
            s_in_flight = true;
        } else {
            ESP_LOGW(TAG, "reply dropped (%d)", (int)err);
        }
        s_out_head = (s_out_head + 1u) % OUTBOX_LEN;
        s_out_count--;
    }
}

static obda_err_t publish(void *user, const char *topic, const char *payload, size_t len)
{
    (void)user;
    size_t tlen = strlen(topic);
    if (s_out_count == OUTBOX_LEN || tlen >= OBDA_PIPE_TOPIC_MAX || len >= OBDA_PIPE_JSON_MAX) {
        return OBDA_ERR_RATE_LIMITED;
    }
    outbox_msg_t *m = &s_outbox[(s_out_head + s_out_count) % OUTBOX_LEN];
    memcpy(m->topic, topic, tlen + 1u);
    memcpy(m->payload, payload, len);
    m->len = len;
    s_out_count++;
    outbox_flush();
    return OBDA_OK;
}

/*
 * Reply SMS (spec section 3): only to the number registered for the kid, never to the sender of
 * the command (spoofable). No registered number = no reply. Queued in the modem link, which sends
 * it between its other AT commands; the result arrives in obda_cmd_service_on_sms_sent.
 */
static obda_err_t send_sms(void *user, const obda_pipe_kid_t *kid, const char *text, size_t len)
{
    (void)user;
    if (kid == NULL || kid->sms_to[0] == '\0') {
        return OBDA_ERR_NOT_FOUND;
    }
    obda_err_t err = obda_modem_port_send_sms(kid->sms_to, text, len);
    if (err != OBDA_OK) {
        ESP_LOGW(TAG, "reply SMS not queued (%s)", obda_err_name(err)); /* never the number */
    }
    return err;
}

/* ---- overdue alert (review 2026-12-24, finding F) ---- */

static bool s_overdue_sent;
static uint64_t s_overdue_last_ms;

/* Under s_lock. OVERDUE_UNSAFE: the event at most every OBDA_CMD_OVERDUE_EVENT_MS, only with a
 * trusted wall time (the backend checks ts); any other action re-arms it. */
static void overdue_alert(obda_il_rs_action_t action, uint64_t now)
{
    if (action != OBDA_IL_RS_OVERDUE_UNSAFE) {
        s_overdue_sent = false;
        return;
    }
    if (s_overdue_sent && now >= s_overdue_last_ms && now - s_overdue_last_ms < OBDA_CMD_OVERDUE_EVENT_MS) {
        return;
    }
    uint32_t ts = 0u;
    if (!wall_s(NULL, &ts)) {
        return; /* no trusted time: the log line only */
    }
    char topic[OBDA_PIPE_TOPIC_MAX];
    char body[64];
    int tn = snprintf(topic, sizeof topic, "v1/dev/%s/event", s_pipe.keys.device_id);
    int bn = snprintf(body, sizeof body, "{\"ts\":%lu,\"type\":\"remote_start_overdue\",\"v\":1}", (unsigned long)ts);
    if (tn <= 0 || (size_t)tn >= sizeof topic || bn <= 0 || (size_t)bn >= sizeof body) {
        return;
    }
    if (publish(NULL, topic, body, (size_t)bn) == OBDA_OK) {
        s_overdue_sent = true;
        s_overdue_last_ms = now;
    }
}

/* ---- tasks ---- */

static void watchdog_task(void *arg)
{
    (void)arg;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(1000));
        xSemaphoreTake(s_lock, portMAX_DELAY);
        if (s_hooks.poll != NULL) {
            obda_pipe_set_profile(&s_pipe, s_hooks.poll());
        }
        bool ran = false;
        obda_il_rs_action_t action = obda_pipe_tick(&s_pipe, &ran);
        overdue_alert(action, mono_ms(NULL));
        xSemaphoreGive(s_lock);
        if (action == OBDA_IL_RS_OVERDUE_UNSAFE) {
            ESP_LOGW(TAG, "remote start overdue, standstill not confirmed: not stopping");
        } else if (action == OBDA_IL_RS_STOP_NOW) {
            ESP_LOGI(TAG, "remote start stop: stop plan %s", ran ? "handed to executor" : "refused");
        } else if (action == OBDA_IL_RS_START_FAILED) {
            ESP_LOGW(TAG, "remote start not confirmed running: session closed, no retry");
        }
        xSemaphoreTake(s_lock, portMAX_DELAY);
        relay_watch(action, mono_ms(NULL));
        xSemaphoreGive(s_lock);
    }
}

obda_err_t obda_cmd_service_start(void)
{
    if (s_lock != NULL) {
        return OBDA_ERR_RATE_LIMITED;
    }
    /* Never erase NVS here (ESP_ERR_NVS_NO_FREE_PAGES / NEW_VERSION_FOUND): that would reopen
     * old counters. The owner decides how such a device is recovered. */
    esp_err_t nerr = nvs_flash_init();
    if (nerr != ESP_OK) {
        ESP_LOGE(TAG, "nvs_flash_init failed (%d): commands disabled", (int)nerr);
        return OBDA_ERR_NOT_IMPLEMENTED;
    }
    s_lock = xSemaphoreCreateMutex();
    if (s_lock == NULL) {
        return OBDA_ERR_NOT_IMPLEMENTED;
    }
    obda_il_config_default(&s_config); /* remote_start_module_present = false */
    s_config.transmission = STARTMOD_TRANS; /* Kconfig, default UNKNOWN: ENGINE_START refused */
    s_config.manual_start_opt_in = MANUAL_OPT_IN; /* Kconfig, default off */
    memset(&s_vehicle, 0, sizeof s_vehicle);

    obda_pipe_config_t pc;
    memset(&pc, 0, sizeof pc);
    obda_store_nvs_port(&pc.store);
    pc.platform = (obda_pipe_platform_t){NULL, mono_ms, wall_s, vehicle};
    if (CAN_EXECUTOR_ON) {
        obda_can_bus_t bus;
        obda_exec_config_t ecfg;
        if (obda_can_twai_init() != OBDA_OK) {
            return OBDA_ERR_NOT_IMPLEMENTED;
        }
        obda_can_twai_bus(&bus);
        obda_exec_config_default(&ecfg); /* `unverified` timings: bench check (OWNER-ACTIONS) */
        if (obda_cmd_exec_init(&s_exec, &bus, &ecfg) != OBDA_OK) {
            return OBDA_ERR_NOT_IMPLEMENTED;
        }
        s_exec.may_continue = exec_may_continue; /* vehicle re-check between steps */
        obda_cmd_exec_port(&s_exec, &s_exec_port);
    }
    if (STARTMOD_KIND == OBDA_SM_DIRECT_RELAY) {
        obda_sm_spec_t spec;
        if (RELAY_ON && obda_sm_spec_default(OBDA_SM_DIRECT_RELAY, &spec) == OBDA_OK) {
            spec.has_bypass = RELAY_PIN_BYPASS >= 0;
            spec.hw_runtime_limit = RELAY_HW_TIMER; /* installer's confirmation (Kconfig) */
            if (relay_setup() == OBDA_OK && obda_sm_spec_check(&spec) == OBDA_OK) {
                s_config.start_module = spec;
                s_config.remote_start_module_present = true;
                ESP_LOGI(TAG, "relay start stage, bypass %s, hardware timer %s", spec.has_bypass ? "on" : "none",
                         spec.hw_runtime_limit ? "confirmed" : "NOT confirmed (starts refused)");
            }
        }
        if (!s_relay_ready) {
            ESP_LOGW(TAG, "relay start stage not set up: engine commands UNSUPPORTED");
        }
    } else if (STARTMOD_ON && startmod_setup() != OBDA_OK) {
        ESP_LOGW(TAG, "remote-start module not set up: engine commands UNSUPPORTED");
    }
    pc.executor = (obda_pipe_executor_t){NULL, execute};
    pc.reply = (obda_pipe_reply_t){NULL, send_sms, publish};
    pc.config = &s_config;
    pc.profile = NULL; /* selected later by the vehicle-state hooks (VIN/CALID, ignition on) */

    xSemaphoreTake(s_lock, portMAX_DELAY);
    obda_err_t err = obda_pipe_init(&s_pipe, &pc);
    xSemaphoreGive(s_lock);
    if (err != OBDA_OK) {
        ESP_LOGW(TAG, "command pipeline not started (%d)", (int)err); /* no key material in logs */
        return err;
    }
    if (xTaskCreate(watchdog_task, "obda_cmd_wd", 4096, NULL, 5, NULL) != pdPASS) {
        xSemaphoreTake(s_lock, portMAX_DELAY);
        obda_pipe_deinit(&s_pipe);
        xSemaphoreGive(s_lock);
        return OBDA_ERR_NOT_IMPLEMENTED;
    }
    ESP_LOGI(TAG, "command pipeline ready%s", s_pipe.cold_boot ? " (cold boot: start history reset)" : "");
    return OBDA_OK;
}

void obda_cmd_service_on_sms(const obda_modem_sms_t *sms)
{
    if (sms == NULL || s_lock == NULL) {
        return;
    }
    /* sms->sender is spoofable: never logged and never answered (replies go to the kid's number); it is only
     * the key of the bad-MAC lockout, kept as a keyed tag (obda_pipe_handle_sms_from). */
    xSemaphoreTake(s_lock, portMAX_DELAY);
    (void)obda_pipe_handle_sms_from(&s_pipe, sms->sender, sms->text, sms->text_len, sms->truncated, NULL);
    xSemaphoreGive(s_lock);
}

void obda_cmd_service_on_mqtt(const char *topic, const uint8_t *payload, size_t len)
{
    if (topic == NULL || s_lock == NULL) {
        return;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    (void)obda_pipe_handle_mqtt(&s_pipe, topic, strlen(topic), payload, len, NULL);
    outbox_flush();
    xSemaphoreGive(s_lock);
}

void obda_cmd_service_on_sms_sent(bool ok, int32_t cms_error)
{
    if (!ok) {
        ESP_LOGW(TAG, "reply SMS failed (cms %d)", (int)cms_error);
    }
}

void obda_cmd_service_on_publish_done(bool ok)
{
    if (s_lock == NULL) {
        return;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_in_flight = false;
    if (!ok) {
        ESP_LOGW(TAG, "reply publish failed");
    }
    outbox_flush();
    xSemaphoreGive(s_lock);
}

void obda_cmd_service_set_vehicle(const obda_il_vehicle_t *v)
{
    if (s_lock == NULL) {
        return;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (v == NULL) {
        memset(&s_vehicle, 0, sizeof s_vehicle);
    } else {
        s_vehicle = *v;
    }
    xSemaphoreGive(s_lock);
}

void obda_cmd_service_set_wall_time(uint32_t unix_s, bool trusted)
{
    if (s_lock == NULL) {
        return;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    uint64_t now = mono_ms(NULL);
    /* The signed floor's lower bound rules out a time that lags it (spoofed or broken receiver). */
    obda_clock_update_t u = obda_clock_set(&s_clock, unix_s, trusted, now, obda_pipe_time_lower_bound(&s_pipe, now));
    bool changed = u != s_clock_last;
    s_clock_last = u;
    xSemaphoreGive(s_lock);
    if (changed) {
        ESP_LOGI(TAG, "wall clock: %s", obda_clock_update_name(u)); /* never the time itself: no tracking data */
    }
}

void obda_cmd_service_set_vehicle_hooks(const obda_cmd_vehicle_hooks_t *hooks)
{
    if (s_lock == NULL) {
        return;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (hooks == NULL) {
        memset(&s_hooks, 0, sizeof s_hooks);
        obda_pipe_set_profile(&s_pipe, NULL);
    } else {
        s_hooks = *hooks;
    }
    xSemaphoreGive(s_lock);
}

obda_can_rate_t *obda_cmd_service_can_rate(void)
{
    return (s_lock != NULL && CAN_EXECUTOR_ON && s_exec_port.execute != NULL) ? &s_exec.rate : NULL;
}
