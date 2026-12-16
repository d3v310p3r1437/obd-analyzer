#include <stdint.h>
#include <string.h>

#include "obda_crypto.h"
#include "unity.h"

void setUp(void) {}
void tearDown(void) {}

/* Until P3-05, every primitive must fail closed so that no command can be accepted. */
static void test_hmac_stub_fails_closed(void)
{
    uint8_t out[OBDA_CRYPTO_SHA256_LEN];
    uint8_t zero[OBDA_CRYPTO_SHA256_LEN] = {0};
    memset(out, 0xAB, sizeof out);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_NOT_IMPLEMENTED, obda_crypto_hmac_sha256((const uint8_t *)"k", 1u,
                                                                            (const uint8_t *)"m", 1u, out));
    TEST_ASSERT_EQUAL_MEMORY(zero, out, sizeof out);
}

static void test_hkdf_stub_fails_closed(void)
{
    uint8_t out[48];
    uint8_t zero[48] = {0};
    memset(out, 0xAB, sizeof out);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_NOT_IMPLEMENTED,
                          obda_crypto_hkdf_sha256((const uint8_t *)"k", 1u, NULL, 0u, NULL, 0u, out, sizeof out));
    TEST_ASSERT_EQUAL_MEMORY(zero, out, sizeof out);
}

static void test_mac_compare_stub_never_matches(void)
{
    static const uint8_t a[16] = {1, 2, 3};
    TEST_ASSERT_FALSE(obda_crypto_mac_equal(a, a, sizeof a));
    TEST_ASSERT_FALSE(obda_crypto_mac_equal(a, a, 0u));
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_hmac_stub_fails_closed);
    RUN_TEST(test_hkdf_stub_fails_closed);
    RUN_TEST(test_mac_compare_stub_never_matches);
    return UNITY_END();
}
