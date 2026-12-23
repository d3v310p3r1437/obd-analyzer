/* Host tests for the device's own relay start stage (obda_relay_start.h, DIRECT_RELAY plans). */
#include <stdio.h>
#include <string.h>

#include "obda_cmd_plan.h"
#include "obda_interlock.h"
#include "obda_relay_start.h"
#include "obda_startmod.h"
#include "unity.h"

#define T0 1000000000ull

/* ---- fake board ---- */

typedef struct {
    bool out[OBDA_RELAY_COUNT];
    char log[256][16];
    int n;
    uint64_t t;              /* fake clock, advanced by sleep */
    uint64_t runs_at;        /* engine reads running from this time while START or after; 0 = never */
    bool runs_now;           /* engine running (latched once started) */
    obda_tristate_t engine0; /* engine reading before any start */
    uint32_t mv;
    bool mv_known;
    bool start_stuck;
    int fail_set_on; /* output index whose "on" fails, -1 none */
    int cranks;
} board_t;

static board_t B;
static const char *k_names[] = {"IGN1", "IGN2", "ACC", "START", "BYPASS"};

static void logf_(const char *s)
{
    if (B.n < 256) {
        snprintf(B.log[B.n++], sizeof B.log[0], "%s", s);
    }
}

static obda_err_t b_set(void *user, obda_relay_out_t out, bool on)
{
    (void)user;
    if (on && (int)out == B.fail_set_on) {
        return OBDA_ERR_INVALID_ARG;
    }
    char s[16];
    snprintf(s, sizeof s, "%s%s", k_names[out], on ? "+" : "-");
    logf_(s);
    if (out == OBDA_RELAY_START && on) {
        B.cranks++;
    }
    B.out[out] = on;
    return OBDA_OK;
}

static obda_err_t b_read(void *user, obda_relay_out_t out, bool *on)
{
    (void)user;
    *on = (out == OBDA_RELAY_START && B.start_stuck) ? true : B.out[out];
    return OBDA_OK;
}

static void b_sleep(void *user, uint32_t ms)
{
    (void)user;
    B.t += ms;
    if (B.runs_at != 0u && B.out[OBDA_RELAY_START] && B.t >= B.runs_at) {
        B.runs_now = true;
    }
}

static obda_tristate_t b_engine(void *user)
{
    (void)user;
    if (B.runs_now) {
        return OBDA_YES;
    }
    return B.engine0;
}

static bool b_batt(void *user, uint32_t *mv)
{
    (void)user;
    *mv = B.mv;
    return B.mv_known;
}

static obda_relay_t R;
static obda_cmd_plan_t P;

static void board(void)
{
    memset(&B, 0, sizeof B);
    B.engine0 = OBDA_NO;
    B.mv = 12600u;
    B.mv_known = true;
    B.fail_set_on = -1;
    const obda_relay_port_t port = {NULL, b_set, b_read, b_sleep, b_engine, b_batt};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_relay_init(&R, &port));
}

static void start_plan(void)
{
    obda_sm_spec_t s;
    obda_sm_spec_default(OBDA_SM_DIRECT_RELAY, &s);
    memset(&P, 0, sizeof P);
    P.kind = OBDA_PLAN_RELAY_SEQ;
    P.cmd = OBDA_CMD_ENGINE_START;
    P.relay = (obda_plan_relay_t){true, s.has_bypass, s.bypass_ms, s.prime_ms, s.crank_max_ms, s.crank_rest_ms,
                                  s.crank_attempts, 12000u};
}

void setUp(void)
{
    board();
    start_plan();
}

void tearDown(void) {}

static bool all_off(void)
{
    for (int i = 0; i < (int)OBDA_RELAY_COUNT; i++) {
        if (B.out[i]) {
            return false;
        }
    }
    return true;
}

static int find_from(const char *s, int from)
{
    for (int i = from < 0 ? 0 : from; i < B.n; i++) {
        if (strcmp(B.log[i], s) == 0) {
            return i;
        }
    }
    return -1;
}

static int find(const char *s)
{
    for (int i = 0; i < B.n; i++) {
        if (strcmp(B.log[i], s) == 0) {
            return i;
        }
    }
    return -1;
}

/* ---- sequence ---- */

