/*
 * Host tests for the generated profile tables (firmware/profiles/, packages/vehicle-profiles build:profiles:c).
 * The fixture set comes from packages/vehicle-profiles/test/fixtures/c-gen (invented values). Every emitted
 * action of every set must be accepted by obda_cmd_plan_build, and nothing unverified may be emitted.
 */
#include <string.h>

#include "obda_cmd_plan.h"
#include "obda_profiles.h"
#include "obda_profiles_fixture.h"
#include "unity.h"

#define T0 1000000000ull

static obda_il_config_t cfg;
static obda_il_vehicle_t veh;
static obda_cmd_plan_t plan;
static const obda_profile_t *const fx = &obda_profiles_fixture_test_cgen;

static void ignition(obda_tristate_t value)
{
    veh.ignition_on.value = value;
    veh.ignition_on.at_ms = T0;
}

void setUp(void)
{
    obda_il_config_default(&cfg);
    cfg.remote_start_module_present = true;
    cfg.transmission = OBDA_IL_TRANS_AUTOMATIC;
    memset(&veh, 0, sizeof veh);
    ignition(OBDA_NO);
    memset(&plan, 0xA5, sizeof plan);
}

void tearDown(void) {}

static obda_il_reason_t build(const obda_profile_t *profile, obda_cmd_id_t id)
{
    const obda_cmd_def_t *def = obda_cmd_get(id);
    TEST_ASSERT_NOT_NULL(def);
    return obda_cmd_plan_build(def, profile, &veh, &cfg, T0, &plan);
}

#define EXPECT(reason, actual) TEST_ASSERT_EQUAL_STRING(obda_il_reason_name(reason), obda_il_reason_name(actual))

/* Invariants for any generated set: verified only, and every defined action builds a plan. */
static void check_set(const obda_profile_entry_t *set, size_t count)
{
    for (size_t i = 0; i < count; i++) {
        const obda_profile_entry_t *e = &set[i];
        TEST_ASSERT_NOT_NULL(e->profile);
        TEST_ASSERT_NOT_NULL(e->content_sha256);
        TEST_ASSERT_EQUAL_size_t(64u, strlen(e->content_sha256));
        for (uint8_t w = 0; w < e->vin_wmi_count; w++) {
            TEST_ASSERT_EQUAL_size_t(3u, strlen(e->vin_wmi[w])); /* never more than a WMI */
        }
        const obda_profile_t *p = e->profile;
        TEST_ASSERT_EQUAL_UINT32(0u, p->caps & ~OBDA_PROFILE_CAP_ALL);
        for (uint8_t k = 0; k < p->ecu_count; k++) {
            TEST_ASSERT_TRUE(p->ecus[k].verified);
        }
        for (uint8_t s = 0; s < e->signal_count; s++) {
            TEST_ASSERT_TRUE(e->signals[s].ecu < p->ecu_count);
            TEST_ASSERT_TRUE((unsigned)e->signals[s].kind < (unsigned)OBDA_SIGNAL_KIND_COUNT);
        }
        for (int id = 0; id < (int)OBDA_CMD_COUNT; id++) {
            const obda_profile_action_t *a = obda_profile_action(p, (obda_cmd_id_t)id);
            if (a == NULL) {
                continue;
            }
            TEST_ASSERT_TRUE(a->verified);
            for (uint8_t s = 0; s < a->step_count; s++) {
                TEST_ASSERT_TRUE(a->steps[s].verified);
            }
            ignition(OBDA_YES);
            EXPECT(OBDA_IL_ALLOW, build(p, (obda_cmd_id_t)id));
            TEST_ASSERT_EQUAL_INT(OBDA_PLAN_CAN_STEPS, plan.kind);
            TEST_ASSERT_EQUAL_UINT(a->step_count, plan.step_count);
        }
    }
    TEST_ASSERT_NULL(set[count].profile);
}

static void test_real_set_is_consistent(void)
{
    TEST_ASSERT_EQUAL_size_t(64u, strlen(OBDA_PROFILES_SOURCE_SHA256));
    check_set(obda_profiles, OBDA_PROFILES_COUNT);
}

