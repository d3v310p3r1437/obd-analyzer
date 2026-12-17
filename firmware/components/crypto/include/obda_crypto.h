/*
 * Cryptography used by the command protocol. SECURITY-REVIEW.
 *
 * CLAUDE.md rule 5: no home-made cryptography. HMAC-SHA256, HKDF-SHA256 and the constant-time
 * comparison are thin wrappers over mbedTLS (the copy that ships with ESP-IDF on the device, the
 * same pinned release in host tests) and are proven against RFC 4231 / RFC 5869 and
 * docs/specs/test-vectors/.
 *
 * MQTT command signatures are ECDSA P-256 / SHA-256 (mbedtls_ecdsa_verify), proven against
 * RFC 6979 A.2.5 and docs/specs/test-vectors/mqtt-v1.json. mbedTLS 3.6 has no Ed25519, so the
 * protocol moved from Ed25519 to P-256 (docs/specs/command-protocol.md section 6).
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
#define OBDA_CRYPTO_P256_PK_LEN 65u  /* uncompressed SEC1: 0x04 || X || Y */
#define OBDA_CRYPTO_P256_SIG_LEN 64u /* r || s, 32 bytes each, big-endian */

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
 * Strict ECDSA P-256 verification of sig = r || s over SHA-256(msg) with public key pk.
 * OBDA_OK only when pk is an uncompressed point on the curve, 1 <= r < n, 1 <= s <= n/2 (low-S, so a
 * message has exactly one valid signature) and the signature verifies. OBDA_ERR_INVALID_ARG for
 * NULL pointers, OBDA_ERR_PARSE for everything else (invalid key, invalid signature, mbedTLS
 * error such as an allocation failure). Every non-OK result is a rejection.
 */
obda_err_t obda_crypto_p256_verify(const uint8_t pk[OBDA_CRYPTO_P256_PK_LEN], const uint8_t *msg, size_t msg_len,
                                   const uint8_t sig[OBDA_CRYPTO_P256_SIG_LEN]);

#ifdef __cplusplus
}
#endif
