#include <stdint.h>
#include <string.h>

#include "obda_crypto.h"
#include "unity.h"

void setUp(void) {}
void tearDown(void) {}

static void hex(const char *s, uint8_t *out, size_t n)
{
    for (size_t i = 0; i < n; i++) {
        unsigned v = 0;
        for (size_t k = 0; k < 2u; k++) {
            char c = s[2u * i + k];
            v = (v << 4) | (unsigned)(c <= '9' ? c - '0' : c - 'a' + 10);
        }
        out[i] = (uint8_t)v;
    }
}

/* RFC 4231 test case 1. */
static void test_hmac_rfc4231_case1(void)
{
    uint8_t key[20];
    uint8_t expected[32];
    uint8_t out[32];
    memset(key, 0x0b, sizeof key);
    hex("b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7", expected, 32u);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_crypto_hmac_sha256(key, sizeof key, (const uint8_t *)"Hi There", 8u, out));
    TEST_ASSERT_EQUAL_MEMORY(expected, out, 32u);
}

/* RFC 4231 test case 2 (key shorter than the block). */
static void test_hmac_rfc4231_case2(void)
{
    static const char msg[] = "what do ya want for nothing?";
    uint8_t expected[32];
    uint8_t out[32];
    hex("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843", expected, 32u);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_crypto_hmac_sha256((const uint8_t *)"Jefe", 4u, (const uint8_t *)msg,
                                                           sizeof msg - 1u, out));
    TEST_ASSERT_EQUAL_MEMORY(expected, out, 32u);
}

static void test_hmac_rejects_bad_arguments_and_zeroes_output(void)
{
    uint8_t out[32];
    uint8_t zero[32] = {0};
    memset(out, 0xAB, sizeof out);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_crypto_hmac_sha256(NULL, 0u, (const uint8_t *)"m", 1u, out));
    TEST_ASSERT_EQUAL_MEMORY(zero, out, sizeof out);
    memset(out, 0xAB, sizeof out);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_crypto_hmac_sha256((const uint8_t *)"k", 1u, NULL, 1u, out));
    TEST_ASSERT_EQUAL_MEMORY(zero, out, sizeof out);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_crypto_hmac_sha256((const uint8_t *)"k", 1u, NULL, 0u, NULL));
    /* An empty message is valid. */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_crypto_hmac_sha256((const uint8_t *)"k", 1u, NULL, 0u, out));
}

/* RFC 5869 test case 1. */
static void test_hkdf_rfc5869_case1(void)
{
    uint8_t ikm[22];
    uint8_t salt[13];
    uint8_t info[10];
    uint8_t expected[42];
    uint8_t out[42];
    memset(ikm, 0x0b, sizeof ikm);
    for (uint8_t i = 0; i < sizeof salt; i++) {
        salt[i] = i;
    }
    for (uint8_t i = 0; i < sizeof info; i++) {
        info[i] = (uint8_t)(0xf0u + i);
    }
    hex("3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865", expected, 42u);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_crypto_hkdf_sha256(ikm, sizeof ikm, salt, sizeof salt, info, sizeof info,
                                                           out, sizeof out));
    TEST_ASSERT_EQUAL_MEMORY(expected, out, sizeof out);
}

/* RFC 5869 test case 3 (empty salt and info). */
static void test_hkdf_rfc5869_case3(void)
{
    uint8_t ikm[22];
    uint8_t expected[42];
    uint8_t out[42];
    memset(ikm, 0x0b, sizeof ikm);
    hex("8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8", expected, 42u);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_crypto_hkdf_sha256(ikm, sizeof ikm, NULL, 0u, NULL, 0u, out, sizeof out));
    TEST_ASSERT_EQUAL_MEMORY(expected, out, sizeof out);
}

static void test_hkdf_rejects_bad_arguments(void)
{
    uint8_t out[32];
    uint8_t zero[32] = {0};
    memset(out, 0xAB, sizeof out);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_crypto_hkdf_sha256(NULL, 0u, NULL, 0u, NULL, 0u, out, 32u));
    TEST_ASSERT_EQUAL_MEMORY(zero, out, sizeof out);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG,
                          obda_crypto_hkdf_sha256((const uint8_t *)"k", 1u, NULL, 3u, NULL, 0u, out, 32u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG,
                          obda_crypto_hkdf_sha256((const uint8_t *)"k", 1u, NULL, 0u, NULL, 0u, out, 0u));
}

static void test_mac_equal(void)
{
    static const uint8_t a[16] = {1, 2, 3, 4};
    static const uint8_t b[16] = {1, 2, 3, 4};
    static const uint8_t c[16] = {1, 2, 3, 5};
    TEST_ASSERT_TRUE(obda_crypto_mac_equal(a, b, sizeof a));
    TEST_ASSERT_FALSE(obda_crypto_mac_equal(a, c, sizeof a));
    /* An empty or missing MAC never matches. */
    TEST_ASSERT_FALSE(obda_crypto_mac_equal(a, a, 0u));
    TEST_ASSERT_FALSE(obda_crypto_mac_equal(NULL, a, sizeof a));
    TEST_ASSERT_FALSE(obda_crypto_mac_equal(a, NULL, sizeof a));
}