static void test_fixture_set_is_consistent(void)
{
    TEST_ASSERT_EQUAL_size_t(64u, strlen(OBDA_PROFILES_FIXTURE_SOURCE_SHA256));
    TEST_ASSERT_EQUAL_UINT(1u, OBDA_PROFILES_FIXTURE_COUNT);
    check_set(obda_profiles_fixture, OBDA_PROFILES_FIXTURE_COUNT);
}

static void test_fixture_identity_and_match_data(void)
{
    const obda_profile_entry_t *e = &obda_profiles_fixture[0];
    TEST_ASSERT_EQUAL_PTR(fx, e->profile);
    TEST_ASSERT_EQUAL_STRING("test-cgen", fx->id);
    TEST_ASSERT_EQUAL_UINT8(2u, e->vin_wmi_count);
    TEST_ASSERT_EQUAL_STRING("TST", e->vin_wmi[0]);
    TEST_ASSERT_EQUAL_STRING("TS1", e->vin_wmi[1]);
    TEST_ASSERT_EQUAL_UINT8(1u, e->calid_prefix_count);
    TEST_ASSERT_EQUAL_STRING("TSTCAL", e->calid_prefix[0]);
}

static void test_fixture_keeps_only_verified_ecus(void)
{
    TEST_ASSERT_EQUAL_UINT8(3u, fx->ecu_count); /* "guess" is unverified and left out */
    TEST_ASSERT_EQUAL_STRING("body", fx->ecus[0].name);
    TEST_ASSERT_EQUAL_STRING("engine", fx->ecus[1].name);
    TEST_ASSERT_EQUAL_STRING("gateway", fx->ecus[2].name);
    TEST_ASSERT_FALSE(fx->ecus[0].extended);
    TEST_ASSERT_TRUE(fx->ecus[2].extended);
    TEST_ASSERT_EQUAL_HEX32(0x18DA40F1u, fx->ecus[2].tx);
}

static void test_fixture_caps_from_verified_signals_only(void)
{
    const obda_profile_entry_t *e = &obda_profiles_fixture[0];
    /* gear_park is verified; hood_closed is not, so no HOOD capability. */
    TEST_ASSERT_EQUAL_UINT32(OBDA_PROFILE_CAP_GEAR, fx->caps);
    TEST_ASSERT_EQUAL_UINT8(2u, e->signal_count);
    TEST_ASSERT_EQUAL_INT(OBDA_SIGNAL_GEAR_PARK, e->signals[0].kind);
    TEST_ASSERT_EQUAL_INT(OBDA_SIGNAL_DECODE_FLAG_BIT, e->signals[0].decode);
    TEST_ASSERT_EQUAL_UINT8(3u, e->signals[0].request_len);
    TEST_ASSERT_EQUAL_HEX8(0x22u, e->signals[0].request[0]);
    TEST_ASSERT_EQUAL_UINT16(3u, e->signals[0].offset);
    TEST_ASSERT_EQUAL_INT(OBDA_SIGNAL_VEHICLE_SPEED, e->signals[1].kind);
    TEST_ASSERT_EQUAL_INT(OBDA_SIGNAL_DECODE_U8_KMH, e->signals[1].decode);
}

static void test_fixture_lock_plan_with_wake(void)
{
    EXPECT(OBDA_IL_ALLOW, build(fx, OBDA_CMD_LOCK));
    TEST_ASSERT_TRUE(plan.has_wake);
    TEST_ASSERT_EQUAL_HEX32(0x5A0u, plan.wake.id);
    TEST_ASSERT_EQUAL_UINT8(1u, plan.wake.dlc);
    TEST_ASSERT_EQUAL_UINT(2u, plan.step_count); /* takeover, then returnControlToECU */
    TEST_ASSERT_TRUE(obda_action_is_return_control(plan.steps[1].request, plan.steps[1].request_len));
    TEST_ASSERT_EQUAL_HEX32(0x750u, plan.steps[0].tx);
    TEST_ASSERT_EQUAL_HEX32(0x758u, plan.steps[0].rx);
    static const uint8_t req[] = {0x2F, 0x00, 0x01, 0x03, 0x01};
    static const uint8_t exp[] = {0x6F, 0x00, 0x01};
    TEST_ASSERT_EQUAL_UINT8(sizeof req, plan.steps[0].request_len);
    TEST_ASSERT_EQUAL_MEMORY(req, plan.steps[0].request, sizeof req);
    TEST_ASSERT_EQUAL_UINT8(sizeof exp, plan.steps[0].expect_len);
    TEST_ASSERT_EQUAL_MEMORY(exp, plan.steps[0].expect, sizeof exp);
}

