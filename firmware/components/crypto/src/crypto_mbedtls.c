/*
 * SECURITY-REVIEW: thin wrappers over mbedTLS. No primitive is implemented here (CLAUDE.md rule 5).
 */
#include "obda_crypto.h"

#include <string.h>

#include "mbedtls/constant_time.h"
#include "mbedtls/hkdf.h"
#include "mbedtls/md.h"

static const uint8_t k_empty = 0u;

static const mbedtls_md_info_t *sha256_info(void)
{
    return mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
}

obda_err_t obda_crypto_hmac_sha256(const uint8_t *key, size_t key_len, const uint8_t *msg, size_t msg_len,
                                   uint8_t out[OBDA_CRYPTO_SHA256_LEN])
{
    if (out == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    memset(out, 0, OBDA_CRYPTO_SHA256_LEN);
    if (key == NULL || key_len == 0u || (msg == NULL && msg_len > 0u)) {
        return OBDA_ERR_INVALID_ARG;
    }
    const mbedtls_md_info_t *md = sha256_info();
    if (md == NULL) {
        return OBDA_ERR_NOT_IMPLEMENTED;
    }
    if (mbedtls_md_hmac(md, key, key_len, msg != NULL ? msg : &k_empty, msg_len, out) != 0) {
        memset(out, 0, OBDA_CRYPTO_SHA256_LEN);
        return OBDA_ERR_INVALID_ARG;
    }
    return OBDA_OK;
}

obda_err_t obda_crypto_hkdf_sha256(const uint8_t *ikm, size_t ikm_len, const uint8_t *salt, size_t salt_len,
                                   const uint8_t *info, size_t info_len, uint8_t *out, size_t out_len)
{
    if (out == NULL || out_len == 0u) {
        return OBDA_ERR_INVALID_ARG;
    }
    memset(out, 0, out_len);
    if (ikm == NULL || ikm_len == 0u || (salt == NULL && salt_len > 0u) || (info == NULL && info_len > 0u) ||
        out_len > 255u * OBDA_CRYPTO_SHA256_LEN) {
        return OBDA_ERR_INVALID_ARG;
    }
    const mbedtls_md_info_t *md = sha256_info();
    if (md == NULL) {
        return OBDA_ERR_NOT_IMPLEMENTED;
    }
    if (mbedtls_hkdf(md, salt != NULL ? salt : &k_empty, salt_len, ikm, ikm_len, info != NULL ? info : &k_empty,
                     info_len, out, out_len) != 0) {
        memset(out, 0, out_len);
        return OBDA_ERR_INVALID_ARG;
    }
    return OBDA_OK;
}

bool obda_crypto_mac_equal(const uint8_t *a, const uint8_t *b, size_t len)
{
    if (a == NULL || b == NULL || len == 0u) {
        return false;
    }
    return mbedtls_ct_memcmp(a, b, len) == 0;
}
