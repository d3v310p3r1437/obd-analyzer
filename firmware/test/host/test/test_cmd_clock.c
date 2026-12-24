/* Host tests of the command clock (obda_cmd_clock.h, docs/specs/command-protocol.md section 10). */
#include <stdint.h>

#include "obda_cmd_clock.h"
#include "unity.h"

#define T0 1797409815u   /* 2026-12-16 08:30:15 UTC */
#define MS0 50000000ull  /* monotonic ms */

void setUp(void) {}
void tearDown(void) {}

static void test_elapsed_allows_for_drift(void)
{
    TEST_ASSERT_EQUAL_UINT32(0u, obda_clock_elapsed_low(0u));
    TEST_ASSERT_EQUAL_UINT32(0u, obda_clock_elapsed_low(999u));
    TEST_ASSERT_EQUAL_UINT32(49u, obda_clock_elapsed_low(49999u)); /* 49 s, under 50 s: nothing taken off */
    TEST_ASSERT_EQUAL_UINT32(49u, obda_clock_elapsed_low(50000u)); /* 50 - 1 */
    TEST_ASSERT_EQUAL_UINT32(3528u, obda_clock_elapsed_low(3600000u)); /* 1 h - 2 % */
    TEST_ASSERT_TRUE(obda_clock_elapsed_low(UINT64_MAX) > 4000000000u);
}

static void test_lower_bound(void)
{
    TEST_ASSERT_EQUAL_UINT32(0u, obda_clock_lower_bound(0u, MS0, MS0 + 100000u)); /* no signed time yet */
    TEST_ASSERT_EQUAL_UINT32(T0, obda_clock_lower_bound(T0, MS0, MS0));
    TEST_ASSERT_EQUAL_UINT32(T0 + 3528u, obda_clock_lower_bound(T0, MS0, MS0 + 3600000u));
    TEST_ASSERT_EQUAL_UINT32(T0, obda_clock_lower_bound(T0, MS0, MS0 - 1u)); /* clock went back: no time */
    TEST_ASSERT_EQUAL_UINT32(UINT32_MAX, obda_clock_lower_bound(UINT32_MAX - 5u, 0u, 3600000u)); /* saturates */
}

static void test_set_and_read(void)
{
    obda_clock_t c;
    obda_clock_init(&c);
    uint32_t now = 9u;
    TEST_ASSERT_FALSE(obda_clock_now(&c, MS0, &now));
    TEST_ASSERT_EQUAL_UINT32(0u, now);
    TEST_ASSERT_EQUAL_INT(OBDA_CLOCK_SET, obda_clock_set(&c, T0, true, MS0, 0u));
    TEST_ASSERT_TRUE(obda_clock_now(&c, MS0 + 10500u, &now));
    TEST_ASSERT_EQUAL_UINT32(T0 + 10u, now);
    TEST_ASSERT_EQUAL_INT(OBDA_CLOCK_FORGOTTEN, obda_clock_set(&c, T0, false, MS0, 0u));
    TEST_ASSERT_FALSE(obda_clock_now(&c, MS0, &now));
    TEST_ASSERT_EQUAL_INT(OBDA_CLOCK_INVALID, obda_clock_set(NULL, T0, true, MS0, 0u));
    TEST_ASSERT_FALSE(obda_clock_now(NULL, MS0, &now));
    TEST_ASSERT_EQUAL_STRING("BEHIND_FLOOR", obda_clock_update_name(OBDA_CLOCK_BEHIND_FLOOR));
}

static void test_too_early_is_ignored(void)
{
    obda_clock_t c;
    obda_clock_init(&c);
    TEST_ASSERT_EQUAL_INT(OBDA_CLOCK_TOO_EARLY, obda_clock_set(&c, OBDA_CLOCK_MIN_UNIX - 1u, true, MS0, 0u));
    uint32_t now;
    TEST_ASSERT_FALSE(obda_clock_now(&c, MS0, &now));
    /* e.g. a GPS week rollover (1024 weeks back) while trusted: the old time stays */
    TEST_ASSERT_EQUAL_INT(OBDA_CLOCK_SET, obda_clock_set(&c, T0, true, MS0, 0u));
    TEST_ASSERT_EQUAL_INT(OBDA_CLOCK_TOO_EARLY, obda_clock_set(&c, T0 - 1024u * 7u * 86400u, true, MS0, 0u));
    TEST_ASSERT_TRUE(obda_clock_now(&c, MS0, &now));
    TEST_ASSERT_EQUAL_UINT32(T0, now);
}

