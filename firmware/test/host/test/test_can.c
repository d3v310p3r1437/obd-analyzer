#include "obda_can.h"
#include "unity.h"

void setUp(void) {}
void tearDown(void) {}

static void test_obd_response_ids(void)
{
    TEST_ASSERT_FALSE(obda_can_is_obd_response_id(0x7DFu, false));
    TEST_ASSERT_FALSE(obda_can_is_obd_response_id(0x7E0u, false));
    TEST_ASSERT_TRUE(obda_can_is_obd_response_id(0x7E8u, false));
    TEST_ASSERT_TRUE(obda_can_is_obd_response_id(0x7EFu, false));
    TEST_ASSERT_FALSE(obda_can_is_obd_response_id(0x7F0u, false));
    TEST_ASSERT_TRUE(obda_can_is_obd_response_id(0x18DAF110u, true));
    TEST_ASSERT_FALSE(obda_can_is_obd_response_id(0x18DB33F1u, true));
    TEST_ASSERT_FALSE(obda_can_is_obd_response_id(0x18DA10F1u, true));
    TEST_ASSERT_FALSE(obda_can_is_obd_response_id(0x7E8u, true));
}

static void test_rate_init_limits(void)
{
    obda_can_rate_t rate;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_can_rate_init(&rate, 0u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_can_rate_init(&rate, 11u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_can_rate_init(NULL, 5u));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_can_rate_init(&rate, 10u));
    TEST_ASSERT_EQUAL_UINT32(100u, rate.min_interval_ms);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_can_rate_init(&rate, 3u));
    TEST_ASSERT_EQUAL_UINT32(334u, rate.min_interval_ms); /* rounded up, never faster */
}

static void test_rate_spacing(void)
{
    obda_can_rate_t rate;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_can_rate_init(&rate, 10u));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_can_rate_try(&rate, 5000u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_RATE_LIMITED, obda_can_rate_try(&rate, 5000u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_RATE_LIMITED, obda_can_rate_try(&rate, 5099u));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_can_rate_try(&rate, 5100u));
    /* A refused attempt does not move the window. */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_RATE_LIMITED, obda_can_rate_try(&rate, 5150u));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_can_rate_try(&rate, 5200u));
}

static void test_rate_never_exceeds_ten_per_second(void)
{
    obda_can_rate_t rate;
    unsigned sent = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_can_rate_init(&rate, 10u));
    for (uint32_t t = 0u; t < 1000u; t++) {
        if (obda_can_rate_try(&rate, t) == OBDA_OK) {
            sent++;
        }
    }
    TEST_ASSERT_EQUAL_UINT(10u, sent);
}

static void test_rate_survives_clock_wrap(void)
{
    obda_can_rate_t rate;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_can_rate_init(&rate, 10u));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_can_rate_try(&rate, 0xFFFFFFF0u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_RATE_LIMITED, obda_can_rate_try(&rate, 0x00000010u));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_can_rate_try(&rate, 0x00000054u));
}

static void test_rate_uninitialised_is_refused(void)
{
    obda_can_rate_t rate = {0};
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_can_rate_try(&rate, 1u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_can_rate_try(NULL, 1u));
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_obd_response_ids);
    RUN_TEST(test_rate_init_limits);
    RUN_TEST(test_rate_spacing);
    RUN_TEST(test_rate_never_exceeds_ten_per_second);
    RUN_TEST(test_rate_survives_clock_wrap);
    RUN_TEST(test_rate_uninitialised_is_refused);
    return UNITY_END();
}
