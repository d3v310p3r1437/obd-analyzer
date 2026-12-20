/* Field checks shared by the SMS and MQTT parsers (command-protocol.md section 6). Private. */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_crypto.h"
#include "obda_json.h"

/* [A-Za-z0-9_-]{1,64}: device_id, user_id (never contains the '|' MAC/HKDF separator). */
bool obda_v_is_id(const char *s, size_t n);

/* [0-9a-z]{1,8} */
bool obda_v_is_kid(const char *s, size_t n);

/* Canonical unsigned decimal u32: no sign, no leading zeros, at most 4294967295. */
bool obda_v_parse_u32(const char *s, size_t n, uint32_t *out);

/* The uuid accepted by zod 4 z.uuid(): RFC 9562 version 1-8 and variant 10xx, or the nil / max uuid. */
bool obda_v_is_uuid(const char *s, size_t n);

/* Outcome of obda_env_open. */
typedef enum {
    OBDA_ENV_OK = 0,
    OBDA_ENV_FORMAT,        /* not exactly {payload: object, sig: 64 bytes base64url}, or not canonical */
    OBDA_ENV_BAD_SIGNATURE, /* strict P-256 against every pinned key failed */
} obda_env_result_t;

/*
 * The signed MQTT envelope shared by commands (command-protocol.md section 4) and the kid table
 * sync (section 9): parses text into doc (whose node and string storage the caller set up, with
 * its own limits), checks {"payload": {...}, "sig": "<base64url r||s>"}, writes the canonical JSON
 * of the payload into canonical (cap bytes) and verifies the signature against any pinned key.
 * *payload is the payload's node index when OBDA_ENV_OK. The payload schema is the caller's.
 */
obda_env_result_t obda_env_open(obda_json_doc_t *doc, const char *text, size_t len, char *canonical, size_t cap,
                                const uint8_t (*server_pks)[OBDA_CRYPTO_P256_PK_LEN], size_t server_pk_count,
                                uint32_t *payload);
