#include "obda_power.h"
#include "unity.h"

void setUp(void) {}
void tearDown(void) {}

static void test_voltage_bands_follow_plan_thresholds(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_VBAND_CUTOFF, obda_power_voltage_band(0u));
    TEST_ASSERT_EQUAL_INT(OBDA_VBAND_CUTOFF, obda_power_voltage_band(11799u));
    TEST_ASSERT_EQUAL_INT(OBDA_VBAND_LOW, obda_power_voltage_band(11800u));
    TEST_ASSERT_EQUAL_INT(OBDA_VBAND_LOW, obda_power_voltage_band(12199u));
    TEST_ASSERT_EQUAL_INT(OBDA_VBAND_NORMAL, obda_power_voltage_band(12200u));
    TEST_ASSERT_EQUAL_INT(OBDA_VBAND_NORMAL, obda_power_voltage_band(12600u));
    TEST_ASSERT_EQUAL_INT(OBDA_VBAND_NORMAL, obda_power_voltage_band(13200u));
    TEST_ASSERT_EQUAL_INT(OBDA_VBAND_CHARGING, obda_power_voltage_band(13201u));
    TEST_ASSERT_EQUAL_INT(OBDA_VBAND_CHARGING, obda_power_voltage_band(36000u));
}

static void test_state_names(void)
{
    TEST_ASSERT_EQUAL_STRING("DRIVING", obda_power_state_name(OBDA_POWER_DRIVING));
    TEST_ASSERT_EQUAL_STRING("STANDBY", obda_power_state_name(OBDA_POWER_STANDBY));
    TEST_ASSERT_EQUAL_STRING("SLEEP", obda_power_state_name(OBDA_POWER_SLEEP));
    TEST_ASSERT_EQUAL_STRING("LOW_BATT", obda_power_state_name(OBDA_POWER_LOW_BATT));
    TEST_ASSERT_EQUAL_STRING("CUTOFF", obda_power_state_name(OBDA_POWER_CUTOFF));
    TEST_ASSERT_EQUAL_STRING("INVALID", obda_power_state_name((obda_power_state_t)42));
}

static void test_standby_lasts_ten_minutes(void)
{
    TEST_ASSERT_EQUAL_UINT32(600000u, OBDA_POWER_STANDBY_MS);
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_voltage_bands_follow_plan_thresholds);
    RUN_TEST(test_state_names);
    RUN_TEST(test_standby_lasts_ten_minutes);
    return UNITY_END();
}
