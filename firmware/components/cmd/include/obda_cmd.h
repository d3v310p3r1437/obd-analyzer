/*
 * Remote command whitelist (docs/specs/command-protocol.md section 1). SECURITY-REVIEW.
 *
 * The table is compiled in (SECURITY.md section 3): there is no API that runs an arbitrary CAN
 * frame or UDS request, and nothing received over MQTT or SMS can add an entry. Adding a
 * command means changing the spec, SECURITY.md, this table and the test vectors together.
 *
 * Verification (MAC, counters, signatures) is P3-05 (obda_sms.h, obda_mqtt_cmd.h) and the
 * interlocks are P4-02 (obda_interlock.h, obda_cmd_plan.h); this part only maps wire codes to
 * known commands.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    OBDA_CMD_STATUS = 0,
    OBDA_CMD_LOCATE,
    OBDA_CMD_LOCK,
    OBDA_CMD_UNLOCK,
    OBDA_CMD_MIRROR_FOLD,
    OBDA_CMD_MIRROR_UNFOLD,
    OBDA_CMD_ENGINE_START,
    OBDA_CMD_ENGINE_STOP,
    OBDA_CMD_COUNT
} obda_cmd_id_t;

typedef enum {
    OBDA_CMD_RISK_LOW = 0,
    OBDA_CMD_RISK_MEDIUM,
    OBDA_CMD_RISK_HIGH,
} obda_cmd_risk_t;

typedef struct {
    obda_cmd_id_t id;
    const char *name;     /* MQTT "cmd" value, e.g. "LOCK" */
    const char *sms_code; /* SMS <cmd> field, e.g. "LCK" */
    obda_cmd_risk_t risk;
    /* Needs a confirmed standstill (speed = 0) before it may run (SECURITY.md section 2). */
    bool requires_standstill;
    /* Acts on the vehicle (body or engine), as opposed to only reporting state. */
    bool actuates;
} obda_cmd_def_t;

/*
 * Exact, case-sensitive lookups of the len bytes at code (no NUL needed). A prefix, a
 * different case, an embedded NUL or an unknown code returns NULL: the caller must then drop
 * the message without running anything.
 */
const obda_cmd_def_t *obda_cmd_by_sms_code(const char *code, size_t len);
const obda_cmd_def_t *obda_cmd_by_name(const char *name, size_t len);

/* Entry for a known id, or NULL for OBDA_CMD_COUNT and anything outside the enum. */
const obda_cmd_def_t *obda_cmd_get(obda_cmd_id_t id);

#ifdef __cplusplus
}
#endif