static void test_fixture_unlock_session_then_io_control(void)
{
    EXPECT(OBDA_IL_ALLOW, build(fx, OBDA_CMD_UNLOCK));
    TEST_ASSERT_EQUAL_UINT(3u, plan.step_count);
    TEST_ASSERT_EQUAL_HEX8(0x10u, plan.steps[0].request[0]);
    TEST_ASSERT_EQUAL_UINT16(50u, plan.steps[0].delay_ms);
    TEST_ASSERT_EQUAL_HEX8(0x2Fu, plan.steps[1].request[0]);
    TEST_ASSERT_EQUAL_UINT32(OBDA_PRECOND_SPEED_ZERO | OBDA_PRECOND_ENGINE_OFF_OR_IGNITION_OFF |
                                 OBDA_PRECOND_DOORS_CLOSED,
                             obda_profile_action(fx, OBDA_CMD_UNLOCK)->preconditions);
}

static void test_fixture_unverified_actions_are_not_emitted(void)
{
    /* MIRROR_FOLD: action not verified. ENGINE_START: its step uses the unverified ECU. */
    TEST_ASSERT_NULL(obda_profile_action(fx, OBDA_CMD_MIRROR_FOLD));
    TEST_ASSERT_NULL(obda_profile_action(fx, OBDA_CMD_ENGINE_START));
    ignition(OBDA_YES);
    EXPECT(OBDA_IL_UNSUPPORTED_PROFILE, build(fx, OBDA_CMD_MIRROR_FOLD));
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_NONE, plan.kind);
    EXPECT(OBDA_IL_UNSUPPORTED_PROFILE, build(fx, OBDA_CMD_ENGINE_START));
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_NONE, plan.kind);
}

static void test_fixture_no_wake_needs_ignition_on(void)
{
    EXPECT(OBDA_IL_WAKE_REQUIRED, build(fx, OBDA_CMD_MIRROR_UNFOLD));
    ignition(OBDA_YES);
    EXPECT(OBDA_IL_ALLOW, build(fx, OBDA_CMD_MIRROR_UNFOLD));
    TEST_ASSERT_FALSE(plan.has_wake);
    TEST_ASSERT_TRUE(plan.steps[0].extended);
    TEST_ASSERT_EQUAL_HEX32(0x18DA40F1u, plan.steps[0].tx);
}

static void test_fixture_extended_wake_frame(void)
{
    EXPECT(OBDA_IL_ALLOW, build(fx, OBDA_CMD_ENGINE_STOP));
    TEST_ASSERT_TRUE(plan.has_wake);
    TEST_ASSERT_TRUE(plan.wake.extended);
    TEST_ASSERT_EQUAL_HEX32(0x18FF0001u, plan.wake.id);
    TEST_ASSERT_EQUAL_UINT8(2u, plan.wake.dlc);
    TEST_ASSERT_EQUAL_HEX8(0x02u, plan.wake.data[1]);
    TEST_ASSERT_EQUAL_UINT16(100u, plan.steps[0].delay_ms);
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_real_set_is_consistent);
    RUN_TEST(test_fixture_set_is_consistent);
    RUN_TEST(test_fixture_identity_and_match_data);
    RUN_TEST(test_fixture_keeps_only_verified_ecus);
    RUN_TEST(test_fixture_caps_from_verified_signals_only);
    RUN_TEST(test_fixture_lock_plan_with_wake);
    RUN_TEST(test_fixture_unlock_session_then_io_control);
    RUN_TEST(test_fixture_unverified_actions_are_not_emitted);
    RUN_TEST(test_fixture_no_wake_needs_ignition_on);
    RUN_TEST(test_fixture_extended_wake_frame);
    return UNITY_END();
}
