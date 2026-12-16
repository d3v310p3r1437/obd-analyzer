#include <stdint.h>

#include "obda_imu.h"
#include "unity.h"

void setUp(void) {}
void tearDown(void) {}

static uint8_t threshold(uint16_t mg, uint8_t fs)
{
    uint8_t reg = 0xAA;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_imu_wake_threshold(mg, fs, &reg));
    return reg;
}

static void test_threshold_steps_per_full_scale(void)
{
    TEST_ASSERT_EQUAL_UINT8(16u, threshold(256u, 2u)); /* 16 mg/LSB */
    TEST_ASSERT_EQUAL_UINT8(8u, threshold(256u, 4u));  /* 32 mg/LSB */
    TEST_ASSERT_EQUAL_UINT8(4u, threshold(256u, 8u));  /* 62 mg/LSB, 4.13 -> 4 */
    TEST_ASSERT_EQUAL_UINT8(1u, threshold(186u, 16u)); /* 186 mg/LSB */
}

static void test_threshold_rounds_to_nearest_and_never_zero(void)
{
    TEST_ASSERT_EQUAL_UINT8(2u, threshold(24u, 2u)); /* 1.5 -> 2 */
    TEST_ASSERT_EQUAL_UINT8(1u, threshold(23u, 2u)); /* 1.44 -> 1 */
    TEST_ASSERT_EQUAL_UINT8(1u, threshold(0u, 2u));
    TEST_ASSERT_EQUAL_UINT8(127u, threshold(2032u, 2u));
}

static void test_threshold_rejects_bad_input(void)
{
    uint8_t reg = 0xAA;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_imu_wake_threshold(2048u, 2u, &reg));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_imu_wake_threshold(100u, 3u, &reg));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_imu_wake_threshold(100u, 2u, NULL));
    TEST_ASSERT_EQUAL_UINT8(0xAA, reg);
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_threshold_steps_per_full_scale);
    RUN_TEST(test_threshold_rounds_to_nearest_and_never_zero);
    RUN_TEST(test_threshold_rejects_bad_input);
    return UNITY_END();
}
