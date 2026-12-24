/* Host tests for the command execution plan (verified profile steps only, CLAUDE.md rules 2, 4, 7). */
#include <string.h>

#include "obda_cmd_plan.h"
#include "profile_fixture.h"
#include "unity.h"

#define T0 1000000000ull

static obda_il_config_t cfg;
static obda_il_vehicle_t veh;
static obda_cmd_plan_t plan;
static obda_profile_t prof; /* a mutable copy of the fixture */
static uint64_t now;

static const obda_cmd_def_t *cmd(const char *name)
{
    const obda_cmd_def_t *def = obda_cmd_by_name(name, strlen(name));
    TEST_ASSERT_NOT_NULL_MESSAGE(def, name);
    return def;
}

static void ignition(obda_tristate_t value)
{
    veh.ignition_on.value = value;
    veh.ignition_on.at_ms = now;
}

void setUp(void)
{
    obda_il_config_default(&cfg);
    cfg.remote_start_module_present = true;
    cfg.transmission = OBDA_IL_TRANS_AUTOMATIC;
    now = T0;
    memset(&veh, 0, sizeof veh);
    ignition(OBDA_NO);
    prof = obda_fixture_profile;
    memset(&plan, 0xA5, sizeof plan); /* garbage: build must overwrite it */
}

void tearDown(void) {}

static obda_il_reason_t build(const char *name)
{
    return obda_cmd_plan_build(cmd(name), &prof, &veh, &cfg, now, &plan);
}

#define EXPECT(reason, actual) TEST_ASSERT_EQUAL_STRING(obda_il_reason_name(reason), obda_il_reason_name(actual))

static void assert_no_plan(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_NONE, plan.kind);
    TEST_ASSERT_EQUAL_UINT(0u, plan.step_count);
    TEST_ASSERT_FALSE(plan.has_wake);
}

/* ---- tables mirrored from the TS profile package ---- */

static void test_required_preconditions_match_vehicle_profiles(void)
{
    TEST_ASSERT_EQUAL_UINT32(0u, obda_precond_required(OBDA_CMD_STATUS));
    TEST_ASSERT_EQUAL_UINT32(0u, obda_precond_required(OBDA_CMD_LOCATE));
    TEST_ASSERT_EQUAL_UINT32(OBDA_PRECOND_SPEED_ZERO, obda_precond_required(OBDA_CMD_LOCK));
    TEST_ASSERT_EQUAL_UINT32(OBDA_PRECOND_SPEED_ZERO, obda_precond_required(OBDA_CMD_MIRROR_FOLD));
    TEST_ASSERT_EQUAL_UINT32(OBDA_PRECOND_SPEED_ZERO, obda_precond_required(OBDA_CMD_MIRROR_UNFOLD));
    TEST_ASSERT_EQUAL_UINT32(OBDA_PRECOND_SPEED_ZERO | OBDA_PRECOND_ENGINE_OFF_OR_IGNITION_OFF,
                             obda_precond_required(OBDA_CMD_UNLOCK));
    TEST_ASSERT_EQUAL_UINT32(OBDA_PRECOND_SPEED_ZERO | OBDA_PRECOND_DOORS_CLOSED | OBDA_PRECOND_BATTERY_OK |
                                 OBDA_PRECOND_GARAGE_WARNING_ACK,
                             obda_precond_required(OBDA_CMD_ENGINE_START));
    TEST_ASSERT_EQUAL_UINT32(OBDA_PRECOND_SPEED_ZERO | OBDA_PRECOND_REMOTE_STARTED,
                             obda_precond_required(OBDA_CMD_ENGINE_STOP));
    TEST_ASSERT_EQUAL_UINT32(0u, obda_precond_required(OBDA_CMD_COUNT));
}

