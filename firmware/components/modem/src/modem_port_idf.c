/*
 * ESP-IDF glue (see obda_modem_port.h). Not part of the host tests.
 * Pin numbers and polarities are Kconfig placeholders until the PCB exists (P3-08).
 */
#include "obda_modem_port.h"

#include <stdbool.h>
#include <string.h>

#include "driver/gpio.h"
#include "driver/uart.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "sdkconfig.h"

#define MODEM_UART ((uart_port_t)CONFIG_OBDA_MODEM_UART_NUM)
#define PWRKEY_GPIO ((gpio_num_t)CONFIG_OBDA_MODEM_PWRKEY_GPIO)
#define RI_GPIO ((gpio_num_t)CONFIG_OBDA_MODEM_RI_GPIO)

#ifdef CONFIG_OBDA_MODEM_PWRKEY_ACTIVE_HIGH
#define PWRKEY_ACTIVE 1
#else
#define PWRKEY_ACTIVE 0
#endif

#ifdef CONFIG_OBDA_MODEM_RI_ACTIVE_LOW
#define RI_ACTIVE 0
#else
#define RI_ACTIVE 1
#endif

static const char *TAG = "modem";

static obda_modem_link_t s_link; /* ~5 KB: static, not on a task stack */
static obda_modem_link_callbacks_t s_user_cb;
static SemaphoreHandle_t s_lock;
static TaskHandle_t s_task;
static obda_modem_ri_timing_t s_ri_timing;

static portMUX_TYPE s_ri_mux = portMUX_INITIALIZER_UNLOCKED;
static int64_t s_ri_start_us;     /* RI went active, 0 = inactive */
static uint32_t s_ri_pulse_ms;
static bool s_ri_event;

static uint32_t now_ms(void)
{
    return (uint32_t)(esp_timer_get_time() / 1000);
}

/* GPIO ISR service without ESP_INTR_FLAG_IRAM: flash functions are allowed here. */
static void ri_isr(void *arg)
{
    (void)arg;
    int level = gpio_get_level(RI_GPIO);
    int64_t t = esp_timer_get_time();
    portENTER_CRITICAL_ISR(&s_ri_mux);
    if (level == RI_ACTIVE) {
        s_ri_start_us = t;
    } else if (s_ri_start_us != 0) {
        s_ri_pulse_ms = (uint32_t)((t - s_ri_start_us) / 1000);
        s_ri_start_us = 0;
        s_ri_event = true;
    }
    portEXIT_CRITICAL_ISR(&s_ri_mux);
}

/* Returns true with the pulse width when an RI wake should be handled. */
static bool take_ri_event(uint32_t *pulse_ms)
{
    bool event = false;
    int64_t t = esp_timer_get_time();
    portENTER_CRITICAL(&s_ri_mux);
    if (s_ri_event) {
        event = true;
        *pulse_ms = s_ri_pulse_ms;
        s_ri_event = false;
    } else if (s_ri_start_us != 0 && (t - s_ri_start_us) / 1000 >= (int64_t)s_ri_timing.call_min_ms) {
        event = true; /* still active: a call */
        *pulse_ms = s_ri_timing.call_min_ms;
        s_ri_start_us = 0;
    }
    portEXIT_CRITICAL(&s_ri_mux);
    return event;
}

static uint32_t port_random(void *ctx)
{
    (void)ctx;
    return esp_random();
}

static void port_trace(void *ctx, bool tx, const char *redacted)
{
    (void)ctx;
    (void)tx; /* unused when debug logs are compiled out */
    (void)redacted;
    /* Already redacted (CLAUDE.md rule 6); debug level only, off in release builds. */
    ESP_LOGD(TAG, "%s %s", tx ? ">" : "<", redacted);
}

static void port_state(void *ctx, obda_modem_state_t state)
{
    (void)ctx;
    ESP_LOGI(TAG, "state %s", obda_modem_state_name(state));
    if (s_user_cb.on_state != NULL) {
        s_user_cb.on_state(s_user_cb.ctx, state);
    }
}

static void modem_task(void *arg)
{
    static uint8_t buf[256];
    (void)arg;
    for (;;) {
        int n = uart_read_bytes(MODEM_UART, buf, sizeof buf, pdMS_TO_TICKS(20));
        obda_modem_io_t io;
        uint32_t pulse = 0;

        xSemaphoreTakeRecursive(s_lock, portMAX_DELAY);
        uint32_t now = now_ms();
        if (n > 0) {
            obda_modem_link_feed(&s_link, buf, (size_t)n, now);
        }
        if (take_ri_event(&pulse)) {
            /* URCs that came with the wake were already handled by the feed above; the pulse
             * decides only whether stored SMS must be listed or a call hung up. */
            obda_modem_ri_event_t ev = {.pulse_ms = pulse};
            obda_modem_link_ri_wake(&s_link, obda_modem_ri_decide(&ev, &s_ri_timing), now);
        }
        obda_modem_link_step(&s_link, now, &io);
        if (io.tx_len > 0) {
            uart_write_bytes(MODEM_UART, io.tx, io.tx_len);
        }
        xSemaphoreGiveRecursive(s_lock);

        if (io.pwrkey_pulse_ms > 0) {
            gpio_set_level(PWRKEY_GPIO, PWRKEY_ACTIVE);
            vTaskDelay(pdMS_TO_TICKS(io.pwrkey_pulse_ms));
            gpio_set_level(PWRKEY_GPIO, !PWRKEY_ACTIVE);
        }
    }
}

