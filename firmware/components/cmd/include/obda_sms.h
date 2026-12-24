/*
 * SMS command channel (docs/specs/command-protocol.md sections 2, 3 and 6). SECURITY-REVIEW.
 *
 * Request:  <ver>.<cmd>.<kid>.<ctr>.<ts>.<mac>
 * Reply:    1.R.<cmd>.<ctr>.<status>.<data>.<mac>
 * MAC:      base64url(HMAC-SHA256(K_user, domain "|" device_id "|" body)[0:16])
 * K_user:   HKDF-SHA256(K_dev, "OBDA-v1", "sms|" user_id "|" epoch ["|" gen when gen != 0], 32)
 *
 * Byte-for-byte the same rules as packages/protocol (sms.ts) and the shared vectors in
 * docs/specs/test-vectors/sms-v1.json. Nothing here runs a command: a verified request still
 * needs the role and interlock checks (SECURITY.md section 2, P4-02).
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_cmd.h"
#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OBDA_SMS_MAX_LEN 160u
#define OBDA_SMS_KEY_LEN 32u
#define OBDA_SMS_MAC_LEN 16u
#define OBDA_SMS_MAC_CHARS 22u
#define OBDA_SMS_TS_WINDOW_S 300u
#define OBDA_SMS_KID_MAX 8u
#define OBDA_SMS_ID_MAX 64u /* device_id, user_id: [A-Za-z0-9_-]{1,64} */

/* Verification outcome; the names match the "expect" codes of sms-v1.json. */
typedef enum {
    OBDA_SMS_OK = 0,
    OBDA_SMS_FORMAT,      /* drop silently, never reply */
    OBDA_SMS_UNKNOWN_KID,
    OBDA_SMS_REVOKED,
    OBDA_SMS_BAD_MAC,
    OBDA_SMS_REPLAY,
    OBDA_SMS_EXPIRED,
    OBDA_SMS_INTERNAL, /* crypto or argument failure: treat like a rejection, run nothing */
} obda_sms_result_t;

/* Short stable name for logs and tests ("OK", "BAD_MAC", ...). Never NULL. */
const char *obda_sms_result_name(obda_sms_result_t result);

/* One row of the device's kid table (kept in NVS, only changed by signed MQTT admin messages). */
typedef struct {
    char user_id[OBDA_SMS_ID_MAX + 1u]; /* NUL-terminated */
    uint32_t epoch;
    uint32_t gen; /* key generation (lost phone); 0 = the original derivation */
    uint32_t last_ctr;
    bool revoked;
    uint8_t role; /* opaque here; checked by the caller before running anything */
} obda_sms_kid_record_t;

/* Looks up kid (kid_len chars, not NUL-terminated). Returns false when the kid is unknown. */
typedef bool (*obda_sms_kid_lookup_fn)(void *user, const char *kid, size_t kid_len, obda_sms_kid_record_t *out);

typedef struct {
    const uint8_t *k_dev;  /* 32-byte device key */
    const char *device_id; /* NUL-terminated, [A-Za-z0-9_-]{1,64} */
    obda_sms_kid_lookup_fn lookup;
    void *lookup_user;
    /* Only a trusted clock (obda_cmd_clock.h), never the signed floor's lower bound: the window is
     * two-sided. A high-risk command (UNL, EST) with ts = 0 is EXPIRED whatever the clock
     * (command-protocol.md section 10.6); without a trusted clock the pipeline refuses it later. */
    bool clock_trusted;
    uint32_t now; /* unix seconds */
} obda_sms_verify_ctx_t;

typedef struct {
    const obda_cmd_def_t *cmd;
    char kid[OBDA_SMS_KID_MAX + 1u];
    uint32_t ctr;
    uint32_t ts;
    uint8_t role; /* copied from the kid record */
    /*
     * True when the MAC was valid and ctr > last_ctr (result OK or EXPIRED). The caller MUST then
     * store last_ctr = ctr for this kid and commit NVS before doing anything else (spec section 3
     * step 4 comes before the time check), so an expired message can never be replayed later
     * when the clock is no longer trusted.
     */
    bool commit_ctr;
} obda_sms_request_t;

/* K_user = HKDF-SHA256(K_dev, "OBDA-v1", "sms|" user_id "|" epoch). user_id NUL-terminated. Same as
 * obda_sms_derive_user_key_gen with gen 0. */
obda_err_t obda_sms_derive_user_key(const uint8_t k_dev[OBDA_SMS_KEY_LEN], const char *user_id, uint32_t epoch,
                                    uint8_t out[OBDA_SMS_KEY_LEN]);

/* K_user of key generation gen (command-protocol.md section 2): info "sms|" user_id "|" epoch, followed by
 * "|" gen only when gen != 0, so gen 0 is the original derivation (sms-v1.json key_derivation). */
obda_err_t obda_sms_derive_user_key_gen(const uint8_t k_dev[OBDA_SMS_KEY_LEN], const char *user_id, uint32_t epoch,
                                        uint32_t gen, uint8_t out[OBDA_SMS_KEY_LEN]);

/*
 * Verifies an incoming command SMS in the spec's order: format -> kid known -> not revoked ->
 * MAC (constant time) -> ctr > last_ctr -> time window (only with a trusted clock and ts != 0).
 * out is filled as far as the checks got; out->cmd is only meaningful for OK.
 */
obda_sms_result_t obda_sms_verify(const char *text, size_t len, const obda_sms_verify_ctx_t *ctx,
                                  obda_sms_request_t *out);

/* Reply status words of spec section 3, in that order. */
typedef enum {
    OBDA_SMS_STATUS_OK = 0,
    OBDA_SMS_STATUS_DENIED,
    OBDA_SMS_STATUS_PRECOND,
    OBDA_SMS_STATUS_UNSUPPORTED,
    OBDA_SMS_STATUS_BUSY,
    OBDA_SMS_STATUS_ERROR,
    OBDA_SMS_STATUS_COUNT,
} obda_sms_status_t;

/*
 * Builds a reply SMS into out (cap bytes, NUL-terminated). data NULL or "" means "-";
 * otherwise it must match [0-9A-Za-z.,:+_-]+. OBDA_ERR_INVALID_ARG for a bad argument or a reply
 * longer than OBDA_SMS_MAX_LEN or cap.
 */
obda_err_t obda_sms_build_reply(const uint8_t k_user[OBDA_SMS_KEY_LEN], const char *device_id,
                                const obda_cmd_def_t *cmd, uint32_t ctr, obda_sms_status_t status, const char *data,
                                char *out, size_t cap, size_t *out_len);

typedef struct {
    const obda_cmd_def_t *cmd;
    uint32_t ctr;
    obda_sms_status_t status;
    const char *data; /* points into the verified text, data_len chars */
    size_t data_len;
} obda_sms_reply_t;

/*
 * Checks a reply (app or bench side): OBDA_SMS_OK, OBDA_SMS_FORMAT or OBDA_SMS_BAD_MAC.
 * Matching ctr against the pending request is the caller's job.
 */
obda_sms_result_t obda_sms_verify_reply(const char *text, size_t len, const uint8_t k_user[OBDA_SMS_KEY_LEN],
                                        const char *device_id, obda_sms_reply_t *out);

#ifdef __cplusplus
}
#endif