static void test_action_request_allow_list(void)
{
    static const struct {
        uint8_t bytes[6];
        size_t len;
        bool ok;
    } cases[] = {
        {{0x2F, 0x00, 0x01, 0x03}, 4, true},   {{0x2F, 0x00, 0x01}, 3, false},
        {{0x31, 0x01, 0x0A, 0x01}, 4, true},   {{0x31, 0x01, 0xFF}, 3, false},
        {{0x31, 0x01, 0xFF, 0x00}, 4, false}, /* eraseMemory */
        {{0x31, 0x01, 0xFF, 0x01}, 4, false}, /* checkProgrammingDependencies */
        {{0x31, 0x03, 0xFF, 0x00}, 4, false}, {{0x31, 0x01, 0xFF, 0x02}, 4, true},
        {{0x30, 0x10, 0x07}, 3, true},         {{0x30, 0x10}, 2, false},
        {{0x3B, 0x10, 0x01}, 3, true},         {{0x3B, 0x10}, 2, false},
        {{0x10, 0x01}, 2, true},               {{0x10, 0x03}, 2, true},
        {{0x10, 0x81}, 2, true},               {{0x10, 0x83}, 2, true},
        {{0x10, 0x02}, 2, false}, /* programming session */
        {{0x10, 0x85}, 2, false}, /* KWP programming */
        {{0x10, 0x60}, 2, false}, /* vendor session */
        {{0x10}, 1, false},                    {{0x10, 0x03, 0x00}, 3, false},
        {{0x11, 0x01}, 2, false}, /* ECU reset */
        {{0x14, 0xFF, 0xFF, 0xFF}, 4, false}, /* clear DTCs */
        {{0x27, 0x01}, 2, false}, /* security access */
        {{0x2E, 0xF1, 0x90, 0x00}, 4, false}, /* write by identifier */
        {{0x34, 0x00, 0x44, 0x00}, 4, false}, /* request download */
        {{0x36, 0x01, 0x00}, 3, false},        {{0x3D, 0x14, 0x00, 0x00}, 4, false},
        {{0x22, 0xF1, 0x90}, 3, false}, /* a read is not an action */
        {{0x00}, 0, false},
    };
    for (size_t i = 0; i < sizeof cases / sizeof cases[0]; i++) {
        TEST_ASSERT_EQUAL_INT_MESSAGE(cases[i].ok, obda_action_request_allowed(cases[i].bytes, cases[i].len),
                                      "case index in the table");
    }
    TEST_ASSERT_FALSE(obda_action_request_allowed(NULL, 4));
    static const uint8_t too_long[OBDA_PROFILE_MAX_REQUEST + 1u] = {0x2F, 0x00, 0x01, 0x03};
    TEST_ASSERT_TRUE(obda_action_request_allowed(too_long, OBDA_PROFILE_MAX_REQUEST));
    TEST_ASSERT_FALSE(obda_action_request_allowed(too_long, OBDA_PROFILE_MAX_REQUEST + 1u));
}

static void test_profile_action_lookup(void)
{
    TEST_ASSERT_NULL(obda_profile_action(NULL, OBDA_CMD_LOCK));
    TEST_ASSERT_NULL(obda_profile_action(&prof, OBDA_CMD_STATUS));
    TEST_ASSERT_NULL(obda_profile_action(&prof, OBDA_CMD_LOCATE));
    TEST_ASSERT_NULL(obda_profile_action(&prof, OBDA_CMD_COUNT));
    TEST_ASSERT_EQUAL_PTR(&prof.actions[OBDA_CMD_LOCK], obda_profile_action(&prof, OBDA_CMD_LOCK));
    prof.actions[OBDA_CMD_LOCK].defined = false;
    TEST_ASSERT_NULL(obda_profile_action(&prof, OBDA_CMD_LOCK));
}

/* ---- plans ---- */

static void test_status_and_locate_have_no_vehicle_io(void)
{
    EXPECT(OBDA_IL_ALLOW, obda_cmd_plan_build(cmd("STATUS"), NULL, &veh, &cfg, now, &plan));
    assert_no_plan();
    TEST_ASSERT_EQUAL_INT(OBDA_CMD_STATUS, plan.cmd);
    EXPECT(OBDA_IL_ALLOW, obda_cmd_plan_build(cmd("LOCATE"), NULL, &veh, &cfg, now, &plan));
    assert_no_plan();
}

