/* SECURITY-REVIEW: ESP-IDF glue for the command pipeline (see obda_cmd_service.h). */
#include "obda_cmd_service.h"

#include <string.h>

#include "esp_log.h"
#include "esp_private/esp_clk.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "nvs_flash.h"
#include "obda_cmd_pipeline.h"
#include "obda_cmd_store_nvs.h"
#include "obda_modem_port.h"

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
static bool s_wall_trusted;
static uint32_t s_wall_base;
static uint64_t s_wall_at_ms;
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
    if (!s_wall_trusted) {
        *now = 0u;
        return false;
    }
    uint64_t elapsed = (mono_ms(user) - s_wall_at_ms) / 1000u;
    *now = s_wall_base + (uint32_t)elapsed;
    return true;
}

static void vehicle(void *user, obda_il_vehicle_t *out)
{
    (void)user;
    *out = s_vehicle;
}

/* No CAN executor exists yet: nothing runs, every command answers UNSUPPORTED. */
static void execute(void *user, const obda_pipe_exec_request_t *req, obda_pipe_exec_result_t *out)
{
    (void)user;
    (void)req;
    out->status = OBDA_SMS_STATUS_UNSUPPORTED;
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

static obda_err_t send_sms(void *user, const obda_pipe_kid_t *kid, const char *text, size_t len)
{
    (void)user;
    (void)kid;
    (void)text;
    (void)len;
    return OBDA_ERR_NOT_IMPLEMENTED; /* the modem layer has no SMS send yet (P3-04 follow-up) */
}

/* ---- tasks ---- */

static void watchdog_task(void *arg)
{
    (void)arg;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(1000));
        xSemaphoreTake(s_lock, portMAX_DELAY);
        bool ran = false;
        obda_il_rs_action_t action = obda_pipe_tick(&s_pipe, &ran);
        xSemaphoreGive(s_lock);
        if (action == OBDA_IL_RS_OVERDUE_UNSAFE) {
            ESP_LOGW(TAG, "remote start overdue, standstill not confirmed: not stopping");
        } else if (action == OBDA_IL_RS_STOP_NOW) {
            ESP_LOGI(TAG, "remote start runtime over: stop plan %s", ran ? "handed to executor" : "refused");
        }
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
    memset(&s_vehicle, 0, sizeof s_vehicle);

    obda_pipe_config_t pc;
    memset(&pc, 0, sizeof pc);
    obda_store_nvs_port(&pc.store);
    pc.platform = (obda_pipe_platform_t){NULL, mono_ms, wall_s, vehicle};
    pc.executor = (obda_pipe_executor_t){NULL, execute};
    pc.reply = (obda_pipe_reply_t){NULL, send_sms, publish};
    pc.config = &s_config;
    pc.profile = NULL; /* no vehicle profile on the device yet */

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
    /* sms->sender is spoofable: never logged, never used (replies go to the kid's number). */
    xSemaphoreTake(s_lock, portMAX_DELAY);
    (void)obda_pipe_handle_sms(&s_pipe, sms->text, sms->text_len, sms->truncated, NULL);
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
    s_wall_trusted = trusted;
    s_wall_base = unix_s;
    s_wall_at_ms = mono_ms(NULL);
    xSemaphoreGive(s_lock);
}
