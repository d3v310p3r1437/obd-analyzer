/*
 * Cryptography used by the command protocol. SECURITY-REVIEW.
 *
 * CLAUDE.md rule 5: no home-made cryptography. P3-05 implements these with mbedTLS / PSA and
 * proves them against docs/specs/test-vectors/. Until then every function fails closed: the
 * MAC check never succeeds, so no command can be accepted by mistake.
 * Ed25519 (MQTT signatures) waits on the owner decision in docs/OWNER-ACTIONS.md section 1.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OBDA_CRYPTO_SHA256_LEN 32u

/* HMAC-SHA256(key, msg). Skeleton: zeroes out and returns OBDA_ERR_NOT_IMPLEMENTED. */
obda_err_t obda_crypto_hmac_sha256(const uint8_t *key, size_t key_len, const uint8_t *msg, size_t msg_len,
                                   uint8_t out[OBDA_CRYPTO_SHA256_LEN]);

/* HKDF-SHA256 (RFC 5869). Skeleton: zeroes out and returns OBDA_ERR_NOT_IMPLEMENTED. */
obda_err_t obda_crypto_hkdf_sha256(const uint8_t *ikm, size_t ikm_len, const uint8_t *salt, size_t salt_len,
                                   const uint8_t *info, size_t info_len, uint8_t *out, size_t out_len);

/* Constant-time comparison of two MACs. Skeleton: always false (fail closed). */
bool obda_crypto_mac_equal(const uint8_t *a, const uint8_t *b, size_t len);

#ifdef __cplusplus
}
#endif
