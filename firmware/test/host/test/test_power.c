#include <string.h>

#include "obda_power.h"
#include "unity.h"

void setUp(void) {}
void tearDown(void) {}

static obda_power_sm_t sm;

/* One sample with a valid voltage. */
static obda_power_transition_t feed(uint64_t now_ms, uint32_t mv, obda_tristate_t can, obda_tristate_t motion)
{
    obda_power_input_t in = {
        .now_ms = now_ms, .battery_valid = true, .battery_mv = mv, .can_active = can, .motion = motion};
    obda_power_transition_t t;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_power_update(&sm, &in, &t));
    return t;
}

static obda_power_transition_t feed_v(uint64_t now_ms, uint32_t mv)
{
    return feed(now_ms, mv, OBDA_NO, OBDA_NO);
}

/* Samples every step_ms from start_ms up to and including end_ms; returns the end time. */
static uint64_t hold_v(uint64_t start_ms, uint64_t end_ms, uint64_t step_ms, uint32_t mv)
{
    uint64_t t;
    for (t = start_ms; t <= end_ms; t += step_ms) {
        (void)feed_v(t, mv);
    }
    return end_ms;
}

static void init_default(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_power_init(&sm, NULL, 0u));
}

/* Engine on for 5 s of charging voltage -> DRIVING at t = 5000. */
static void drive_from(uint64_t start_ms)
{
    (void)hold_v(start_ms, start_ms + 5000u, 1000u, 14100u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_DRIVING, obda_power_state(&sm));
}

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

static void test_state_and_reason_names(void)
{
    TEST_ASSERT_EQUAL_STRING("DRIVING", obda_power_state_name(OBDA_POWER_DRIVING));
    TEST_ASSERT_EQUAL_STRING("STANDBY", obda_power_state_name(OBDA_POWER_STANDBY));
    TEST_ASSERT_EQUAL_STRING("SLEEP", obda_power_state_name(OBDA_POWER_SLEEP));
    TEST_ASSERT_EQUAL_STRING("LOW_BATT", obda_power_state_name(OBDA_POWER_LOW_BATT));
    TEST_ASSERT_EQUAL_STRING("CUTOFF", obda_power_state_name(OBDA_POWER_CUTOFF));
    TEST_ASSERT_EQUAL_STRING("INVALID", obda_power_state_name((obda_power_state_t)42));

    TEST_ASSERT_EQUAL_STRING("NONE", obda_power_reason_name(OBDA_POWER_REASON_NONE));
    TEST_ASSERT_EQUAL_STRING("IGNITION_ON", obda_power_reason_name(OBDA_POWER_REASON_IGNITION_ON));
    TEST_ASSERT_EQUAL_STRING("IGNITION_OFF", obda_power_reason_name(OBDA_POWER_REASON_IGNITION_OFF));
    TEST_ASSERT_EQUAL_STRING("PARK_TIMEOUT", obda_power_reason_name(OBDA_POWER_REASON_PARK_TIMEOUT));
    TEST_ASSERT_EQUAL_STRING("BATTERY_LOW", obda_power_reason_name(OBDA_POWER_REASON_BATTERY_LOW));
    TEST_ASSERT_EQUAL_STRING("BATTERY_CUTOFF", obda_power_reason_name(OBDA_POWER_REASON_BATTERY_CUTOFF));
    TEST_ASSERT_EQUAL_STRING("BATTERY_RECOVERED", obda_power_reason_name(OBDA_POWER_REASON_BATTERY_RECOVERED));
    TEST_ASSERT_EQUAL_STRING("INVALID", obda_power_reason_name((obda_power_reason_t)42));
}

static void test_standby_lasts_ten_minutes(void)
{
    TEST_ASSERT_EQUAL_UINT32(600000u, OBDA_POWER_STANDBY_MS);
}

static void test_default_config(void)
{
    obda_power_config_t cfg;
    obda_power_config_default(&cfg);
    TEST_ASSERT_EQUAL_UINT32(5000u, cfg.ignition_on_ms);
    TEST_ASSERT_EQUAL_UINT32(30000u, cfg.ignition_off_ms);
    TEST_ASSERT_EQUAL_UINT32(300u, cfg.charge_hold_hysteresis_mv);
    TEST_ASSERT_TRUE(cfg.can_counts_as_ignition);
    TEST_ASSERT_EQUAL_UINT32(60000u, cfg.battery_debounce_ms);
    TEST_ASSERT_EQUAL_UINT32(100u, cfg.battery_recover_hysteresis_mv);
    TEST_ASSERT_EQUAL_UINT32(OBDA_POWER_STANDBY_MS, cfg.standby_ms);
    TEST_ASSERT_EQUAL_UINT32(1800000u, cfg.sleep_timer_ms);
    TEST_ASSERT_EQUAL_UINT32(7200000u, cfg.low_batt_timer_ms);
    obda_power_config_default(NULL); /* must not crash */
}

