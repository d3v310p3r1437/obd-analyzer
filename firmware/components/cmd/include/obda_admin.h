/*
 * Kid table sync on v1/dev/{device_id}/admin (docs/specs/command-protocol.md section 9, proposal).
 * SECURITY-REVIEW.
 *
 *   {"payload": {"device_id":..., "expires_at":N, "issued_at":N,
 *                "kids":[{["ctr_floor":N,]"epoch":N[,"gen":N],"kid":"..","revoked":false,"role":"owner"
 *                         [,"sms_to":"+976.."],"user_id":".."}],
 *                ["mqtt_ctr_floor":N,] "table_ver":N, "type":"kid_table", "v":1},
 *   gen, ctr_floor and mqtt_ctr_floor are optional u32 values, absent when 0 (written as 0 = SCHEMA).
 *    "sig": "<base64url ECDSA P-256 r||s over canonical_json(payload)>"}
 *
 * The same envelope, canonical JSON, pinned server keys and strict signature check as the commands
 * (obda_mqtt_cmd.h). Checks, in the same order and with the same outcome codes as packages/protocol
 * verifyKidTable and docs/specs/test-vectors/kid-table-v1.json:
 *   FORMAT        not JSON, not exactly {payload, sig}, sig not 64 canonical base64url bytes, payload
 *                 outside the canonical JSON domain, or over the device limits below
 *   BAD_SIGNATURE strict P-256 (low-S) against every pinned server key failed
 *   SCHEMA        payload is not exactly the kid_table schema (also: more than OBDA_ADMIN_MAX_KIDS
 *                 entries, a kid twice, table_ver 0, an unknown role); a validly signed command is SCHEMA here
 *   WRONG_DEVICE  payload.device_id is another device
 *   STALE         table_ver < the device's current version (a replayed old table)
 *   CURRENT       table_ver = the device's current version (a resend: nothing changes, ack again)
 *   EXPIRED       clock_trusted and now > expires_at (now: a trusted time or a lower bound of it,
 *                 command-protocol.md section 10.4)
 * Applying the table (sticky revocation, carried counters, storage) and the ack are the pipeline's
 * job (obda_cmd_pipeline.h); obda_admin_ack_json writes the ack bytes.
 *
 * Device limits: envelope <= OBDA_MQTT_MAX_LEN bytes (the modem's MQTT buffer), <= OBDA_ADMIN_MAX_NODES
 * JSON values, nesting depth <= 4.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_crypto.h"
#include "obda_err.h"
#include "obda_json.h"
#include "obda_mqtt_cmd.h"
#include "obda_sms.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OBDA_ADMIN_MAX_KIDS 8u    /* = OBDA_PIPE_MAX_KIDS */
#define OBDA_ADMIN_MAX_NODES 112u /* 8 entries of 9 values + the envelope, with room to tell SCHEMA from FORMAT */
#define OBDA_ADMIN_PHONE_MAX 16u  /* "+" and up to 15 digits (E.164) */
#define OBDA_ADMIN_ACK_MAX 256u   /* ack payload bytes (section 9.4) */

/* Roles as the kid table stores them (= OBDA_ROLE_* of obda_cmd_pipeline.h). */
#define OBDA_ADMIN_ROLE_VIEWER 1u
#define OBDA_ADMIN_ROLE_DRIVER 2u
#define OBDA_ADMIN_ROLE_OWNER 3u

typedef enum {
    OBDA_ADMIN_OK = 0,
    OBDA_ADMIN_FORMAT,
    OBDA_ADMIN_BAD_SIGNATURE,
    OBDA_ADMIN_SCHEMA,
    OBDA_ADMIN_WRONG_DEVICE,
    OBDA_ADMIN_STALE,
    OBDA_ADMIN_CURRENT,
    OBDA_ADMIN_EXPIRED,
    OBDA_ADMIN_INTERNAL, /* bad arguments: treat like a rejection, change nothing */
} obda_admin_result_t;

/* Short stable name ("OK", "STALE", ...), matching kid-table-v1.json "expect". Never NULL. */
const char *obda_admin_result_name(obda_admin_result_t result);