/* RFC 6979 A.2.5: P-256 key, and the SHA-256 signature of "sample" (s is in the high half). */
#define RFC6979_PK                                                                                           \
    "0460fed4ba255a9d31c961eb74c6356d68c049b8923b61fa6ce669622e60f29fb6"                                     \
    "7903fe1008b8bc99a41ae9e95628bc64f2f1b20c2d7e9f5177a3c294d4462299"
#define RFC6979_R "efd48b2aacb6a8fd1140dd9cd45e81d69d2c877b56aaf991c34d0ea84eaf3716"
#define RFC6979_S_HIGH "f7cb1c942d657c41d436c7a1b6e29f65f3e900dbb9aff4064dc4ab2f843acda8"
#define RFC6979_S_LOW "0834e36ad29a83bf2bc9385e491d6099c8fdf9d1ed67aa7ea5f51f93782857a9" /* n - s */

static void p256_fixture(uint8_t pk[OBDA_CRYPTO_P256_PK_LEN], uint8_t sig[OBDA_CRYPTO_P256_SIG_LEN],
                         const char *s_hex)
{
    hex(RFC6979_PK, pk, OBDA_CRYPTO_P256_PK_LEN);
    hex(RFC6979_R, sig, 32u);
    hex(s_hex, sig + 32, 32u);
}

static void test_p256_rfc6979_low_s_verifies(void)
{
    uint8_t pk[OBDA_CRYPTO_P256_PK_LEN];
    uint8_t sig[OBDA_CRYPTO_P256_SIG_LEN];
    p256_fixture(pk, sig, RFC6979_S_LOW);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_crypto_p256_verify(pk, (const uint8_t *)"sample", 6u, sig));
    /* Other message, or a flipped bit in r. */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_crypto_p256_verify(pk, (const uint8_t *)"samplf", 6u, sig));
    sig[5] ^= 0x01u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_crypto_p256_verify(pk, (const uint8_t *)"sample", 6u, sig));
}

/* The same signature with s in the high half is mathematically valid but malleable: rejected. */
static void test_p256_rejects_high_s(void)
{
    uint8_t pk[OBDA_CRYPTO_P256_PK_LEN];
    uint8_t sig[OBDA_CRYPTO_P256_SIG_LEN];
    p256_fixture(pk, sig, RFC6979_S_HIGH);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_crypto_p256_verify(pk, (const uint8_t *)"sample", 6u, sig));
}

static void test_p256_rejects_out_of_range_r_s(void)
{
    uint8_t pk[OBDA_CRYPTO_P256_PK_LEN];
    uint8_t sig[OBDA_CRYPTO_P256_SIG_LEN];
    p256_fixture(pk, sig, RFC6979_S_LOW);
    memset(sig, 0, 32u); /* r = 0 */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_crypto_p256_verify(pk, (const uint8_t *)"sample", 6u, sig));
    p256_fixture(pk, sig, RFC6979_S_LOW);
    memset(sig + 32, 0, 32u); /* s = 0 */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_crypto_p256_verify(pk, (const uint8_t *)"sample", 6u, sig));
    p256_fixture(pk, sig, RFC6979_S_LOW);
    memset(sig, 0xff, 32u); /* r > n */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_crypto_p256_verify(pk, (const uint8_t *)"sample", 6u, sig));
}

static void test_p256_rejects_bad_keys_and_arguments(void)
{
    uint8_t pk[OBDA_CRYPTO_P256_PK_LEN];
    uint8_t sig[OBDA_CRYPTO_P256_SIG_LEN];
    p256_fixture(pk, sig, RFC6979_S_LOW);
    pk[0] = 0x03u; /* not the uncompressed form */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_crypto_p256_verify(pk, (const uint8_t *)"sample", 6u, sig));
    p256_fixture(pk, sig, RFC6979_S_LOW);
    pk[64] ^= 0x01u; /* point no longer on the curve */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_crypto_p256_verify(pk, (const uint8_t *)"sample", 6u, sig));
    memset(pk, 0, sizeof pk);
    pk[0] = 0x04u; /* (0, 0) is not a point */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_crypto_p256_verify(pk, (const uint8_t *)"sample", 6u, sig));
    p256_fixture(pk, sig, RFC6979_S_LOW);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_crypto_p256_verify(NULL, (const uint8_t *)"sample", 6u, sig));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_crypto_p256_verify(pk, NULL, 6u, sig));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_crypto_p256_verify(pk, (const uint8_t *)"sample", 6u, NULL));
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_hmac_rfc4231_case1);
    RUN_TEST(test_hmac_rfc4231_case2);
    RUN_TEST(test_hmac_rejects_bad_arguments_and_zeroes_output);
    RUN_TEST(test_hkdf_rfc5869_case1);
    RUN_TEST(test_hkdf_rfc5869_case3);
    RUN_TEST(test_hkdf_rejects_bad_arguments);
    RUN_TEST(test_mac_equal);
    RUN_TEST(test_p256_rfc6979_low_s_verifies);
    RUN_TEST(test_p256_rejects_high_s);
    RUN_TEST(test_p256_rejects_out_of_range_r_s);
    RUN_TEST(test_p256_rejects_bad_keys_and_arguments);
    return UNITY_END();
}
