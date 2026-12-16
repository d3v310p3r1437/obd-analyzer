#include "obda_err.h"
#include "unity.h"

void setUp(void) {}
void tearDown(void) {}

static void test_err_names_are_stable(void)
{
    TEST_ASSERT_EQUAL_STRING("OK", obda_err_name(OBDA_OK));
    TEST_ASSERT_EQUAL_STRING("INVALID_ARG", obda_err_name(OBDA_ERR_INVALID_ARG));
    TEST_ASSERT_EQUAL_STRING("PARSE", obda_err_name(OBDA_ERR_PARSE));
    TEST_ASSERT_EQUAL_STRING("NOT_FOUND", obda_err_name(OBDA_ERR_NOT_FOUND));
    TEST_ASSERT_EQUAL_STRING("RATE_LIMITED", obda_err_name(OBDA_ERR_RATE_LIMITED));
    TEST_ASSERT_EQUAL_STRING("NOT_IMPLEMENTED", obda_err_name(OBDA_ERR_NOT_IMPLEMENTED));
    TEST_ASSERT_EQUAL_STRING("UNKNOWN", obda_err_name((obda_err_t)-99));
}

static void test_zero_initialised_tristate_is_unknown(void)
{
    struct {
        obda_tristate_t speed_zero;
    } conditions = {0};
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, conditions.speed_zero);
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_err_names_are_stable);
    RUN_TEST(test_zero_initialised_tristate_is_unknown);
    return UNITY_END();
}