static void test_start_sequence_bypass_ignition_crank_acc(void)
{
    B.runs_at = 2000u + 2000u + 600u; /* catches 600 ms into the first crank */
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_RUNNING, obda_relay_run(&R, &P));
    TEST_ASSERT_TRUE(R.latched);
    /* order: bypass before ignition, ignition before the starter, ACC only after it runs */
    int byp = find("BYPASS+"), ign = find("IGN1+"), st = find("START+"), stoff = find_from("START-", st),
        acc = find("ACC+");
    TEST_ASSERT_TRUE(byp >= 0 && ign > byp && st > ign && stoff > st && acc > stoff);
    TEST_ASSERT_EQUAL_INT(1, B.cranks);
    TEST_ASSERT_FALSE(B.out[OBDA_RELAY_START]);
    TEST_ASSERT_TRUE(B.out[OBDA_RELAY_IGN1] && B.out[OBDA_RELAY_IGN2] && B.out[OBDA_RELAY_ACC] &&
                     B.out[OBDA_RELAY_BYPASS]);
    /* the starter was released as soon as it ran, long before crank_max_ms */
    TEST_ASSERT_TRUE(B.t <= 2000u + 2000u + 600u + OBDA_RELAY_POLL_MS);
}

static void test_crank_time_is_capped_and_attempts_limited(void)
{
    /* never runs */
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_NOT_STARTED, obda_relay_run(&R, &P));
    TEST_ASSERT_EQUAL_INT(2, B.cranks);
    TEST_ASSERT_TRUE(all_off());
    TEST_ASSERT_FALSE(R.latched);
    /* total time: bypass + prime + 2 cranks of 2 s + one rest of 10 s */
    TEST_ASSERT_EQUAL_UINT64(2000u + 2000u + 2u * 2000u + 10000u, B.t);
}

static void test_second_attempt_can_start(void)
{
    B.runs_at = 2000u + 2000u + 2000u + 10000u + 300u;
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_RUNNING, obda_relay_run(&R, &P));
    TEST_ASSERT_EQUAL_INT(2, B.cranks);
}

static void test_no_crank_when_engine_not_read_off(void)
{
    B.engine0 = OBDA_YES;
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_INVALID, obda_relay_run(&R, &P));
    TEST_ASSERT_EQUAL_INT(0, B.n);
    B.engine0 = OBDA_UNKNOWN;
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_INVALID, obda_relay_run(&R, &P));
    TEST_ASSERT_EQUAL_INT(0, B.n);
}

static void test_no_crank_below_battery_limit_or_unknown(void)
{
    B.mv = 11900u;
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_LOW_BATTERY, obda_relay_run(&R, &P));
    TEST_ASSERT_EQUAL_INT(0, B.cranks);
    TEST_ASSERT_TRUE(all_off());
    board();
    B.mv_known = false;
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_LOW_BATTERY, obda_relay_run(&R, &P));
    TEST_ASSERT_EQUAL_INT(0, B.cranks);
}

static void test_stuck_starter_is_a_fault_and_all_off(void)
{
    B.start_stuck = true;
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_FAULT, obda_relay_run(&R, &P));
    TEST_ASSERT_EQUAL_INT(1, B.cranks);
    TEST_ASSERT_TRUE(all_off());
}

static void test_io_error_turns_everything_off(void)
{
    B.fail_set_on = OBDA_RELAY_IGN2;
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_IO, obda_relay_run(&R, &P));
    TEST_ASSERT_EQUAL_INT(0, B.cranks);
    TEST_ASSERT_TRUE(all_off());
}

static void test_no_bypass_when_not_fitted(void)
{
    P.relay.bypass = false;
    B.runs_at = 2000u + 100u;
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_RUNNING, obda_relay_run(&R, &P));
    TEST_ASSERT_EQUAL_INT(-1, find("BYPASS+"));
}

static void test_bad_plans_move_nothing(void)
{
    obda_cmd_plan_t bad = P;
    bad.relay.crank_max_ms = OBDA_SM_CRANK_MAX_MS + 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_INVALID, obda_relay_run(&R, &bad));
    bad = P;
    bad.relay.attempts = OBDA_SM_CRANK_ATTEMPTS_MAX + 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_INVALID, obda_relay_run(&R, &bad));
    bad = P;
    bad.relay.rest_ms = 100u;
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_INVALID, obda_relay_run(&R, &bad));
    bad = P;
    bad.cmd = OBDA_CMD_ENGINE_STOP; /* start sequence for a stop command */
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_INVALID, obda_relay_run(&R, &bad));
    bad = P;
    bad.kind = OBDA_PLAN_MODULE_PULSES;
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_INVALID, obda_relay_run(&R, &bad));
    bad = P;
    bad.relay.battery_min_mv = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_INVALID, obda_relay_run(&R, &bad));
    TEST_ASSERT_EQUAL_INT(0, B.n);
}

static void test_a_second_start_while_latched_is_refused(void)
{
    B.runs_at = 4100u;
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_RUNNING, obda_relay_run(&R, &P));
    int n = B.n;
    B.runs_now = false;
    B.engine0 = OBDA_NO;
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_INVALID, obda_relay_run(&R, &P));
    TEST_ASSERT_EQUAL_INT(n, B.n);
}