static void test_init_rejects_bad_arguments(void)
{
    obda_power_config_t cfg;

    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_power_init(NULL, NULL, 0u));

    obda_power_config_default(&cfg);
    cfg.ignition_on_ms = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_power_init(&sm, &cfg, 0u));

    obda_power_config_default(&cfg);
    cfg.battery_debounce_ms = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_power_init(&sm, &cfg, 0u));

    obda_power_config_default(&cfg);
    cfg.low_batt_timer_ms = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_power_init(&sm, &cfg, 0u));

    obda_power_config_default(&cfg);
    cfg.charge_hold_hysteresis_mv = 1000u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_power_init(&sm, &cfg, 0u));

    obda_power_config_default(&cfg);
    cfg.battery_recover_hysteresis_mv = 1000u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_power_init(&sm, &cfg, 0u));

    obda_power_config_default(&cfg);
    cfg.battery_recover_hysteresis_mv = 999u;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_power_init(&sm, &cfg, 0u));
}

static void test_cold_boot_is_parked_and_blocks_obd(void)
{
    obda_power_policy_t p;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_power_init(&sm, NULL, 1234u));
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_STANDBY, obda_power_state(&sm));
    p = obda_power_policy(&sm);
    TEST_ASSERT_FALSE(p.obd_requests);
    TEST_ASSERT_TRUE(p.mqtt_connected);
}

static void test_update_rejects_null_and_time_going_back(void)
{
    obda_power_input_t in = {.now_ms = 100u, .battery_valid = true, .battery_mv = 14100u};
    init_default();
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_power_update(NULL, &in, NULL));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_power_update(&sm, NULL, NULL));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_power_update(&sm, &in, NULL)); /* out may be NULL */
    in.now_ms = 99u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_power_update(&sm, &in, NULL));
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_STANDBY, obda_power_state(&sm));
}

static void test_charging_voltage_turns_ignition_on_after_debounce(void)
{
    obda_power_transition_t t;
    init_default();
    (void)hold_v(1000u, 5999u, 1000u, 14100u); /* evidence since 1000, last sample 5000 */
    t = feed_v(5999u, 14100u);
    TEST_ASSERT_FALSE(t.changed);
    t = feed_v(6000u, 14100u);
    TEST_ASSERT_TRUE(t.changed);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_STANDBY, t.from);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_DRIVING, t.to);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_REASON_IGNITION_ON, t.reason);
    TEST_ASSERT_TRUE(obda_power_policy(&sm).obd_requests);
}

static void test_threshold_itself_is_not_charging(void)
{
    init_default();
    (void)hold_v(0u, 20000u, 1000u, OBDA_POWER_CHARGING_MV);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_STANDBY, obda_power_state(&sm));
}

static void test_gap_in_evidence_restarts_ignition_debounce(void)
{
    init_default();
    (void)hold_v(0u, 4000u, 1000u, 14100u);
    (void)feed_v(4500u, 12600u); /* evidence gone */
    (void)hold_v(5000u, 9000u, 1000u, 14100u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_STANDBY, obda_power_state(&sm));
    (void)feed_v(10000u, 14100u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_DRIVING, obda_power_state(&sm));
}

static void test_can_traffic_turns_ignition_on(void)
{
    init_default();
    (void)feed(0u, 12500u, OBDA_YES, OBDA_NO);
    (void)feed(5000u, 12500u, OBDA_YES, OBDA_NO);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_DRIVING, obda_power_state(&sm));
}

static void test_can_traffic_ignored_when_configured_off(void)
{
    obda_power_config_t cfg;
    obda_power_config_default(&cfg);
    cfg.can_counts_as_ignition = false;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_power_init(&sm, &cfg, 0u));
    (void)feed(0u, 12500u, OBDA_YES, OBDA_NO);
    (void)feed(60000u, 12500u, OBDA_YES, OBDA_NO);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_STANDBY, obda_power_state(&sm));
    TEST_ASSERT_EQUAL_UINT32(0u, obda_power_policy(&sm).wake_sources & OBDA_POWER_WAKE_CAN);
}