static void test_lock_with_ignition_off_sends_the_verified_wake_frame_first(void)
{
    EXPECT(OBDA_IL_ALLOW, build("LOCK"));
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_CAN_STEPS, plan.kind);
    TEST_ASSERT_EQUAL_INT(OBDA_CMD_LOCK, plan.cmd);
    TEST_ASSERT_TRUE(plan.has_wake);
    TEST_ASSERT_EQUAL_UINT32(0x5A0u, plan.wake.id);
    TEST_ASSERT_EQUAL_UINT(1u, plan.wake.dlc);
    TEST_ASSERT_EQUAL_HEX8(0x01, plan.wake.data[0]);
    TEST_ASSERT_EQUAL_UINT(2u, plan.step_count); /* the 0x2F takeover, then its returnControlToECU */
    const obda_profile_step_t *src = &obda_fixture_profile.actions[OBDA_CMD_LOCK].steps[0];
    TEST_ASSERT_EQUAL_UINT32(0x750u, plan.steps[0].tx);
    TEST_ASSERT_EQUAL_UINT32(0x758u, plan.steps[0].rx);
    TEST_ASSERT_FALSE(plan.steps[0].extended);
    TEST_ASSERT_EQUAL_PTR(src->request, plan.steps[0].request);
    TEST_ASSERT_EQUAL_UINT(src->request_len, plan.steps[0].request_len);
    TEST_ASSERT_EQUAL_PTR(src->expect, plan.steps[0].expect);
    TEST_ASSERT_EQUAL_UINT(src->expect_len, plan.steps[0].expect_len);
}

static void test_steps_keep_profile_order_and_delays(void)
{
    EXPECT(OBDA_IL_ALLOW, build("UNLOCK"));
    TEST_ASSERT_EQUAL_UINT(3u, plan.step_count);
    TEST_ASSERT_EQUAL_HEX8(0x10, plan.steps[0].request[0]);
    TEST_ASSERT_EQUAL_UINT(50u, plan.steps[0].delay_ms);
    TEST_ASSERT_EQUAL_HEX8(0x2F, plan.steps[1].request[0]);
    TEST_ASSERT_TRUE(obda_action_is_return_control(plan.steps[2].request, plan.steps[2].request_len));
    EXPECT(OBDA_IL_ALLOW, build("ENGINE_START"));
    TEST_ASSERT_EQUAL_UINT32(0x7E0u, plan.steps[0].tx);
    TEST_ASSERT_EQUAL_HEX8(0x31, plan.steps[0].request[0]);
}

static void test_ignition_on_needs_no_wake(void)
{
    ignition(OBDA_YES);
    EXPECT(OBDA_IL_ALLOW, build("LOCK"));
    TEST_ASSERT_FALSE(plan.has_wake);
    EXPECT(OBDA_IL_ALLOW, build("MIRROR_UNFOLD"));
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_CAN_STEPS, plan.kind);
}

static void test_no_wake_frame_means_no_command_while_ignition_off(void)
{
    EXPECT(OBDA_IL_WAKE_REQUIRED, build("MIRROR_UNFOLD"));
    assert_no_plan();
    ignition(OBDA_UNKNOWN);
    EXPECT(OBDA_IL_WAKE_REQUIRED, build("MIRROR_UNFOLD"));
    veh.ignition_on = (obda_il_flag_t){OBDA_YES, now - cfg.state_max_age_ms - 1u}; /* stale "on" */
    EXPECT(OBDA_IL_WAKE_REQUIRED, build("MIRROR_UNFOLD"));
    veh.ignition_on = (obda_il_flag_t){OBDA_YES, now - cfg.state_max_age_ms};
    EXPECT(OBDA_IL_ALLOW, build("MIRROR_UNFOLD"));
    veh.ignition_on = (obda_il_flag_t){OBDA_YES, now + 1u}; /* future stamp */
    EXPECT(OBDA_IL_WAKE_REQUIRED, build("MIRROR_UNFOLD"));
}

static void test_unverified_or_missing_actions_are_refused(void)
{
    EXPECT(OBDA_IL_UNSUPPORTED_PROFILE, build("MIRROR_FOLD"));
    assert_no_plan();
    prof.actions[OBDA_CMD_LOCK].defined = false;
    EXPECT(OBDA_IL_UNSUPPORTED_PROFILE, build("LOCK"));
    EXPECT(OBDA_IL_UNSUPPORTED_PROFILE, obda_cmd_plan_build(cmd("LOCK"), NULL, &veh, &cfg, now, &plan));
}

static void test_unverified_step_or_ecu_is_refused(void)
{
    obda_profile_step_t steps[3];
    memcpy(steps, obda_fixture_profile.actions[OBDA_CMD_UNLOCK].steps, sizeof steps);
    prof.actions[OBDA_CMD_UNLOCK].steps = steps;
    steps[1].verified = false;
    EXPECT(OBDA_IL_STEP_UNVERIFIED, build("UNLOCK"));
    assert_no_plan();
    steps[1].verified = true;
    steps[1].ecu = FIXTURE_ECU_UNVERIFIED;
    EXPECT(OBDA_IL_STEP_UNVERIFIED, build("UNLOCK"));
    steps[1].ecu = FIXTURE_ECU_COUNT;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("UNLOCK"));
    steps[1].ecu = FIXTURE_ECU_BODY;
    EXPECT(OBDA_IL_ALLOW, build("UNLOCK"));
}

