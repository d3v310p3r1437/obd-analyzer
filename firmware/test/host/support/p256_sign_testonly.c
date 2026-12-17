/* TEST ONLY. See p256_sign_testonly.h. */
#include "p256_sign_testonly.h"

#include "mbedtls/bignum.h"
#include "mbedtls/ecdsa.h"
#include "mbedtls/ecp.h"
#include "mbedtls/md.h"

/* Blinding randomness only; RFC 6979 fixes k, so the signature does not depend on it. */
static int blind_rng(void *ctx, unsigned char *out, size_t len)
{
    unsigned char *counter = ctx;
    for (size_t i = 0u; i < len; i++) {
        out[i] = (unsigned char)(*counter + i);
    }
    (*counter)++;
    return 0;
}

int test_p256_sign(const uint8_t sk[32], const uint8_t *msg, size_t msg_len, uint8_t sig[64])
{
    static const uint8_t empty = 0u;
    uint8_t hash[32];
    if (mbedtls_md(mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), msg != NULL ? msg : &empty, msg_len, hash) != 0) {
        return 0;
    }
    mbedtls_ecp_group grp;
    mbedtls_mpi d;
    mbedtls_mpi r;
    mbedtls_mpi s;
    mbedtls_mpi half_n;
    mbedtls_ecp_group_init(&grp);
    mbedtls_mpi_init(&d);
    mbedtls_mpi_init(&r);
    mbedtls_mpi_init(&s);
    mbedtls_mpi_init(&half_n);
    unsigned char counter = 0u;
    int ok = mbedtls_ecp_group_load(&grp, MBEDTLS_ECP_DP_SECP256R1) == 0 && mbedtls_mpi_read_binary(&d, sk, 32u) == 0 &&
             mbedtls_ecdsa_sign_det_ext(&grp, &r, &s, &d, hash, sizeof hash, MBEDTLS_MD_SHA256, blind_rng, &counter) ==
                 0 &&
             mbedtls_mpi_copy(&half_n, &grp.N) == 0 && mbedtls_mpi_shift_r(&half_n, 1u) == 0;
    if (ok && mbedtls_mpi_cmp_mpi(&s, &half_n) > 0) {
        ok = mbedtls_mpi_sub_mpi(&s, &grp.N, &s) == 0; /* low-S */
    }
    ok = ok && mbedtls_mpi_write_binary(&r, sig, 32u) == 0 && mbedtls_mpi_write_binary(&s, sig + 32, 32u) == 0;
    mbedtls_mpi_free(&half_n);
    mbedtls_mpi_free(&s);
    mbedtls_mpi_free(&r);
    mbedtls_mpi_free(&d);
    mbedtls_ecp_group_free(&grp);
    return ok;
}