static void test_unknown_or_invalid_inputs_are_never_ignition(void)
{
    obda_power_input_t in = {.battery_valid = false, .battery_mv = 14100u, .can_active = OBDA_UNKNOWN,
                             .motion = OBDA_UNKNOWN};
    uint64_t t;
    init_default();
    for (t = 0u; t <= 20000u; t += 1000u) {
        in.now_ms = t;
        TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_power_update(&sm, &in, NULL));
    }
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_STANDBY, obda_power_state(&sm));

    /* Above the supply range is a broken reading, not a charging alternator. */
    (void)hold_v(21000u, 40000u, 1000u, 36001u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_STANDBY, obda_power_state(&sm));
}

static void test_motion_alone_never_turns_ignition_on(void)
{
    init_default();
    (void)feed(0u, 12600u, OBDA_NO, OBDA_YES);
    (void)feed(30000u, 12600u, OBDA_NO, OBDA_YES);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_STANDBY, obda_power_state(&sm));
}

static void test_ignition_off_after_thirty_seconds_without_evidence(void)
{
    obda_power_transition_t t;
    init_default();
    drive_from(0u);
    (void)feed_v(10000u, 12600u); /* engine off at 10 s */
    t = feed_v(39999u, 12600u);
    TEST_ASSERT_FALSE(t.changed);
    t = feed_v(40000u, 12600u);
    TEST_ASSERT_TRUE(t.changed);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_STANDBY, t.to);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_REASON_IGNITION_OFF, t.reason);
    TEST_ASSERT_FALSE(obda_power_policy(&sm).obd_requests);
}

static void test_smart_alternator_voltage_keeps_driving(void)
{
    init_default();
    drive_from(0u);
    /* 12.9 V is within the 300 mV hold hysteresis below 13.2 V. */
    (void)hold_v(6000u, 120000u, 1000u, 12900u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_DRIVING, obda_power_state(&sm));
    (void)hold_v(121000u, 151000u, 1000u, 12899u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_STANDBY, obda_power_state(&sm));
}

static void test_can_or_motion_keep_driving(void)
{
    uint64_t t;
    init_default();
    drive_from(0u);
    for (t = 6000u; t <= 120000u; t += 1000u) {
        (void)feed(t, 12400u, (t < 60000u) ? OBDA_YES : OBDA_NO, (t >= 60000u) ? OBDA_YES : OBDA_NO);
    }
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_DRIVING, obda_power_state(&sm));
}

static void test_driving_ignores_low_battery(void)
{
    init_default();
    drive_from(0u);
    /* CAN traffic holds the ignition while the voltage sags (heavy load at idle). */
    (void)feed(6000u, 11500u, OBDA_YES, OBDA_NO);
    (void)feed(200000u, 11500u, OBDA_YES, OBDA_NO);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_DRIVING, obda_power_state(&sm));
}

static void test_standby_sleeps_after_ten_minutes(void)
{
    obda_power_transition_t t;
    obda_power_policy_t p;
    init_default();
    drive_from(0u);
    (void)hold_v(6000u, 36000u, 1000u, 12600u); /* parked at 36 s */
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_STANDBY, obda_power_state(&sm));
    t = feed_v(36000u + OBDA_POWER_STANDBY_MS - 1u, 12600u);
    TEST_ASSERT_FALSE(t.changed);
    t = feed_v(36000u + OBDA_POWER_STANDBY_MS, 12600u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_SLEEP, t.to);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_REASON_PARK_TIMEOUT, t.reason);

    p = obda_power_policy(&sm);
    TEST_ASSERT_TRUE(p.deep_sleep);
    TEST_ASSERT_TRUE(p.modem_on);
    TEST_ASSERT_FALSE(p.mqtt_connected);
    TEST_ASSERT_FALSE(p.obd_requests);
    TEST_ASSERT_EQUAL_UINT32(OBDA_POWER_WAKE_RI | OBDA_POWER_WAKE_IMU | OBDA_POWER_WAKE_CAN |
                                 OBDA_POWER_WAKE_TIMER | OBDA_POWER_WAKE_IGNITION,
                             p.wake_sources);
    TEST_ASSERT_EQUAL_UINT32(1800000u, p.timer_wake_ms);
}

static void test_cranking_dip_does_not_trip_low_battery(void)
{
    init_default();
    (void)hold_v(0u, 3000u, 500u, 9500u); /* 3 s crank */
    (void)feed_v(3500u, 12600u);
    (void)hold_v(4000u, 70000u, 1000u, 12600u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_STANDBY, obda_power_state(&sm));
}