/* ---- stop, takeover, stall ---- */

static void test_stop_turns_every_output_off(void)
{
    B.runs_at = 4100u;
    obda_relay_run(&R, &P);
    obda_cmd_plan_t stop;
    memset(&stop, 0, sizeof stop);
    stop.kind = OBDA_PLAN_RELAY_SEQ;
    stop.cmd = OBDA_CMD_ENGINE_STOP;
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_STOPPED, obda_relay_run(&R, &stop));
    TEST_ASSERT_TRUE(all_off());
    TEST_ASSERT_FALSE(R.latched);
    /* stop with nothing latched is harmless */
    TEST_ASSERT_EQUAL_INT(OBDA_RELAY_RUN_STOPPED, obda_relay_run(&R, &stop));
}

static void test_brake_takeover_only_at_standstill(void)
{
    B.runs_at = 4100u;
    obda_relay_run(&R, &P);
    TEST_ASSERT_FALSE(obda_relay_on_brake(&R, OBDA_YES, OBDA_UNKNOWN)); /* moving or unknown: never */
    TEST_ASSERT_FALSE(obda_relay_on_brake(&R, OBDA_UNKNOWN, OBDA_YES));
    TEST_ASSERT_TRUE(R.latched);
    TEST_ASSERT_TRUE(obda_relay_on_brake(&R, OBDA_YES, OBDA_YES));
    TEST_ASSERT_TRUE(all_off());
    TEST_ASSERT_FALSE(obda_relay_on_brake(&R, OBDA_YES, OBDA_YES)); /* nothing latched */
}

static void test_stall_releases_after_the_limit(void)
{
    B.runs_at = 4100u;
    obda_relay_run(&R, &P);
    TEST_ASSERT_FALSE(obda_relay_tick(&R, T0)); /* stamps */
    B.runs_now = false;                          /* stalled */
    B.engine0 = OBDA_UNKNOWN;
    TEST_ASSERT_FALSE(obda_relay_tick(&R, T0 + OBDA_RELAY_STALL_MS - 1u));
    TEST_ASSERT_TRUE(R.latched);
    TEST_ASSERT_TRUE(obda_relay_tick(&R, T0 + OBDA_RELAY_STALL_MS));
    TEST_ASSERT_TRUE(all_off());
}

static void test_stall_timer_restarts_while_running_and_clock_back_releases(void)
{
    B.runs_at = 4100u;
    obda_relay_run(&R, &P);
    TEST_ASSERT_FALSE(obda_relay_tick(&R, T0));
    TEST_ASSERT_FALSE(obda_relay_tick(&R, T0 + 60000u)); /* running: restamped */
    B.runs_now = false;
    TEST_ASSERT_FALSE(obda_relay_tick(&R, T0 + 60000u + 4000u));
    TEST_ASSERT_TRUE(obda_relay_tick(&R, T0 - 1u)); /* clock went back */
}

/* ---- spec, plan and interlock with DIRECT_RELAY ---- */

static void test_spec_rules_for_direct_relay(void)
{
    obda_sm_spec_t s;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_sm_spec_default(OBDA_SM_DIRECT_RELAY, &s));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_sm_spec_check(&s));
    TEST_ASSERT_FALSE(s.same_input_toggles);
    TEST_ASSERT_TRUE(s.supports_manual);
    obda_sm_spec_t b = s;
    b.has_brake_input = false;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sm_spec_check(&b));
    b = s;
    b.has_status_input = false;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sm_spec_check(&b));
    b = s;
    b.same_input_toggles = true;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sm_spec_check(&b));
    b = s;
    b.crank_max_ms = OBDA_SM_CRANK_MAX_MS + 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sm_spec_check(&b));
    b = s;
    b.crank_attempts = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sm_spec_check(&b));
    /* relay fields on a pulse module are refused */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_sm_spec_default(OBDA_SM_DIRECTED, &b));
    b.has_bypass = true;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sm_spec_check(&b));
    TEST_ASSERT_EQUAL_STRING("DIRECT_RELAY", obda_sm_kind_name(OBDA_SM_DIRECT_RELAY));
}

static obda_il_config_t cfg;
static obda_il_vehicle_t veh;
static uint64_t now = T0;

