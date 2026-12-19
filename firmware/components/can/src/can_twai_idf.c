/* SECURITY-REVIEW: ESP-IDF TWAI glue for the CAN bus port (see obda_can_twai.h). Not host-tested. */
#include "obda_can_twai.h"

#include <stdbool.h>
#include <string.h>

#include "driver/twai.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "sdkconfig.h"

static const char *TAG = "obda_can";

#define BEGIN_LOCK_WAIT_MS 50u
#define TX_WAIT_MS 50u

static SemaphoreHandle_t s_lock;
static bool s_active; /* driver installed in normal mode by begin */

static TickType_t ticks_up(uint32_t ms)
{
    /* round up: a 1 ms wait must not become 0 ticks (no wait at all) */
    return (TickType_t)((ms + portTICK_PERIOD_MS - 1u) / portTICK_PERIOD_MS);
}

obda_err_t obda_can_twai_init(void)
{
    if (s_lock == NULL) {
        s_lock = xSemaphoreCreateMutex();
    }
    return s_lock != NULL ? OBDA_OK : OBDA_ERR_NOT_IMPLEMENTED;
}

obda_err_t obda_can_twai_lock(uint32_t timeout_ms)
{
    if (s_lock == NULL) {
        return OBDA_ERR_NOT_IMPLEMENTED;
    }
    return xSemaphoreTake(s_lock, ticks_up(timeout_ms)) == pdTRUE ? OBDA_OK : OBDA_ERR_RATE_LIMITED;
}

void obda_can_twai_unlock(void)
{
    if (s_lock != NULL) {
        xSemaphoreGive(s_lock);
    }
}

static obda_err_t bus_begin(void *user)
{
    (void)user;
    obda_err_t err = obda_can_twai_lock(BEGIN_LOCK_WAIT_MS);
    if (err != OBDA_OK) {
        return err;
    }
    twai_general_config_t g =
        TWAI_GENERAL_CONFIG_DEFAULT(CONFIG_OBDA_CAN_TX_GPIO, CONFIG_OBDA_CAN_RX_GPIO, TWAI_MODE_NORMAL);
#if CONFIG_OBDA_CAN_BITRATE_250K
    twai_timing_config_t t = TWAI_TIMING_CONFIG_250KBITS();
#else
    twai_timing_config_t t = TWAI_TIMING_CONFIG_500KBITS();
#endif
    twai_filter_config_t f = TWAI_FILTER_CONFIG_ACCEPT_ALL(); /* the ISO-TP layer filters by id */
    if (twai_driver_install(&g, &t, &f) != ESP_OK) {
        obda_can_twai_unlock();
        ESP_LOGW(TAG, "TWAI install failed");
        return OBDA_ERR_NOT_IMPLEMENTED;
    }
    if (twai_start() != ESP_OK) {
        (void)twai_driver_uninstall();
        obda_can_twai_unlock();
        ESP_LOGW(TAG, "TWAI start failed");
        return OBDA_ERR_NOT_IMPLEMENTED;
    }
    (void)twai_clear_receive_queue();
    s_active = true;
    return OBDA_OK;
}

static void bus_end(void *user)
{
    (void)user;
    if (!s_active) {
        return;
    }
    (void)twai_stop();
    (void)twai_driver_uninstall();
    s_active = false;
    obda_can_twai_unlock();
}

static obda_err_t bus_send(void *user, const obda_can_frame_t *frame)
{
    (void)user;
    if (!s_active || frame == NULL || frame->dlc > 8u) {
        return OBDA_ERR_INVALID_ARG;
    }
    twai_message_t m;
    memset(&m, 0, sizeof m);
    m.identifier = frame->id;
    m.extd = frame->extended ? 1u : 0u;
    m.data_length_code = frame->dlc;
    memcpy(m.data, frame->data, frame->dlc);
    return twai_transmit(&m, ticks_up(TX_WAIT_MS)) == ESP_OK ? OBDA_OK : OBDA_ERR_RATE_LIMITED;
}

static obda_err_t bus_recv(void *user, obda_can_frame_t *frame, uint32_t timeout_ms)
{
    (void)user;
    if (!s_active || frame == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    twai_message_t m;
    for (;;) {
        if (twai_receive(&m, ticks_up(timeout_ms)) != ESP_OK) {
            return OBDA_ERR_NOT_FOUND;
        }
        if (m.rtr || m.data_length_code > 8u) {
            continue; /* remote or non-compliant frames are never answers */
        }
        memset(frame, 0, sizeof *frame);
        frame->id = m.identifier;
        frame->extended = m.extd != 0u;
        frame->dlc = m.data_length_code;
        memcpy(frame->data, m.data, m.data_length_code);
        return OBDA_OK;
    }
}

static uint32_t bus_now(void *user)
{
    (void)user;
    return (uint32_t)(esp_timer_get_time() / 1000);
}

static void bus_sleep(void *user, uint32_t ms)
{
    (void)user;
    vTaskDelay(ticks_up(ms));
}

void obda_can_twai_bus(obda_can_bus_t *out)
{
    if (out == NULL) {
        return;
    }
    out->user = NULL;
    out->begin = bus_begin;
    out->end = bus_end;
    out->send = bus_send;
    out->recv = bus_recv;
    out->now_ms = bus_now;
    out->sleep_ms = bus_sleep;
}
