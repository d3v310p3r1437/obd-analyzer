/*
 * ESP-IDF glue for obda_modem_link: UART driver, PWRKEY output, RI input (pulse width measured
 * in an ISR; RI as light-sleep wake source belongs to P3-03) and a FreeRTOS task that feeds and
 * steps the link.
 * Built by idf.py only; the host tests cover everything behind it.
 *
 * Pins and UART are Kconfig placeholders (menuconfig "OBDA modem"): the PCB pin-out is not
 * fixed yet (P3-08, docs/OWNER-ACTIONS.md). Nothing calls obda_modem_port_start() yet: the
 * device opens no network connection until provisioning (P3-06) supplies its id, APN and TLS
 * certificate files.
 *
 * Callbacks run in the modem task with the port lock held; obda_modem_port_publish() may be
 * called from them (the lock is recursive) or from any other task.
 */
#pragma once

#include <stddef.h>
#include <stdint.h>

#include "obda_err.h"
#include "obda_modem_link.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Sets up UART/GPIO, starts the modem task and powers the modem on. `cfg` strings must stay
 * valid while the port runs. OBDA_ERR_INVALID_ARG for a bad config, OBDA_ERR_RATE_LIMITED if it
 * already runs, OBDA_ERR_NOT_IMPLEMENTED if a driver could not be installed. */
obda_err_t obda_modem_port_start(const obda_modem_link_config_t *cfg, const obda_modem_link_callbacks_t *cb);

/* Graceful stop (MQTT teardown, power-off command); the task stays and the link ends OFF. */
void obda_modem_port_stop(void);

/* Thread-safe obda_modem_link_publish(). */
obda_err_t obda_modem_port_publish(const char *topic, const uint8_t *payload, size_t len, uint8_t qos);

/* Thread-safe obda_modem_link_send_sms(); the result comes to the callbacks' on_sms_sent.
 * OBDA_ERR_RATE_LIMITED when the port is not started. */
obda_err_t obda_modem_port_send_sms(const char *number, const char *text, size_t len);

#ifdef __cplusplus
}
#endif
