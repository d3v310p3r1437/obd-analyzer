/* Host tests for the per-kid rate limit and the per-sender bad-MAC lockout (SECURITY.md section 3). */
#include <string.h>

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

static void tag_of(uint8_t tag[OBDA_AUTH_SENDER_TAG_LEN], uint8_t a, uint8_t b)
{
    memset(tag, 0, OBDA_AUTH_SENDER_TAG_LEN);
    tag[0] = a;
    tag[1] = b;
}

static void test_sender_lock_is_per_sender(void)
{
    obda_auth_senders_t t;
    obda_auth_senders_init(&t);
    uint8_t a[OBDA_AUTH_SENDER_TAG_LEN];
    uint8_t b[OBDA_AUTH_SENDER_TAG_LEN];
    tag_of(a, 1u, 0u);
    tag_of(b, 2u, 0u);
    for (unsigned i = 0; i < OBDA_AUTH_MAX_FAILS; i++) {
        TEST_ASSERT_EQUAL_INT(OBDA_AUTH_ALLOW, obda_auth_sender_gate(&t, a, T0 + i));
        obda_auth_sender_fail(&t, a, T0 + i);
    }
    TEST_ASSERT_EQUAL_INT(OBDA_AUTH_SENDER_LOCKED, obda_auth_sender_gate(&t, a, T0 + 10u));
    TEST_ASSERT_EQUAL_INT(OBDA_AUTH_ALLOW, obda_auth_sender_gate(&t, b, T0 + 10u));
    TEST_ASSERT_EQUAL_INT(OBDA_AUTH_SENDER_LOCKED, obda_auth_sender_gate(&t, a, T0 + 4u + OBDA_AUTH_LOCKOUT_MS - 1u));
    TEST_ASSERT_EQUAL_INT(OBDA_AUTH_ALLOW, obda_auth_sender_gate(&t, a, T0 + 4u + OBDA_AUTH_LOCKOUT_MS));
    TEST_ASSERT_TRUE(obda_auth_senders_valid(&t, T0 + 4u + OBDA_AUTH_LOCKOUT_MS));
    TEST_ASSERT_EQUAL_INT(OBDA_AUTH_GLOBAL_CAP, obda_auth_sender_gate(NULL, a, T0));
}

static void test_sender_table_is_bounded_and_keeps_locks(void)
{
    obda_auth_senders_t t;
    obda_auth_senders_init(&t);
    uint8_t locked[OBDA_AUTH_SENDER_TAG_LEN];
    uint8_t proven[OBDA_AUTH_SENDER_TAG_LEN];
    uint8_t tag[OBDA_AUTH_SENDER_TAG_LEN];
    tag_of(locked, 9u, 9u);
    tag_of(proven, 7u, 7u);
    obda_auth_sender_success(&t, proven, T0);
    for (unsigned i = 0; i < OBDA_AUTH_MAX_FAILS; i++) {
        obda_auth_sender_fail(&t, locked, T0 + 1u);
    }
    /* A flood of new numbers fills the table and the global window. */
    for (unsigned i = 0; i < 3u * OBDA_AUTH_SENDERS; i++) {
        tag_of(tag, 0xAAu, (uint8_t)i);
        obda_auth_sender_fail(&t, tag, T0 + 2u + i);
    }
    TEST_ASSERT_EQUAL_INT(OBDA_AUTH_SENDER_LOCKED, obda_auth_sender_gate(&t, locked, T0 + 100u));
    tag_of(tag, 0xBBu, 0u);
    TEST_ASSERT_EQUAL_INT(OBDA_AUTH_GLOBAL_CAP, obda_auth_sender_gate(&t, tag, T0 + 100u));
    /* Unproven numbers are evicted before the proven one, so it is still verified under the cap. */
    TEST_ASSERT_EQUAL_INT(OBDA_AUTH_ALLOW, obda_auth_sender_gate(&t, proven, T0 + 100u));
    TEST_ASSERT_TRUE(obda_auth_senders_valid(&t, T0 + 100u));
    /* The global window ends 15 min after it started. */
    TEST_ASSERT_EQUAL_INT(OBDA_AUTH_ALLOW, obda_auth_sender_gate(&t, tag, T0 + 1u + OBDA_AUTH_LOCKOUT_MS));
}

static void test_global_cap_spares_proven_senders(void)
{
    obda_auth_senders_t t;
    obda_auth_senders_init(&t);
    uint8_t proven[OBDA_AUTH_SENDER_TAG_LEN];
    uint8_t tag[OBDA_AUTH_SENDER_TAG_LEN];
    tag_of(proven, 7u, 7u);
    obda_auth_sender_success(&t, proven, T0);
    for (unsigned i = 0; i < OBDA_AUTH_GLOBAL_MAX_FAILS; i++) {
        tag_of(tag, 0xAAu, (uint8_t)(i % 4u)); /* 4 numbers, 5 fails each: also each locked */
        obda_auth_sender_fail(&t, tag, T0 + 1u);
    }
    tag_of(tag, 0xBBu, 0u);
    TEST_ASSERT_EQUAL_INT(OBDA_AUTH_GLOBAL_CAP, obda_auth_sender_gate(&t, tag, T0 + 2u));
    TEST_ASSERT_EQUAL_INT(OBDA_AUTH_ALLOW, obda_auth_sender_gate(&t, proven, T0 + 2u));
}

static void test_senders_valid_rejects_bad_rtc_contents(void)
{
    obda_auth_senders_t t;
    obda_auth_senders_init(&t);
    TEST_ASSERT_TRUE(obda_auth_senders_valid(&t, T0));
    t.global_fails = 3u; /* fails without a window */
    TEST_ASSERT_FALSE(obda_auth_senders_valid(&t, T0));
    obda_auth_senders_init(&t);
    t.senders[0].used = true;
    t.senders[0].last_ms = T0 + 1u; /* from the future */
    TEST_ASSERT_FALSE(obda_auth_senders_valid(&t, T0));
    t.senders[0].last_ms = T0;
    t.senders[0].locked = true;
    t.senders[0].locked_until_ms = T0 + OBDA_AUTH_LOCKOUT_MS + 1u;
    TEST_ASSERT_FALSE(obda_auth_senders_valid(&t, T0));
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_six_commands_per_minute);
    RUN_TEST(test_refused_attempts_are_not_counted);
    RUN_TEST(test_rate_window_fails_closed);
    RUN_TEST(test_five_bad_macs_lock_for_fifteen_minutes);
    RUN_TEST(test_a_good_mac_resets_the_run);
    RUN_TEST(test_sender_lock_is_per_sender);
    RUN_TEST(test_sender_table_is_bounded_and_keeps_locks);
    RUN_TEST(test_global_cap_spares_proven_senders);
    RUN_TEST(test_senders_valid_rejects_bad_rtc_contents);
    return UNITY_END();
}
