/*
 * ESP-IDF glue that runs the command pipeline on the device (CONFIG_OBDA_CMD_PIPELINE, default
 * off). SECURITY-REVIEW. Built by idf.py only; the logic it wires is host-tested in
 * obda_cmd_pipeline.h.
 *
 * What exists today, and what it means:
 *   - store: NVS + RTC (obda_cmd_store_nvs.h). No factory keys -> the service does not start.
 *   - clock: RTC microseconds (kept across deep sleep); wall time untrusted until
 *     obda_cmd_service_set_wall_time() is called with a GNSS/NITZ/server time.
 *   - vehicle state: all unknown until obda_cmd_service_set_vehicle() is fed by the CAN/power
 *     code, so every body/engine command is refused (fail-safe).
 *   - profile: none loaded, so body/engine commands are UNSUPPORTED anyway.
 *   - executor: with CONFIG_OBDA_CMD_CAN_EXECUTOR (default off) the CAN executor
 *     (obda_cmd_exec.h) over TWAI (obda_can_twai.h); otherwise every command answers
 *     UNSUPPORTED and nothing reaches the CAN bus. STATUS/LOCATE have no data source yet and
 *     answer UNSUPPORTED either way. A plan runs inside the modem task (blocking, seconds).
 *   - replies: MQTT through obda_modem_port_publish (a small outbox, one publish in flight);
 *     SMS through obda_modem_port_send_sms, only to the kid's registered number (sms_to).
 * The modem itself is not started here: that needs provisioning (APN, broker, TLS files; P3-06).
 * Whoever starts it routes its callbacks to the three obda_cmd_service_on_* functions and subscribes
 * to v1/dev/{device_id}/cmd and v1/dev/{device_id}/admin (kid table sync, command-protocol.md
 * section 9); acks go out on admin_ack through the same outbox.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_err.h"
#include "obda_interlock.h"
#include "obda_modem_link.h"

#ifdef __cplusplus
extern "C" {
#endif

/*
 * Opens NVS (never erases it), loads keys and state, starts the pipeline and a 1 s watchdog task
 * (obda_pipe_tick). OBDA_ERR_NOT_FOUND when no keys are provisioned, OBDA_ERR_PARSE when the
 * stored state is unreadable, OBDA_ERR_NOT_IMPLEMENTED when NVS or the task could not start.
 * On any error nothing is accepted.
 */
obda_err_t obda_cmd_service_start(void);

/* Modem callbacks (obda_modem_link_callbacks_t): call from the modem task. */
void obda_cmd_service_on_sms(const obda_modem_sms_t *sms);
void obda_cmd_service_on_mqtt(const char *topic, const uint8_t *payload, size_t len);
void obda_cmd_service_on_publish_done(bool ok);
void obda_cmd_service_on_sms_sent(bool ok, int32_t cms_error);

/* Latest vehicle snapshot (copied); NULL clears it to "all unknown". */
void obda_cmd_service_set_vehicle(const obda_il_vehicle_t *vehicle);

/* Wall time from a trusted source (GNSS, NITZ, server); trusted = false forgets it. */
void obda_cmd_service_set_wall_time(uint32_t unix_s, bool trusted);

#ifdef __cplusplus
}
#endif
