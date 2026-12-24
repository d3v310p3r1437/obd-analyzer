/*
 * MQTT command envelope (docs/specs/command-protocol.md sections 4 and 6). SECURITY-REVIEW.
 *
 *   {"payload": {...}, "sig": "<base64url ECDSA P-256 r||s over canonical_json(payload)>"}
 *
 * Checks, in the same order and with the same outcome codes as packages/protocol verifyCommand
 * and docs/specs/test-vectors/mqtt-v1.json:
 *   FORMAT        not JSON, not exactly {payload, sig}, sig not 64 canonical base64url bytes,
 *                 payload outside the canonical JSON domain, or over the device limits below
 *   BAD_SIGNATURE strict P-256 (low-S) against every pinned server key failed
 *   SCHEMA        payload is not exactly the v1 command schema
 *   WRONG_DEVICE  payload.device_id is another device
 *   REPLAY        ctr <= last accepted server counter (QoS1 redelivery: look up cmd_id, resend)
 *   EXPIRED       clock_trusted and now > expires_at (now: a trusted time or a lower bound of it,
 *                 command-protocol.md section 10.4)
 *
 * Device limits (the TS library has none; a signed command from our own server stays far below):
 * envelope <= OBDA_MQTT_MAX_LEN bytes and <= OBDA_MQTT_MAX_NODES JSON values, nesting depth <= 4
 * (FORMAT), params <= OBDA_MQTT_MAX_PARAMS entries (SCHEMA).
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_cmd.h"
#include "obda_crypto.h"
#include "obda_json.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OBDA_MQTT_MAX_LEN 1024u
#define OBDA_MQTT_MAX_NODES 48u
#define OBDA_MQTT_MAX_DEPTH 4u
#define OBDA_MQTT_MAX_PARAMS 8u
#define OBDA_MQTT_MAX_SERVER_KEYS 2u /* SECURITY.md: two keys are active during a rotation */
#define OBDA_MQTT_CMD_ID_LEN 36u

typedef enum {
    OBDA_MQTT_OK = 0,
    OBDA_MQTT_FORMAT,
    OBDA_MQTT_BAD_SIGNATURE,
    OBDA_MQTT_SCHEMA,
    OBDA_MQTT_WRONG_DEVICE,
    OBDA_MQTT_REPLAY,
    OBDA_MQTT_EXPIRED,
    OBDA_MQTT_INTERNAL, /* bad arguments: treat like a rejection, run nothing */
} obda_mqtt_result_t;

/* Short stable name ("OK", "BAD_SIGNATURE", ...), matching mqtt-v1.json "expect". Never NULL. */
const char *obda_mqtt_result_name(obda_mqtt_result_t result);

typedef struct {
    const uint8_t (*server_pks)[OBDA_CRYPTO_P256_PK_LEN]; /* pinned keys, 1..OBDA_MQTT_MAX_SERVER_KEYS */
    size_t server_pk_count;
    const char *device_id; /* NUL-terminated */
    uint32_t last_ctr;     /* last accepted server counter for this device */
    /* True when now is known: a trusted time, or a lower bound of real time from the signed floor (an
     * expiry check only rejects, so a lower bound is enough). */
    bool clock_trusted;
    uint32_t now; /* unix seconds */
} obda_mqtt_verify_ctx_t;

typedef enum {
    OBDA_MQTT_PARAM_STRING = 0,
    OBDA_MQTT_PARAM_INT,
    OBDA_MQTT_PARAM_BOOL,
} obda_mqtt_param_type_t;

typedef struct {
    const char *key; /* [a-z0-9_]{1,32}, not NUL-terminated; points into the workspace */
    size_t key_len;
    obda_mqtt_param_type_t type;
    const char *str; /* STRING: decoded UTF-8, points into the workspace */
    size_t str_len;
    int64_t i; /* INT value; BOOL: 0 or 1 */
} obda_mqtt_param_t;

typedef struct {
    const obda_cmd_def_t *cmd;
    char cmd_id[OBDA_MQTT_CMD_ID_LEN + 1u];
    uint32_t ctr;
    uint32_t issued_at;
    uint32_t expires_at;
    char kid[9];
    size_t param_count;
    obda_mqtt_param_t params[OBDA_MQTT_MAX_PARAMS];
} obda_mqtt_command_t;

/* Scratch memory for one verification (about 5 KB). Strings in the result point into it. */
typedef struct {
    obda_json_node_t nodes[OBDA_MQTT_MAX_NODES];
    char strbuf[OBDA_MQTT_MAX_LEN];
    char canonical[OBDA_MQTT_MAX_LEN];
} obda_mqtt_workspace_t;

/*
 * Verifies one envelope (len bytes of the MQTT message). The command fields in out are filled
 * once the schema check passed, so they are also there for WRONG_DEVICE, REPLAY and EXPIRED
 * (use out->cmd_id to find a QoS1 redelivery). Only OBDA_MQTT_OK may lead to running anything,
 * and only after the caller has stored last_ctr = out->ctr and checked the interlocks.
 */
obda_mqtt_result_t obda_mqtt_verify(const char *text, size_t len, const obda_mqtt_verify_ctx_t *ctx,
                                    obda_mqtt_workspace_t *ws, obda_mqtt_command_t *out);

#ifdef __cplusplus
}
#endif
