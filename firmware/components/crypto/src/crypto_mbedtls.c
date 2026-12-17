/*
 * SECURITY-REVIEW: thin wrappers over mbedTLS. No primitive is implemented here (CLAUDE.md rule 5).
 */
#include "obda_crypto.h"

#include <string.h>

#include "mbedtls/bignum.h"
#include "mbedtls/constant_time.h"
#include "mbedtls/ecdsa.h"
#include "mbedtls/ecp.h"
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

/*
 * ECDSA P-256 / SHA-256 verification with mbedTLS (SECURITY-REVIEW).
 *
 * mbedtls_ecdsa_verify already rejects r or s outside [1, n-1]; the protocol also requires
 * s <= n/2 (low-S) so that a signature cannot be malleated into a second valid one, and an
 * uncompressed public key that mbedtls_ecp_check_pubkey accepts as a point on the curve.
 */
obda_err_t obda_crypto_p256_verify(const uint8_t pk[OBDA_CRYPTO_P256_PK_LEN], const uint8_t *msg, size_t msg_len,
                                   const uint8_t sig[OBDA_CRYPTO_P256_SIG_LEN])
{
    if (pk == NULL || sig == NULL || (msg == NULL && msg_len > 0u)) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (pk[0] != 0x04u) {
        return OBDA_ERR_PARSE; /* only the uncompressed form is pinned */
    }

    uint8_t hash[OBDA_CRYPTO_SHA256_LEN];
    if (mbedtls_md(sha256_info(), msg != NULL ? msg : &k_empty, msg_len, hash) != 0) {
        return OBDA_ERR_PARSE;
    }

    mbedtls_ecp_group grp;
    mbedtls_ecp_point q;
    mbedtls_mpi r;
    mbedtls_mpi s;
    mbedtls_mpi half_n;
    mbedtls_ecp_group_init(&grp);
    mbedtls_ecp_point_init(&q);
    mbedtls_mpi_init(&r);
    mbedtls_mpi_init(&s);
    mbedtls_mpi_init(&half_n);

    obda_err_t result = OBDA_ERR_PARSE;
    if (mbedtls_ecp_group_load(&grp, MBEDTLS_ECP_DP_SECP256R1) == 0 &&
        mbedtls_ecp_point_read_binary(&grp, &q, pk, OBDA_CRYPTO_P256_PK_LEN) == 0 &&
        mbedtls_ecp_check_pubkey(&grp, &q) == 0 &&
        mbedtls_mpi_read_binary(&r, sig, OBDA_CRYPTO_P256_SIG_LEN / 2u) == 0 &&
        mbedtls_mpi_read_binary(&s, sig + OBDA_CRYPTO_P256_SIG_LEN / 2u, OBDA_CRYPTO_P256_SIG_LEN / 2u) == 0 &&
        mbedtls_mpi_copy(&half_n, &grp.N) == 0 && mbedtls_mpi_shift_r(&half_n, 1u) == 0 &&
        mbedtls_mpi_cmp_mpi(&s, &half_n) <= 0 &&
        mbedtls_ecdsa_verify(&grp, hash, sizeof hash, &q, &r, &s) == 0) {
        result = OBDA_OK;
    }

    mbedtls_mpi_free(&half_n);
    mbedtls_mpi_free(&s);
    mbedtls_mpi_free(&r);
    mbedtls_ecp_point_free(&q);
    mbedtls_ecp_group_free(&grp);
    return result;
}