typedef struct {
    char kid[OBDA_SMS_KID_MAX + 1u];
    char user_id[OBDA_SMS_ID_MAX + 1u];
    uint32_t epoch;
    uint32_t gen;       /* key generation (section 2); 0 = absent */
    uint32_t ctr_floor; /* SMS counter floor (section 9.2); 0 = absent */
    uint8_t role; /* OBDA_ADMIN_ROLE_* */
    bool revoked;
    char sms_to[OBDA_ADMIN_PHONE_MAX + 1u]; /* "" = none */
} obda_admin_kid_t;

typedef struct {
    uint32_t table_ver;
    uint32_t issued_at;
    uint32_t expires_at;
    uint32_t mqtt_ctr_floor; /* MQTT counter floor (section 9.2); 0 = absent */
    size_t kid_count;
    obda_admin_kid_t kids[OBDA_ADMIN_MAX_KIDS];
} obda_admin_table_t;

typedef struct {
    const uint8_t (*server_pks)[OBDA_CRYPTO_P256_PK_LEN]; /* pinned keys, 1..OBDA_MQTT_MAX_SERVER_KEYS */
    size_t server_pk_count;
    const char *device_id; /* NUL-terminated */
    uint32_t current_ver;  /* version of the table the device holds (0 = none yet) */
    /* True when now is known: a trusted time or a lower bound of real time (obda_mqtt_verify_ctx_t). */
    bool clock_trusted;
    uint32_t now; /* unix seconds */
} obda_admin_verify_ctx_t;

/* Scratch memory for one verification (about 9 KB). */
typedef struct {
    obda_json_node_t nodes[OBDA_ADMIN_MAX_NODES];
    char strbuf[OBDA_MQTT_MAX_LEN];
    char canonical[OBDA_MQTT_MAX_LEN];
} obda_admin_workspace_t;

/*
 * Verifies one admin message (len bytes). out is filled once the schema check passed, so it is also
 * there for WRONG_DEVICE, STALE, CURRENT and EXPIRED (their acks name out->table_ver). Only
 * OBDA_ADMIN_OK may change the kid table.
 */
obda_admin_result_t obda_admin_verify(const char *text, size_t len, const obda_admin_verify_ctx_t *ctx,
                                      obda_admin_workspace_t *ws, obda_admin_table_t *out);

/* Outcome of an applied (or refused) table, as the ack names it (section 9.4). */
typedef enum {
    OBDA_ADMIN_ACK_NONE = 0, /* no ack: the message was not verified */
    OBDA_ADMIN_ACK_APPLIED,
    OBDA_ADMIN_ACK_CURRENT,
    OBDA_ADMIN_ACK_STALE,
    OBDA_ADMIN_ACK_REJECTED,
} obda_admin_ack_t;

typedef enum {
    OBDA_ADMIN_R_NONE = 0,
    OBDA_ADMIN_R_WRONG_DEVICE,
    OBDA_ADMIN_R_EXPIRED,
    OBDA_ADMIN_R_UNREVOKE,    /* a revoked kid listed as not revoked */
    OBDA_ADMIN_R_KID_CHANGED, /* a known kid with another user_id or epoch */
    OBDA_ADMIN_R_STORAGE,     /* the table could not be stored: the old one stays */
} obda_admin_reason_t;

/* "APPLIED", ... ("" for NONE) and "UNREVOKE", ... ("" for NONE). Never NULL. */
const char *obda_admin_ack_name(obda_admin_ack_t ack);
const char *obda_admin_reason_name(obda_admin_reason_t reason);

/*
 * The ack payload for v1/dev/{device_id}/admin_ack in canonical JSON (keys sorted, no spaces), the
 * bytes of kid-table-v1.json "acks":
 *   {"cur_ver":N[,"reason":"CODE"],"status":"APPLIED","table_ver":N,"ts":N,"type":"kid_table","v":1}
 * reason exactly with REJECTED. OBDA_ERR_INVALID_ARG for ACK_NONE, a reason without REJECTED (or
 * REJECTED without one), NULL pointers or cap too small (out is then "").
 */
obda_err_t obda_admin_ack_json(obda_admin_ack_t ack, obda_admin_reason_t reason, uint32_t table_ver, uint32_t cur_ver,
                               uint32_t ts, char *out, size_t cap, size_t *out_len);

#ifdef __cplusplus
}
#endif
