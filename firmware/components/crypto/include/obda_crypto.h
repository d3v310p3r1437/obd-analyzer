/*
 * Cryptography used by the command protocol. SECURITY-REVIEW.
 *
 * CLAUDE.md rule 5: no home-made cryptography. HMAC-SHA256, HKDF-SHA256 and the constant-time
 * comparison are thin wrappers over mbedTLS (the copy that ships with ESP-IDF on the device, the
 * same pinned release in host tests) and are proven against RFC 4231 / RFC 5869 and
 * docs/specs/test-vectors/.
 *
 * Ed25519 (MQTT command signatures) is NOT available: mbedTLS 3.6 has no EdDSA implementation,
 * and choosing another library is an owner decision (docs/OWNER-ACTIONS.md section 1). Until that
 * decision the firmware build links crypto_ed25519_unavailable.c, which fails closed, so no MQTT
 * command can be accepted. Host tests link a test-only OpenSSL verifier instead.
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
#define OBDA_CRYPTO_ED25519_PK_LEN 32u
#define OBDA_CRYPTO_ED25519_SIG_LEN 64u

/*
 * HMAC-SHA256(key, msg). On any error out is zeroed and the error returned
 * (OBDA_ERR_INVALID_ARG for NULL pointers or an empty key).
 */
obda_err_t obda_crypto_hmac_sha256(const uint8_t *key, size_t key_len, const uint8_t *msg, size_t msg_len,
                                   uint8_t out[OBDA_CRYPTO_SHA256_LEN]);

/*
 * HKDF-SHA256 (RFC 5869), extract and expand. salt and info may be NULL when their length is 0.
 * out_len must be 1..255*32. On any error out is zeroed and the error returned.
 */
obda_err_t obda_crypto_hkdf_sha256(const uint8_t *ikm, size_t ikm_len, const uint8_t *salt, size_t salt_len,
                                   const uint8_t *info, size_t info_len, uint8_t *out, size_t out_len);

/*
 * Constant-time comparison of two MACs (mbedtls_ct_memcmp). False for NULL pointers or len 0,
 * so an empty or missing MAC never matches.
 */
bool obda_crypto_mac_equal(const uint8_t *a, const uint8_t *b, size_t len);

/*
 * Strict RFC 8032 Ed25519 verification of sig over msg with public key pk.
 * OBDA_OK only for a valid signature. The firmware build always returns
 * OBDA_ERR_NOT_IMPLEMENTED (fail closed) until the owner picks an Ed25519 implementation.
 */
obda_err_t obda_crypto_ed25519_verify(const uint8_t pk[OBDA_CRYPTO_ED25519_PK_LEN], const uint8_t *msg,
                                      size_t msg_len, const uint8_t sig[OBDA_CRYPTO_ED25519_SIG_LEN]);

#ifdef __cplusplus
}
#endif
