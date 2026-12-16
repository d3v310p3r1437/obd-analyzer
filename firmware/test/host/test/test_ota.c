#include "obda_ota.h"
#include "unity.h"

void setUp(void) {}
void tearDown(void) {}

static obda_version_t v(const char *text)
{
    obda_version_t out = {0, 0, 0};
    TEST_ASSERT_EQUAL_INT_MESSAGE(OBDA_OK, obda_ota_version_parse(text, &out), text);
    return out;
}

static void test_parse_valid_versions(void)
{
    obda_version_t a = v("0.1.0");
    TEST_ASSERT_EQUAL_UINT16(0u, a.major);
    TEST_ASSERT_EQUAL_UINT16(1u, a.minor);
    TEST_ASSERT_EQUAL_UINT16(0u, a.patch);
    obda_version_t b = v("65535.10.207");
    TEST_ASSERT_EQUAL_UINT16(65535u, b.major);
    TEST_ASSERT_EQUAL_UINT16(10u, b.minor);
    TEST_ASSERT_EQUAL_UINT16(207u, b.patch);
}

static void test_parse_rejects_anything_loose(void)
{
    static const char *bad[] = {
        "",       "1",       "1.2",      "1.2.3.4", "1.2.3-rc1", "v1.2.3", " 1.2.3", "1.2.3 ",
        "01.2.3", "1.02.3",  "1.2.03",   "1..3",    "1.2.",      ".1.2",   "65536.0.0", "1.2.999999",
        "-1.2.3", "1.+2.3",  "1.2.3\n",
    };
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        obda_version_t out = {7, 7, 7};
        TEST_ASSERT_EQUAL_INT_MESSAGE(OBDA_ERR_PARSE, obda_ota_version_parse(bad[i], &out), bad[i]);
        TEST_ASSERT_EQUAL_UINT16(7u, out.major);
    }
    obda_version_t out;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_ota_version_parse(NULL, &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_ota_version_parse("1.2.3", NULL));
}

static void test_compare_is_numeric_per_part(void)
{
    obda_version_t a = v("1.2.3");
    obda_version_t b = v("1.10.0");
    obda_version_t c = v("2.0.0");
    obda_version_t d = v("1.2.3");
    TEST_ASSERT_TRUE(obda_ota_version_cmp(&a, &b) < 0);
    TEST_ASSERT_TRUE(obda_ota_version_cmp(&b, &a) > 0);
    TEST_ASSERT_TRUE(obda_ota_version_cmp(&c, &b) > 0);
    TEST_ASSERT_EQUAL_INT(0, obda_ota_version_cmp(&a, &d));
}

static void test_only_strict_upgrades_are_allowed(void)
{
    obda_version_t running = v("1.4.2");
    obda_version_t newer = v("1.4.3");
    obda_version_t same = v("1.4.2");
    obda_version_t older = v("1.3.9");
    TEST_ASSERT_TRUE(obda_ota_upgrade_allowed(&running, &newer));
    TEST_ASSERT_FALSE(obda_ota_upgrade_allowed(&running, &same));
    TEST_ASSERT_FALSE(obda_ota_upgrade_allowed(&running, &older));
    TEST_ASSERT_FALSE(obda_ota_upgrade_allowed(NULL, &newer));
    TEST_ASSERT_FALSE(obda_ota_upgrade_allowed(&running, NULL));
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_parse_valid_versions);
    RUN_TEST(test_parse_rejects_anything_loose);
    RUN_TEST(test_compare_is_numeric_per_part);
    RUN_TEST(test_only_strict_upgrades_are_allowed);
    return UNITY_END();
}