static void test_time_behind_the_signed_floor_is_ignored(void)
{
    obda_clock_t c;
    obda_clock_init(&c);
    uint32_t floor_lb = T0 + 1000u;
    TEST_ASSERT_EQUAL_INT(OBDA_CLOCK_BEHIND_FLOOR,
                          obda_clock_set(&c, floor_lb - OBDA_CLOCK_SLACK_S - 1u, true, MS0, floor_lb));
    uint32_t now;
    TEST_ASSERT_FALSE(obda_clock_now(&c, MS0, &now));
    /* within the slack: fine (GNSS second boundaries, server clock a little ahead) */
    TEST_ASSERT_EQUAL_INT(OBDA_CLOCK_SET, obda_clock_set(&c, floor_lb - OBDA_CLOCK_SLACK_S, true, MS0, floor_lb));
    /* ahead of the floor: fine */
    TEST_ASSERT_EQUAL_INT(OBDA_CLOCK_SET, obda_clock_set(&c, floor_lb + 5u, true, MS0, floor_lb));
}

static void test_trusted_time_never_steps_back_beyond_the_allowance(void)
{
    obda_clock_t c;
    obda_clock_init(&c);
    uint32_t now;
    TEST_ASSERT_EQUAL_INT(OBDA_CLOCK_SET, obda_clock_set(&c, T0, true, MS0, 0u));
    /* 1 s later: a step back of up to the slack is jitter */
    TEST_ASSERT_EQUAL_INT(OBDA_CLOCK_SET, obda_clock_set(&c, T0 + 1u - OBDA_CLOCK_SLACK_S, true, MS0 + 1000u, 0u));
    TEST_ASSERT_EQUAL_INT(OBDA_CLOCK_SET, obda_clock_set(&c, T0 + 1u, true, MS0 + 1000u, 0u));
    /* a spoofed or broken receiver that jumps back an hour is ignored; the clock goes on */
    TEST_ASSERT_EQUAL_INT(OBDA_CLOCK_BACKWARDS, obda_clock_set(&c, T0 - 3600u, true, MS0 + 2000u, 0u));
    TEST_ASSERT_TRUE(obda_clock_now(&c, MS0 + 2000u, &now));
    TEST_ASSERT_EQUAL_UINT32(T0 + 2u, now);
    /* after a day without a fix the RTC may have run 2 % fast: a correction back by that is taken */
    uint64_t day = 86400000ull;
    TEST_ASSERT_TRUE(obda_clock_now(&c, MS0 + 1000u + day, &now));
    TEST_ASSERT_EQUAL_UINT32(T0 + 1u + 86400u, now);
    TEST_ASSERT_EQUAL_INT(OBDA_CLOCK_SET, obda_clock_set(&c, T0 + 1u + 86400u - 1700u, true, MS0 + 1000u + day, 0u));
    TEST_ASSERT_TRUE(obda_clock_now(&c, MS0 + 1000u + day, &now));
    TEST_ASSERT_EQUAL_UINT32(T0 + 1u + 86400u - 1700u, now);
    /* forgetting and setting again starts over (a reboot does the same) */
    TEST_ASSERT_EQUAL_INT(OBDA_CLOCK_FORGOTTEN, obda_clock_set(&c, 0u, false, MS0 + 1000u + day, 0u));
    TEST_ASSERT_EQUAL_INT(OBDA_CLOCK_SET, obda_clock_set(&c, T0, true, MS0 + 1000u + day, 0u));
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_elapsed_allows_for_drift);
    RUN_TEST(test_lower_bound);
    RUN_TEST(test_set_and_read);
    RUN_TEST(test_too_early_is_ignored);
    RUN_TEST(test_time_behind_the_signed_floor_is_ignored);
    RUN_TEST(test_trusted_time_never_steps_back_beyond_the_allowance);
    return UNITY_END();
}
