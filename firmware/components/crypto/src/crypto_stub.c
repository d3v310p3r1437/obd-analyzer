/*
 * SECURITY-REVIEW: fail-closed placeholders until P3-05 wires in mbedTLS / PSA.
 * Do not replace these with hand-written primitives (CLAUDE.md rule 5).
 */
#include "obda_crypto.h"

#include <string.h>

obda_err_t obda_crypto_hmac_sha256(const uint8_t *key, size_t key_len, const uint8_t *msg, size_t msg_len,
                                   uint8_t out[OBDA_CRYPTO_SHA256_LEN])
{
    (void)key;
    (void)key_len;
    (void)msg;
    (void)msg_len;
    if (out != NULL) {
        memset(out, 0, OBDA_CRYPTO_SHA256_LEN);
    }
    return OBDA_ERR_NOT_IMPLEMENTED;
}

obda_err_t obda_crypto_hkdf_sha256(const uint8_t *ikm, size_t ikm_len, const uint8_t *salt, size_t salt_len,
                                   const uint8_t *info, size_t info_len, uint8_t *out, size_t out_len)
{
    (void)ikm;
    (void)ikm_len;
    (void)salt;
    (void)salt_len;
    (void)info;
    (void)info_len;
    if (out != NULL && out_len > 0u) {
        memset(out, 0, out_len);
    }
    return OBDA_ERR_NOT_IMPLEMENTED;
}

bool obda_crypto_mac_equal(const uint8_t *a, const uint8_t *b, size_t len)
{
    (void)a;
    (void)b;
    (void)len;
    return false;
}