static void test_step_services_outside_the_allow_list_are_refused(void)
{
    static const uint8_t reset[] = {0x11, 0x01};
    static const uint8_t clear[] = {0x14, 0xFF, 0xFF, 0xFF};
    static const uint8_t security[] = {0x27, 0x01};
    static const uint8_t write_did[] = {0x2E, 0xF1, 0x90, 0x00};
    static const uint8_t programming[] = {0x10, 0x02};
    static const uint8_t short_io[] = {0x2F, 0x00};
    const struct {
        const uint8_t *req;
        uint8_t len;
    } bad[] = {{reset, 2}, {clear, 4}, {security, 2}, {write_did, 4}, {programming, 2}, {short_io, 2}};
    obda_profile_step_t step = obda_fixture_profile.actions[OBDA_CMD_LOCK].steps[0];
    prof.actions[OBDA_CMD_LOCK].steps = &step;
    prof.actions[OBDA_CMD_LOCK].step_count = 1u;
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        step.request = bad[i].req;
        step.request_len = bad[i].len;
        EXPECT(OBDA_IL_STEP_SERVICE, build("LOCK"));
        assert_no_plan();
    }
    step.request = NULL;
    step.request_len = 4;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    step.request = reset;
    step.request_len = 0;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    step.request_len = OBDA_PROFILE_MAX_REQUEST + 1u;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
}

static void test_malformed_steps_are_refused(void)
{
    obda_profile_step_t steps[2];
    memcpy(steps, obda_fixture_profile.actions[OBDA_CMD_LOCK].steps, sizeof steps);
    prof.actions[OBDA_CMD_LOCK].steps = steps;
    steps[0].expect = NULL;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    steps[0] = obda_fixture_profile.actions[OBDA_CMD_LOCK].steps[0];
    steps[0].expect_len = 0;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    steps[0] = obda_fixture_profile.actions[OBDA_CMD_LOCK].steps[0];
    steps[0].delay_ms = OBDA_PROFILE_MAX_DELAY_MS + 1u;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    steps[0].delay_ms = OBDA_PROFILE_MAX_DELAY_MS;
    EXPECT(OBDA_IL_ALLOW, build("LOCK"));

    prof.actions[OBDA_CMD_LOCK].step_count = 0;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    prof.actions[OBDA_CMD_LOCK].step_count = OBDA_PLAN_MAX_STEPS + 1u;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    prof.actions[OBDA_CMD_LOCK].step_count = 1;
    prof.actions[OBDA_CMD_LOCK].steps = NULL;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
}

static void test_bad_ecu_ids_are_refused(void)
{
    obda_profile_ecu_t ecus[FIXTURE_ECU_COUNT];
    memcpy(ecus, obda_fixture_profile.ecus, sizeof ecus);
    prof.ecus = ecus;
    ecus[FIXTURE_ECU_BODY].tx = 0x800u; /* 11-bit ECU with a 12-bit id */
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    ecus[FIXTURE_ECU_BODY].extended = true; /* fine as 29-bit */
    ecus[FIXTURE_ECU_BODY].rx = 0x18DAF158u;
    EXPECT(OBDA_IL_ALLOW, build("LOCK"));
    TEST_ASSERT_TRUE(plan.steps[0].extended);
    ecus[FIXTURE_ECU_BODY].rx = 0x20000000u;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    ecus[FIXTURE_ECU_BODY] = obda_fixture_profile.ecus[FIXTURE_ECU_BODY];
    ecus[FIXTURE_ECU_BODY].rx = ecus[FIXTURE_ECU_BODY].tx;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    prof.ecus = NULL;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
}