static void test_low_battery_then_cutoff_then_ignition(void)
{
    obda_power_transition_t t;
    obda_power_policy_t p;
    init_default();

    (void)feed_v(0u, 12100u);
    t = feed_v(60000u, 12100u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_LOW_BATT, t.to);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_REASON_BATTERY_LOW, t.reason);
    p = obda_power_policy(&sm);
    TEST_ASSERT_TRUE(p.modem_on);
    TEST_ASSERT_FALSE(p.periodic_telemetry);
    TEST_ASSERT_FALSE(p.mqtt_connected);
    TEST_ASSERT_EQUAL_UINT32(OBDA_POWER_WAKE_RI | OBDA_POWER_WAKE_TIMER | OBDA_POWER_WAKE_IGNITION, p.wake_sources);
    TEST_ASSERT_EQUAL_UINT32(7200000u, p.timer_wake_ms);

    (void)feed_v(70000u, 11700u);
    t = feed_v(130000u, 11700u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_CUTOFF, t.to);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_REASON_BATTERY_CUTOFF, t.reason);
    p = obda_power_policy(&sm);
    TEST_ASSERT_FALSE(p.modem_on);
    TEST_ASSERT_TRUE(p.deep_sleep);
    TEST_ASSERT_EQUAL_UINT32(OBDA_POWER_WAKE_IGNITION, p.wake_sources);
    TEST_ASSERT_EQUAL_UINT32(0u, p.timer_wake_ms);

    /* A recovered voltage alone does not leave CUTOFF (PLAN 5.2: ignition only). */
    (void)hold_v(140000u, 400000u, 10000u, 12700u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_CUTOFF, obda_power_state(&sm));

    (void)feed_v(410000u, 14200u);
    t = feed_v(415000u, 14200u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_DRIVING, t.to);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_REASON_IGNITION_ON, t.reason);
}

static void test_standby_can_drop_straight_to_cutoff(void)
{
    obda_power_transition_t t;
    init_default();
    (void)feed_v(0u, 11000u);
    t = feed_v(60000u, 11000u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_CUTOFF, t.to);
}

static void test_low_battery_recovery_needs_hysteresis(void)
{
    obda_power_transition_t t;
    init_default();
    (void)feed_v(0u, 12100u);
    (void)feed_v(60000u, 12100u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_LOW_BATT, obda_power_state(&sm));

    (void)hold_v(70000u, 200000u, 10000u, 12250u); /* above 12.2 V but inside the hysteresis */
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_LOW_BATT, obda_power_state(&sm));

    (void)feed_v(210000u, 12300u);
    t = feed_v(270000u, 12300u);
    TEST_ASSERT_TRUE(t.changed);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_REASON_BATTERY_RECOVERED, t.reason);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_STANDBY, t.to); /* parked 270 s < 10 min */
}

static void test_low_battery_recovery_after_long_park_goes_to_sleep(void)
{
    init_default();
    (void)feed_v(0u, 12100u);
    (void)feed_v(60000u, 12100u);
    (void)feed_v(OBDA_POWER_STANDBY_MS, 12400u);
    (void)feed_v(OBDA_POWER_STANDBY_MS + 60000u, 12400u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_SLEEP, obda_power_state(&sm));
}

static void test_sparse_timer_wakes_still_debounce(void)
{
    init_default();
    (void)feed_v(OBDA_POWER_STANDBY_MS, 12600u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_SLEEP, obda_power_state(&sm));
    /* One sample per 30 min timer wake: two low samples in a row are enough. */
    (void)feed_v(OBDA_POWER_STANDBY_MS + 1800000u, 12100u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_SLEEP, obda_power_state(&sm));
    (void)feed_v(OBDA_POWER_STANDBY_MS + 3600000u, 12100u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_LOW_BATT, obda_power_state(&sm));
}

static void test_invalid_reading_restarts_battery_debounce(void)
{
    obda_power_input_t bad = {.now_ms = 30000u, .battery_valid = false};
    init_default();
    (void)feed_v(0u, 12100u);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_power_update(&sm, &bad, NULL));
    (void)feed_v(60000u, 12100u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_STANDBY, obda_power_state(&sm));
    (void)feed_v(120000u, 12100u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_LOW_BATT, obda_power_state(&sm));
}

