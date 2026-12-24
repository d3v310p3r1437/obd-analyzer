/*
 * ESP-IDF glue that runs the command pipeline on the device (CONFIG_OBDA_CMD_PIPELINE, default
 * off). SECURITY-REVIEW. Built by idf.py only; the logic it wires is host-tested in
 * obda_cmd_pipeline.h.
 *
 * What exists today, and what it means:
 *   - store: NVS + RTC (obda_cmd_store_nvs.h). No factory keys -> the service does not start.
 *   - clock: RTC microseconds (kept across deep sleep); wall time untrusted until
 *     obda_cmd_service_set_wall_time() is called with a trusted time. The vehicle-state service
 *     feeds it from GNSS RMC (obda_nmea_rmc_time, 'A' fix only); NITZ is not wired (OWNER-ACTIONS).
 *     obda_clock_set ignores a time that lags the signed floor or steps the clock back
 *     (command-protocol.md section 10).
 *   - vehicle state: from the hooks of the vehicle-state service (obda_vehicle_service.h, set
 *     with obda_cmd_service_set_vehicle_hooks); without hooks all unknown until
 *     obda_cmd_service_set_vehicle() is fed, so every body/engine command is refused (fail-safe).
 *   - profile: the one the vehicle-state service selected from the VIN/CALID (hooks' poll, once a
 *     second); none = body/engine commands UNSUPPORTED.
 *   - executor: with CONFIG_OBDA_CMD_CAN_EXECUTOR (default off) the CAN executor
 *     (obda_cmd_exec.h) over TWAI (obda_can_twai.h); otherwise every body/engine command answers
 *     UNSUPPORTED and nothing reaches the CAN bus. STATUS/LOCATE are answered by the hooks'
 *     report (no bus), or UNSUPPORTED without hooks. A plan runs inside the modem task
 *     (blocking, seconds).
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

#include "obda_can.h"
#include "obda_cmd_pipeline.h"
#include "obda_err.h"
#include "obda_interlock.h"
#include "obda_modem_link.h"
#include "obda_profile.h"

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

/* While a remote start is overdue and standstill is not confirmed (obda_il_remote_tick
 * OVERDUE_UNSAFE) the watchdog publishes, at most every OBDA_CMD_OVERDUE_EVENT_MS, a device event
 * on v1/dev/{device_id}/event: {"ts":<unix s>,"type":"remote_start_overdue","v":1} (only with a
 * trusted wall time). The backend's event schema must accept this type (OWNER-ACTIONS). */
#define OBDA_CMD_OVERDUE_EVENT_MS (5u * 60u * 1000u)

/* Wall time from a trusted source (GNSS today); trusted = false forgets it. Checked by obda_clock_set
 * against the pipeline's signed lower bound: a time that lags it or steps back is ignored. */
void obda_cmd_service_set_wall_time(uint32_t unix_s, bool trusted);

/*
 * Vehicle-state hooks (obda_vehicle_service.h). Every hook is called with the service lock held,
 * from the modem task or the 1 s watchdog task, so the CAN reads they make never overlap a plan
 * and share the executor's request rate (obda_cmd_service_can_rate).
 */
typedef struct {
    /* Vehicle snapshot for an interlock decision (may read the car first). */
    void (*snapshot)(obda_il_vehicle_t *out);
    /* STATUS / LOCATE data (plans of kind NONE). */
    void (*report)(const obda_pipe_exec_request_t *req, obda_pipe_exec_result_t *out);
    /* Once a second: the selected profile (NULL = none); may read the VIN/CALID first. */
    const obda_profile_t *(*poll)(void);
    /* Vehicle snapshot without reading the car (wired inputs sampled, no bus): the re-checks
     * while a plan or a relay start runs (obda_il_continue). NULL = none (sequences then stop). */
    void (*peek)(obda_il_vehicle_t *out);
} obda_cmd_vehicle_hooks_t;

/* Installs (copied) or removes (NULL) the hooks. Call after obda_cmd_service_start. */
void obda_cmd_service_set_vehicle_hooks(const obda_cmd_vehicle_hooks_t *hooks);

/* The CAN executor's request rate (10/s), to share with other bus readers that run under the
 * hooks; NULL when the executor is off or the service is not started. */
obda_can_rate_t *obda_cmd_service_can_rate(void);

#ifdef __cplusplus
}
#endif