static void test_missing_interlocks_in_the_profile_are_refused(void)
{
    prof.actions[OBDA_CMD_UNLOCK].preconditions = OBDA_PRECOND_SPEED_ZERO;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("UNLOCK"));
    prof.actions[OBDA_CMD_ENGINE_START].preconditions &= ~OBDA_PRECOND_GARAGE_WARNING_ACK;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("ENGINE_START"));
    prof.actions[OBDA_CMD_ENGINE_STOP].preconditions = OBDA_PRECOND_SPEED_ZERO;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("ENGINE_STOP"));
    prof.actions[OBDA_CMD_LOCK].preconditions = OBDA_PRECOND_SPEED_ZERO | 0x100u;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    /* More than the minimum is fine. */
    prof.actions[OBDA_CMD_LOCK].preconditions = OBDA_PRECOND_SPEED_ZERO | OBDA_PRECOND_DOORS_CLOSED;
    EXPECT(OBDA_IL_ALLOW, build("LOCK"));
}

static void test_wake_frame_must_be_verified_and_well_formed(void)
{
    obda_profile_action_t *lock = &prof.actions[OBDA_CMD_LOCK];
    lock->wake.verified = false;
    EXPECT(OBDA_IL_WAKE_UNVERIFIED, build("LOCK"));
    ignition(OBDA_YES); /* refused even when the wake frame would not be sent */
    EXPECT(OBDA_IL_WAKE_UNVERIFIED, build("LOCK"));
    ignition(OBDA_NO);
    lock->wake = obda_fixture_profile.actions[OBDA_CMD_LOCK].wake;
    lock->wake.frame.dlc = 0;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    lock->wake.frame.dlc = 9;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    lock->wake.frame.dlc = 8;
    EXPECT(OBDA_IL_ALLOW, build("LOCK"));
    lock->wake.frame.id = 0x800u;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    lock->wake.frame.extended = true;
    EXPECT(OBDA_IL_ALLOW, build("LOCK"));
    TEST_ASSERT_TRUE(plan.wake.extended);
    lock->wake.method = (obda_wake_method_t)7;
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
}

/* Review 2026-12-24 (F): a 0x2F takeover must be handed back later in the same plan. */
static void test_io_control_takeover_must_be_handed_back(void)
{
    static const uint8_t take[] = {0x2F, 0x00, 0x01, 0x03, 0x01};
    static const uint8_t give_back[] = {0x2F, 0x00, 0x01, 0x00};
    static const uint8_t other_did[] = {0x2F, 0x00, 0x02, 0x00};
    static const uint8_t ok[] = {0x6F, 0x00, 0x01};
    obda_profile_step_t steps[2] = {
        {FIXTURE_ECU_BODY, take, sizeof take, ok, sizeof ok, 0u, true},
        {FIXTURE_ECU_BODY, give_back, sizeof give_back, ok, sizeof ok, 0u, true},
    };
    prof.actions[OBDA_CMD_LOCK].steps = steps;
    prof.actions[OBDA_CMD_LOCK].step_count = 2u;
    EXPECT(OBDA_IL_ALLOW, build("LOCK"));
    prof.actions[OBDA_CMD_LOCK].step_count = 1u; /* never handed back */
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    assert_no_plan();
    prof.actions[OBDA_CMD_LOCK].step_count = 2u;
    steps[1].request = other_did; /* another output */
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    steps[1].request = give_back;
    steps[1].ecu = FIXTURE_ECU_ENGINE; /* another ECU */
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    /* handed back first, taken over after: refused */
    steps[0] = (obda_profile_step_t){FIXTURE_ECU_BODY, give_back, sizeof give_back, ok, sizeof ok, 0u, true};
    steps[1] = (obda_profile_step_t){FIXTURE_ECU_BODY, take, sizeof take, ok, sizeof ok, 0u, true};
    EXPECT(OBDA_IL_PROFILE_INVALID, build("LOCK"));
    TEST_ASSERT_TRUE(obda_action_io_control_returned(NULL, 0u));
    TEST_ASSERT_FALSE(obda_action_io_control_returned(NULL, 1u));
}

static void test_bad_arguments(void)
{
    EXPECT(OBDA_IL_INVALID_ARG, obda_cmd_plan_build(cmd("LOCK"), &prof, &veh, &cfg, now, NULL));
    EXPECT(OBDA_IL_NOT_WHITELISTED, obda_cmd_plan_build(NULL, &prof, &veh, &cfg, now, &plan));
    assert_no_plan();
    obda_cmd_def_t copy = *cmd("LOCK");
    EXPECT(OBDA_IL_NOT_WHITELISTED, obda_cmd_plan_build(&copy, &prof, &veh, &cfg, now, &plan));
    EXPECT(OBDA_IL_INVALID_ARG, obda_cmd_plan_build(cmd("LOCK"), &prof, NULL, &cfg, now, &plan));
    assert_no_plan();
    EXPECT(OBDA_IL_INVALID_ARG, obda_cmd_plan_build(cmd("LOCK"), &prof, &veh, NULL, now, &plan));
    cfg.max_runtime_ms = 0;
    EXPECT(OBDA_IL_INVALID_ARG, obda_cmd_plan_build(cmd("LOCK"), &prof, &veh, &cfg, now, &plan));
}