static void relay_car(obda_il_transmission_t t)
{
    obda_il_config_default(&cfg);
    cfg.remote_start_module_present = true;
    cfg.transmission = t;
    obda_sm_spec_default(OBDA_SM_DIRECT_RELAY, &cfg.start_module);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_config_check(&cfg));
    memset(&veh, 0, sizeof veh);
    veh.gnss_speed = (obda_il_speed_t){true, 0u, now};
    veh.ignition_on = (obda_il_flag_t){OBDA_NO, now};
    veh.engine_running = (obda_il_flag_t){OBDA_NO, now};
    veh.doors_closed = (obda_il_flag_t){OBDA_YES, now};
    veh.battery_valid = true;
    veh.battery_mv = 12600u;
    veh.battery_at_ms = now;
    veh.power_state = OBDA_POWER_STANDBY;
}

static const obda_cmd_def_t *cmd(const char *name)
{
    return obda_cmd_by_name(name, strlen(name));
}

#define EXPECT(reason, actual) TEST_ASSERT_EQUAL_STRING(obda_il_reason_name(reason), obda_il_reason_name(actual))

static void test_plan_builds_relay_sequence_with_the_same_rules(void)
{
    obda_cmd_plan_t plan;
    relay_car(OBDA_IL_TRANS_AUTOMATIC);
    EXPECT(OBDA_IL_ALLOW, obda_cmd_plan_build(cmd("ENGINE_START"), NULL, &veh, &cfg, now, &plan));
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_RELAY_SEQ, plan.kind);
    TEST_ASSERT_TRUE(plan.relay.start);
    TEST_ASSERT_EQUAL_UINT32(cfg.start_min_battery_mv, plan.relay.battery_min_mv);
    /* no crank when running or unknown */
    veh.engine_running.value = OBDA_YES;
    EXPECT(OBDA_IL_ENGINE_RUNNING, obda_cmd_plan_build(cmd("ENGINE_START"), NULL, &veh, &cfg, now, &plan));
    veh.engine_running.value = OBDA_UNKNOWN;
    EXPECT(OBDA_IL_ENGINE_STATE_UNKNOWN, obda_cmd_plan_build(cmd("ENGINE_START"), NULL, &veh, &cfg, now, &plan));
    /* stop is never refused for an engine read off: it only opens relays */
    veh.engine_running.value = OBDA_NO;
    EXPECT(OBDA_IL_ALLOW, obda_cmd_plan_build(cmd("ENGINE_STOP"), NULL, &veh, &cfg, now, &plan));
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_RELAY_SEQ, plan.kind);
    TEST_ASSERT_FALSE(plan.relay.start);
    /* gearbox required */
    cfg.transmission = OBDA_IL_TRANS_UNKNOWN;
    EXPECT(OBDA_IL_TRANSMISSION_UNKNOWN, obda_cmd_plan_build(cmd("ENGINE_START"), NULL, &veh, &cfg, now, &plan));
}

static void test_manual_car_on_relays_needs_reservation_and_handbrake(void)
{
    relay_car(OBDA_IL_TRANS_MANUAL);
    obda_il_history_t hist;
    obda_il_history_init(&hist, false, 0u);
    obda_il_request_t req = {cmd("ENGINE_START"), OBDA_YES, false};
    obda_il_input_t in = {&req, &veh, &cfg, NULL, &hist, now};
    EXPECT(OBDA_IL_HANDBRAKE_UNKNOWN, obda_il_evaluate(&in));
    veh.handbrake_on = (obda_il_flag_t){OBDA_YES, now};
    EXPECT(OBDA_IL_MT_NOT_RESERVED, obda_il_evaluate(&in));
    veh.mt_reserved = true;
    EXPECT(OBDA_IL_ALLOW, obda_il_evaluate(&in));
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_start_sequence_bypass_ignition_crank_acc);
    RUN_TEST(test_crank_time_is_capped_and_attempts_limited);
    RUN_TEST(test_second_attempt_can_start);
    RUN_TEST(test_no_crank_when_engine_not_read_off);
    RUN_TEST(test_no_crank_below_battery_limit_or_unknown);
    RUN_TEST(test_stuck_starter_is_a_fault_and_all_off);
    RUN_TEST(test_io_error_turns_everything_off);
    RUN_TEST(test_no_bypass_when_not_fitted);
    RUN_TEST(test_bad_plans_move_nothing);
    RUN_TEST(test_a_second_start_while_latched_is_refused);
    RUN_TEST(test_stop_turns_every_output_off);
    RUN_TEST(test_brake_takeover_only_at_standstill);
    RUN_TEST(test_stall_releases_after_the_limit);
    RUN_TEST(test_stall_timer_restarts_while_running_and_clock_back_releases);
    RUN_TEST(test_spec_rules_for_direct_relay);
    RUN_TEST(test_plan_builds_relay_sequence_with_the_same_rules);
    RUN_TEST(test_manual_car_on_relays_needs_reservation_and_handbrake);
    return UNITY_END();
}
