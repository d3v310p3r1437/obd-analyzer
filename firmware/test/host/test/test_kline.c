#include <stdint.h>

#include "obda_kline.h"
#include "unity.h"

void setUp(void) {}
void tearDown(void) {}

static void test_checksum_is_sum_mod_256(void)
{
    /* ISO 14230 request 01 00 to the engine: C2 33 F1 01 00, checksum E7. */
    static const uint8_t req[] = {0xC2, 0x33, 0xF1, 0x01, 0x00};
    TEST_ASSERT_EQUAL_HEX8(0xE7, obda_kline_checksum(req, sizeof req));
    static const uint8_t wrap[] = {0xFF, 0xFF, 0x03};
    TEST_ASSERT_EQUAL_HEX8(0x01, obda_kline_checksum(wrap, sizeof wrap));
    TEST_ASSERT_EQUAL_HEX8(0x00, obda_kline_checksum(req, 0u));
    TEST_ASSERT_EQUAL_HEX8(0x00, obda_kline_checksum(NULL, 4u));
}

static void test_verify(void)
{
    static const uint8_t ok[] = {0xC2, 0x33, 0xF1, 0x01, 0x00, 0xE7};
    static const uint8_t bad[] = {0xC2, 0x33, 0xF1, 0x01, 0x00, 0xE8};
    static const uint8_t short_msg[] = {0x00};
    TEST_ASSERT_TRUE(obda_kline_verify(ok, sizeof ok));
    TEST_ASSERT_FALSE(obda_kline_verify(bad, sizeof bad));
    TEST_ASSERT_FALSE(obda_kline_verify(short_msg, sizeof short_msg));
    TEST_ASSERT_FALSE(obda_kline_verify(NULL, 6u));
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_checksum_is_sum_mod_256);
    RUN_TEST(test_verify);
    return UNITY_END();
}