/* ---- gate = interlocks, then plan ---- */

static void good_vehicle(void)
{
    memset(&veh, 0, sizeof veh);
    veh.vehicle_speed = (obda_il_speed_t){true, 0u, now};
    ignition(OBDA_NO);
    veh.engine_running = (obda_il_flag_t){OBDA_NO, now};
    veh.power_state = OBDA_POWER_STANDBY;
}

static void test_gate_runs_interlocks_before_the_plan(void)
{
    obda_il_history_t hist;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_history_init(&hist, false, 0u));
    obda_il_request_t req = {cmd("LOCK"), OBDA_UNKNOWN, false};
    obda_il_input_t in = {&req, &veh, &cfg, &prof, &hist, now};

    memset(&veh, 0, sizeof veh);
    EXPECT(OBDA_IL_SPEED_UNKNOWN, obda_cmd_gate(&in, &plan)); /* zero vehicle */
    assert_no_plan();
    good_vehicle();
    EXPECT(OBDA_IL_ALLOW, obda_cmd_gate(&in, &plan));
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_CAN_STEPS, plan.kind);
    TEST_ASSERT_TRUE(plan.has_wake);

    /* Interlocks pass, plan refuses (rule 4). */
    req.cmd = cmd("MIRROR_UNFOLD");
    EXPECT(OBDA_IL_WAKE_REQUIRED, obda_cmd_gate(&in, &plan));
    assert_no_plan();

    /* Interlocks pass, plan refuses an unverified step (rule 7). */
    obda_profile_step_t step = obda_fixture_profile.actions[OBDA_CMD_LOCK].steps[0];
    step.verified = false;
    prof.actions[OBDA_CMD_LOCK].steps = &step;
    prof.actions[OBDA_CMD_LOCK].step_count = 1u;
    req.cmd = cmd("LOCK");
    EXPECT(OBDA_IL_STEP_UNVERIFIED, obda_cmd_gate(&in, &plan));
    assert_no_plan();

    EXPECT(OBDA_IL_INVALID_ARG, obda_cmd_gate(&in, NULL));
    EXPECT(OBDA_IL_INVALID_ARG, obda_cmd_gate(NULL, &plan));
    assert_no_plan();

    req.cmd = cmd("STATUS");
    memset(&veh, 0, sizeof veh);
    EXPECT(OBDA_IL_ALLOW, obda_cmd_gate(&in, &plan));
    assert_no_plan();
    TEST_ASSERT_EQUAL_INT(OBDA_CMD_STATUS, plan.cmd);
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_required_preconditions_match_vehicle_profiles);
    RUN_TEST(test_action_request_allow_list);
    RUN_TEST(test_profile_action_lookup);
    RUN_TEST(test_status_and_locate_have_no_vehicle_io);
    RUN_TEST(test_lock_with_ignition_off_sends_the_verified_wake_frame_first);
    RUN_TEST(test_steps_keep_profile_order_and_delays);
    RUN_TEST(test_ignition_on_needs_no_wake);
    RUN_TEST(test_no_wake_frame_means_no_command_while_ignition_off);
    RUN_TEST(test_unverified_or_missing_actions_are_refused);
    RUN_TEST(test_unverified_step_or_ecu_is_refused);
    RUN_TEST(test_step_services_outside_the_allow_list_are_refused);
    RUN_TEST(test_malformed_steps_are_refused);
    RUN_TEST(test_bad_ecu_ids_are_refused);
    RUN_TEST(test_missing_interlocks_in_the_profile_are_refused);
    RUN_TEST(test_wake_frame_must_be_verified_and_well_formed);
    RUN_TEST(test_io_control_takeover_must_be_handed_back);
    RUN_TEST(test_bad_arguments);
    RUN_TEST(test_gate_runs_interlocks_before_the_plan);
    return UNITY_END();
}