static void test_supply_loss_reported_once_and_rearmed(void)
{
    obda_power_transition_t t;
    init_default();
    t = feed_v(1000u, 2000u);
    TEST_ASSERT_TRUE(t.supply_lost);
    TEST_ASSERT_FALSE(t.changed);
    t = feed_v(2000u, 0u);
    TEST_ASSERT_FALSE(t.supply_lost);
    t = feed_v(3000u, 12600u);
    TEST_ASSERT_FALSE(t.supply_lost);
    t = feed_v(4000u, 5999u);
    TEST_ASSERT_TRUE(t.supply_lost);
}

static void test_context_survives_copy_like_rtc_memory(void)
{
    obda_power_sm_t saved;
    init_default();
    (void)hold_v(0u, 3000u, 1000u, 14100u);
    memcpy(&saved, &sm, sizeof saved); /* deep sleep keeps the struct in RTC memory */
    memset(&sm, 0xA5, sizeof sm);
    memcpy(&sm, &saved, sizeof sm);
    (void)feed_v(5000u, 14100u);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_DRIVING, obda_power_state(&sm));
}

static void test_policy_table(void)
{
    obda_power_policy_t p;

    p = obda_power_policy(NULL);
    TEST_ASSERT_FALSE(p.modem_on);
    TEST_ASSERT_FALSE(p.obd_requests);
    TEST_ASSERT_EQUAL_UINT32(OBDA_POWER_WAKE_IGNITION, p.wake_sources);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_CUTOFF, obda_power_state(NULL));

    init_default();
    p = obda_power_policy(&sm); /* STANDBY */
    TEST_ASSERT_TRUE(p.modem_on);
    TEST_ASSERT_TRUE(p.mqtt_connected);
    TEST_ASSERT_TRUE(p.periodic_telemetry);
    TEST_ASSERT_FALSE(p.obd_requests);
    TEST_ASSERT_FALSE(p.deep_sleep);
    TEST_ASSERT_EQUAL_UINT32(0u, p.wake_sources);

    drive_from(0u);
    p = obda_power_policy(&sm);
    TEST_ASSERT_TRUE(p.modem_on);
    TEST_ASSERT_TRUE(p.mqtt_connected);
    TEST_ASSERT_TRUE(p.periodic_telemetry);
    TEST_ASSERT_TRUE(p.obd_requests);
    TEST_ASSERT_FALSE(p.deep_sleep);
    TEST_ASSERT_EQUAL_UINT32(0u, p.wake_sources);
    TEST_ASSERT_EQUAL_UINT32(0u, p.timer_wake_ms);
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_voltage_bands_follow_plan_thresholds);
    RUN_TEST(test_state_and_reason_names);
    RUN_TEST(test_standby_lasts_ten_minutes);
    RUN_TEST(test_default_config);
    RUN_TEST(test_init_rejects_bad_arguments);
    RUN_TEST(test_cold_boot_is_parked_and_blocks_obd);
    RUN_TEST(test_update_rejects_null_and_time_going_back);
    RUN_TEST(test_charging_voltage_turns_ignition_on_after_debounce);
    RUN_TEST(test_threshold_itself_is_not_charging);
    RUN_TEST(test_gap_in_evidence_restarts_ignition_debounce);
    RUN_TEST(test_can_traffic_turns_ignition_on);
    RUN_TEST(test_can_traffic_ignored_when_configured_off);
    RUN_TEST(test_unknown_or_invalid_inputs_are_never_ignition);
    RUN_TEST(test_motion_alone_never_turns_ignition_on);
    RUN_TEST(test_ignition_off_after_thirty_seconds_without_evidence);
    RUN_TEST(test_smart_alternator_voltage_keeps_driving);
    RUN_TEST(test_can_or_motion_keep_driving);
    RUN_TEST(test_driving_ignores_low_battery);
    RUN_TEST(test_standby_sleeps_after_ten_minutes);
    RUN_TEST(test_cranking_dip_does_not_trip_low_battery);
    RUN_TEST(test_low_battery_then_cutoff_then_ignition);
    RUN_TEST(test_standby_can_drop_straight_to_cutoff);
    RUN_TEST(test_low_battery_recovery_needs_hysteresis);
    RUN_TEST(test_low_battery_recovery_after_long_park_goes_to_sleep);
    RUN_TEST(test_sparse_timer_wakes_still_debounce);
    RUN_TEST(test_invalid_reading_restarts_battery_debounce);
    RUN_TEST(test_supply_loss_reported_once_and_rearmed);
    RUN_TEST(test_context_survives_copy_like_rtc_memory);
    RUN_TEST(test_policy_table);
    return UNITY_END();
}
