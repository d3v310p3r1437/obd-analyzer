#include <stdint.h>

#include "obda_modem.h"
#include "unity.h"

void setUp(void) {}
void tearDown(void) {}

static void expect_dbm(const char *line, int expected)
{
    int16_t dbm = 1;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_csq(line, &dbm));
    TEST_ASSERT_EQUAL_INT(expected, dbm);
}

static void expect_err(const char *line, obda_err_t expected)
{
    int16_t dbm = 7;
    TEST_ASSERT_EQUAL_INT(expected, obda_modem_parse_csq(line, &dbm));
    TEST_ASSERT_EQUAL_INT(7, dbm); /* untouched on error */
}

static void test_csq_maps_to_dbm(void)
{
    expect_dbm("+CSQ: 0,99", -113);
    expect_dbm("+CSQ: 1,0", -111);
    expect_dbm("+CSQ: 23,99", -67);
    expect_dbm("+CSQ: 31,7", -51);
    expect_dbm("+CSQ:15,99", -83);
    expect_dbm("+CSQ: 20,99\r\n", -73);
}

static void test_csq_unknown_signal(void)
{
    expect_err("+CSQ: 99,99", OBDA_ERR_NOT_FOUND);
}

static void test_csq_rejects_malformed_lines(void)
{
    expect_err("", OBDA_ERR_PARSE);
    expect_err("OK", OBDA_ERR_PARSE);
    expect_err("+CSQ: ", OBDA_ERR_PARSE);
    expect_err("+CSQ: 32,99", OBDA_ERR_PARSE);
    expect_err("+CSQ: 23", OBDA_ERR_PARSE);
    expect_err("+CSQ: 23,8", OBDA_ERR_PARSE);
    expect_err("+CSQ: -1,99", OBDA_ERR_PARSE);
    expect_err("+CSQ: 23,99 junk", OBDA_ERR_PARSE);
    expect_err("+CSQ: 0023,99", OBDA_ERR_PARSE);
    expect_err("+csq: 23,99", OBDA_ERR_PARSE);
}

static void test_csq_null_arguments(void)
{
    int16_t dbm;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_parse_csq(NULL, &dbm));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_parse_csq("+CSQ: 1,0", NULL));
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_csq_maps_to_dbm);
    RUN_TEST(test_csq_unknown_signal);
    RUN_TEST(test_csq_rejects_malformed_lines);
    RUN_TEST(test_csq_null_arguments);
    return UNITY_END();
}
