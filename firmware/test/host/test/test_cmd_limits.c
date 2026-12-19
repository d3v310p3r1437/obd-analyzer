/* Host tests for the per-kid rate limit and bad-MAC lockout (SECURITY.md section 3). */
#include "obda_cmd_limits.h"
#include "unity.h"

#define T0 1000000000ull

void setUp(void) {}
void tearDown(void) {}

static void test_six_commands_per_minute(void)
{
    obda_rate_window_t w;
    obda_rate_window_init(&w);
    for (unsigned i = 0; i < OBDA_RATE_KID_MAX; i++) {
        TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_rate_window_try(&w, T0 + i * 1000u));
    }
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_RATE_LIMITED, obda_rate_window_try(&w, T0 + 10000u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_RATE_LIMITED, obda_rate_window_try(&w, T0 + OBDA_RATE_KID_WINDOW_MS - 1u));
    /* The first event leaves the window exactly 60 s later; one slot frees up. */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_rate_window_try(&w, T0 + OBDA_RATE_KID_WINDOW_MS));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_RATE_LIMITED, obda_rate_window_try(&w, T0 + OBDA_RATE_KID_WINDOW_MS));
    /* The second (T0 + 1 s) leaves at T0 + 61 s. */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_RATE_LIMITED, obda_rate_window_try(&w, T0 + OBDA_RATE_KID_WINDOW_MS + 999u));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_rate_window_try(&w, T0 + OBDA_RATE_KID_WINDOW_MS + 1000u));
}

static void test_refused_attempts_are_not_counted(void)
{
    obda_rate_window_t w;
    obda_rate_window_init(&w);
    for (unsigned i = 0; i < OBDA_RATE_KID_MAX; i++) {
        TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_rate_window_try(&w, T0));
    }
    for (unsigned i = 0; i < 100u; i++) {
        TEST_ASSERT_EQUAL_INT(OBDA_ERR_RATE_LIMITED, obda_rate_window_try(&w, T0 + 30000u));
    }
    for (unsigned i = 0; i < OBDA_RATE_KID_MAX; i++) {
        TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_rate_window_try(&w, T0 + OBDA_RATE_KID_WINDOW_MS));
    }
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_RATE_LIMITED, obda_rate_window_try(&w, T0 + OBDA_RATE_KID_WINDOW_MS));
}

static void test_rate_window_fails_closed(void)
{
    obda_rate_window_t w;
    obda_rate_window_init(&w);
    for (unsigned i = 0; i < OBDA_RATE_KID_MAX; i++) {
        TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_rate_window_try(&w, T0));
    }
    /* A clock that went backwards: the stored events count as inside the window. */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_RATE_LIMITED, obda_rate_window_try(&w, T0 - 1000000u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_rate_window_try(NULL, T0));
    w.next = OBDA_RATE_KID_MAX; /* corrupted state */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_rate_window_try(&w, T0 + 10u * OBDA_RATE_KID_WINDOW_MS));
    obda_rate_window_init(&w);
    w.count = OBDA_RATE_KID_MAX + 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_rate_window_try(&w, T0));
}

static void test_five_bad_macs_lock_for_fifteen_minutes(void)
{
    obda_auth_lockout_t l;
    obda_auth_lockout_init(&l);
    for (unsigned i = 0; i < OBDA_AUTH_MAX_FAILS - 1u; i++) {
        TEST_ASSERT_FALSE(obda_auth_lockout_active(&l, T0));
        obda_auth_lockout_fail(&l, T0);
    }
    TEST_ASSERT_FALSE(obda_auth_lockout_active(&l, T0));
    obda_auth_lockout_fail(&l, T0 + 5u);
    TEST_ASSERT_TRUE(obda_auth_lockout_active(&l, T0 + 5u));
    TEST_ASSERT_TRUE(obda_auth_lockout_active(&l, T0 + 5u + OBDA_AUTH_LOCKOUT_MS - 1u));
    /* Failures while locked neither extend nor count. */
    obda_auth_lockout_fail(&l, T0 + 100u);
    obda_auth_lockout_success(&l);
    TEST_ASSERT_TRUE(obda_auth_lockout_active(&l, T0 + 5u + OBDA_AUTH_LOCKOUT_MS - 1u));
    TEST_ASSERT_FALSE(obda_auth_lockout_active(&l, T0 + 5u + OBDA_AUTH_LOCKOUT_MS));
    /* After the lock the count starts again from zero. */
    uint64_t t = T0 + 5u + OBDA_AUTH_LOCKOUT_MS;
    for (unsigned i = 0; i < OBDA_AUTH_MAX_FAILS - 1u; i++) {
        obda_auth_lockout_fail(&l, t);
    }
    TEST_ASSERT_FALSE(obda_auth_lockout_active(&l, t));
    obda_auth_lockout_fail(&l, t);
    TEST_ASSERT_TRUE(obda_auth_lockout_active(&l, t));
}

static void test_a_good_mac_resets_the_run(void)
{
    obda_auth_lockout_t l;
    obda_auth_lockout_init(&l);
    for (unsigned round = 0; round < 3u; round++) {
        for (unsigned i = 0; i < OBDA_AUTH_MAX_FAILS - 1u; i++) {
            obda_auth_lockout_fail(&l, T0);
        }
        obda_auth_lockout_success(&l);
    }
    TEST_ASSERT_FALSE(obda_auth_lockout_active(&l, T0));
    TEST_ASSERT_TRUE(obda_auth_lockout_active(NULL, T0)); /* fail closed */
    obda_auth_lockout_fail(NULL, T0);
    obda_auth_lockout_success(NULL);
    obda_auth_lockout_init(NULL);
    obda_rate_window_init(NULL);
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_six_commands_per_minute);
    RUN_TEST(test_refused_attempts_are_not_counted);
    RUN_TEST(test_rate_window_fails_closed);
    RUN_TEST(test_five_bad_macs_lock_for_fifteen_minutes);
    RUN_TEST(test_a_good_mac_resets_the_run);
    return UNITY_END();
}