static bool setup_hw(void)
{
    const uart_config_t uc = {
        .baud_rate = CONFIG_OBDA_MODEM_BAUD,
        .data_bits = UART_DATA_8_BITS,
        .parity = UART_PARITY_DISABLE,
        .stop_bits = UART_STOP_BITS_1,
        .flow_ctrl = UART_HW_FLOWCTRL_DISABLE,
        .source_clk = UART_SCLK_DEFAULT,
    };
    if (uart_driver_install(MODEM_UART, 4096, 0, 0, NULL, 0) != ESP_OK ||
        uart_param_config(MODEM_UART, &uc) != ESP_OK ||
        uart_set_pin(MODEM_UART, CONFIG_OBDA_MODEM_UART_TX_GPIO, CONFIG_OBDA_MODEM_UART_RX_GPIO,
                     UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE) != ESP_OK) {
        return false;
    }

    const gpio_config_t pwrkey = {
        .pin_bit_mask = 1ULL << CONFIG_OBDA_MODEM_PWRKEY_GPIO,
        .mode = GPIO_MODE_OUTPUT,
        .pull_up_en = GPIO_PULLUP_DISABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    if (gpio_config(&pwrkey) != ESP_OK) {
        return false;
    }
    gpio_set_level(PWRKEY_GPIO, !PWRKEY_ACTIVE);

    const gpio_config_t ri = {
        .pin_bit_mask = 1ULL << CONFIG_OBDA_MODEM_RI_GPIO,
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = RI_ACTIVE == 0 ? GPIO_PULLUP_ENABLE : GPIO_PULLUP_DISABLE,
        .pull_down_en = RI_ACTIVE == 0 ? GPIO_PULLDOWN_DISABLE : GPIO_PULLDOWN_ENABLE,
        .intr_type = GPIO_INTR_ANYEDGE,
    };
    if (gpio_config(&ri) != ESP_OK) {
        return false;
    }
    esp_err_t err = gpio_install_isr_service(0);
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) { /* INVALID_STATE: already installed */
        return false;
    }
    if (gpio_isr_handler_add(RI_GPIO, ri_isr, NULL) != ESP_OK) {
        return false;
    }
    /* RI as a light-sleep wake source is left to the power state machine (P3-03):
     * gpio_wakeup_enable() switches the pin to a level interrupt, which would fire continuously
     * while RI is held active and break the edge timing above, so it must be enabled only around
     * sleep. */
    return true;
}

obda_err_t obda_modem_port_start(const obda_modem_link_config_t *cfg, const obda_modem_link_callbacks_t *cb)
{
    if (s_task != NULL) {
        return OBDA_ERR_RATE_LIMITED;
    }
    obda_modem_link_callbacks_t link_cb;
    memset(&link_cb, 0, sizeof link_cb);
    memset(&s_user_cb, 0, sizeof s_user_cb);
    if (cb != NULL) {
        s_user_cb = *cb;
        link_cb = *cb;
    }
    link_cb.on_state = port_state;
    if (link_cb.on_trace == NULL) {
        link_cb.on_trace = port_trace;
    }
    if (link_cb.random == NULL) {
        link_cb.random = port_random;
    }
    /* port_state forwards to the user's on_state with the user's ctx; the others keep theirs. */
    obda_err_t err = obda_modem_link_init(&s_link, cfg, &obda_modem_cmdset_a7670, &link_cb);
    if (err != OBDA_OK) {
        return err;
    }
    obda_modem_ri_timing_defaults(&s_ri_timing);
    if (s_lock == NULL) {
        s_lock = xSemaphoreCreateRecursiveMutex();
    }
    if (s_lock == NULL || !setup_hw()) {
        ESP_LOGE(TAG, "UART/GPIO setup failed");
        return OBDA_ERR_NOT_IMPLEMENTED;
    }
    obda_modem_link_start(&s_link, now_ms());
    if (xTaskCreate(modem_task, "modem", 6144, NULL, 5, &s_task) != pdPASS) {
        s_task = NULL;
        return OBDA_ERR_NOT_IMPLEMENTED;
    }
    return OBDA_OK;
}

void obda_modem_port_stop(void)
{
    if (s_lock == NULL) {
        return;
    }
    xSemaphoreTakeRecursive(s_lock, portMAX_DELAY);
    obda_modem_link_stop(&s_link, now_ms());
    xSemaphoreGiveRecursive(s_lock);
}

obda_err_t obda_modem_port_publish(const char *topic, const uint8_t *payload, size_t len, uint8_t qos)
{
    if (s_lock == NULL) {
        return OBDA_ERR_RATE_LIMITED;
    }
    xSemaphoreTakeRecursive(s_lock, portMAX_DELAY);
    obda_err_t err = obda_modem_link_publish(&s_link, topic, payload, len, qos);
    xSemaphoreGiveRecursive(s_lock);
    return err;
}

obda_err_t obda_modem_port_send_sms(const char *number, const char *text, size_t len)
{
    if (s_lock == NULL || s_task == NULL) {
        return OBDA_ERR_RATE_LIMITED;
    }
    xSemaphoreTakeRecursive(s_lock, portMAX_DELAY);
    obda_err_t err = obda_modem_link_send_sms(&s_link, number, text, len, now_ms());
    xSemaphoreGiveRecursive(s_lock);
    return err;
}
