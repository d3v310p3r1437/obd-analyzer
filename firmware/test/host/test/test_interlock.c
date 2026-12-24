/* Host tests for the vehicle interlocks (SECURITY.md section 2). */
#include <string.h>

#include "obda_interlock.h"
#include "profile_fixture.h"
#include "unity.h"

#define T0 1000000000ull /* arbitrary monotonic start, far from 0 */
#define MIN_MS 60000ull

static obda_il_config_t cfg;
static obda_il_history_t hist;
static obda_il_vehicle_t veh;
static obda_il_request_t req;
static const obda_profile_t *prof;
static uint64_t now;

static const obda_cmd_def_t *cmd(const char *name)
{
    const obda_cmd_def_t *def = obda_cmd_by_name(name, strlen(name));
    TEST_ASSERT_NOT_NULL_MESSAGE(def, name);
    return def;
}

static void set_flag(obda_il_flag_t *flag, obda_tristate_t value)
{
    flag->value = value;
    flag->at_ms = now;
}

/* Parked car with every condition met, read at `now`. */
static void good_vehicle(void)
{
    memset(&veh, 0, sizeof veh);
    veh.vehicle_speed = (obda_il_speed_t){true, 0u, now};
    veh.gnss_speed = (obda_il_speed_t){true, 0u, now};
    set_flag(&veh.ignition_on, OBDA_NO);
    set_flag(&veh.engine_running, OBDA_NO);
    veh.engine_off_since_valid = true;
    veh.engine_off_since_ms = now - 10u * MIN_MS;
    set_flag(&veh.gear_park, OBDA_YES);
    set_flag(&veh.doors_closed, OBDA_YES);
    set_flag(&veh.hood_closed, OBDA_YES);
    veh.battery_valid = true;
    veh.battery_mv = 12600u;
    veh.battery_at_ms = now;
    veh.power_state = OBDA_POWER_STANDBY;
    veh.sources = OBDA_IL_SRC_CAR_SPEED | OBDA_IL_SRC_GNSS; /* OBD speed + GNSS, no brake input */
}

static void at(uint64_t t)
{
    now = t;
    good_vehicle();
}

void setUp(void)
{
    obda_il_config_default(&cfg);
    cfg.remote_start_module_present = true;
    cfg.transmission = OBDA_IL_TRANS_AUTOMATIC;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_history_init(&hist, false, 0u));
    prof = &obda_fixture_profile;
    at(T0);
    memset(&req, 0, sizeof req);
    req.garage_ack = OBDA_YES;
}

void tearDown(void) {}

static obda_il_reason_t eval(const char *name)
{
    req.cmd = cmd(name);
    const obda_il_input_t in = {&req, &veh, &cfg, prof, &hist, now};
    return obda_il_evaluate(&in);
}

static void record(const char *name, bool scheduled)
{
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_history_record(&hist, &cfg, cmd(name), scheduled, now));
}

/* ENGINE_STOP handed to the executor, then the engine reads off: the session closes (finding B:
 * recording the stop alone keeps it open). */
static void stop_and_engine_off(void)
{
    record("ENGINE_STOP", false);
    TEST_ASSERT_TRUE(hist.stop_attempted);
    obda_il_vehicle_t off = veh;
    off.ignition_on = (obda_il_flag_t){OBDA_NO, now};
    off.engine_running = (obda_il_flag_t){OBDA_NO, now};
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_ENDED_ENGINE_OFF, obda_il_remote_tick(&hist, &off, &cfg, now));
    TEST_ASSERT_FALSE(hist.remote_active);
}

#define EXPECT(reason, actual) TEST_ASSERT_EQUAL_STRING(obda_il_reason_name(reason), obda_il_reason_name(actual))

static const char *const k_actuating[] = {"LOCK",          "UNLOCK",       "MIRROR_FOLD",
                                          "MIRROR_UNFOLD", "ENGINE_START", "ENGINE_STOP"};

/* ---- config ---- */

static void test_default_config_is_valid_and_matches_spec(void)
{
    obda_il_config_t c;
    obda_il_config_default(&c);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_config_check(&c));
    TEST_ASSERT_FALSE(c.remote_start_module_present);
    TEST_ASSERT_EQUAL_UINT32(12000u, c.start_min_battery_mv);
    TEST_ASSERT_EQUAL_UINT32(60000u, c.unlock_engine_off_ms);
    TEST_ASSERT_EQUAL_UINT32(15u * 60000u, c.max_runtime_ms);
    TEST_ASSERT_EQUAL_UINT32(30u * 60000u, c.start_cooldown_ms);
    TEST_ASSERT_EQUAL_UINT(2u, c.start_streak);
    TEST_ASSERT_EQUAL_UINT(3u, c.scheduled_per_day);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_il_config_check(NULL));
}

static void test_config_looser_than_spec_is_rejected(void)
{
    obda_il_config_t c;
#define REJECT(field, value)                                                                                         \
    do {                                                                                                             \
        obda_il_config_default(&c);                                                                                  \
        c.field = (value);                                                                                           \
        TEST_ASSERT_EQUAL_INT_MESSAGE(OBDA_ERR_INVALID_ARG, obda_il_config_check(&c), #field);                       \
    } while (0)
    REJECT(start_min_battery_mv, 11999u);
    REJECT(start_min_battery_mv, 40000u);
    REJECT(unlock_engine_off_ms, 59999u);
    REJECT(max_runtime_ms, 0u);
    REJECT(max_runtime_ms, 15u * 60000u + 1u);
    REJECT(start_cooldown_ms, 30u * 60000u - 1u);
    REJECT(start_streak, 0u);
    REJECT(start_streak, 3u);
    REJECT(scheduled_per_day, 0u);
    REJECT(scheduled_per_day, 4u);
    REJECT(speed_max_age_ms, 0u);
    REJECT(speed_max_age_ms, OBDA_IL_MAX_AGE_CAP_MS + 1u);
    REJECT(state_max_age_ms, 0u);
    REJECT(battery_max_age_ms, OBDA_IL_MAX_AGE_CAP_MS + 1u);
    REJECT(gnss_still_kmh_x10, OBDA_IL_GNSS_STILL_CAP_KMH_X10 + 1u);
    REJECT(cooldown_ms[OBDA_IL_CLASS_BODY], OBDA_IL_COOLDOWN_CAP_MS + 1u);
#undef REJECT
    /* Stricter values are fine. */
    obda_il_config_default(&c);
    c.start_min_battery_mv = 12400u;
    c.max_runtime_ms = 10u * 60000u;
    c.start_streak = 1u;
    c.scheduled_per_day = 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_config_check(&c));

    /* A bad config makes every evaluation INVALID_ARG, even STATUS. */
    cfg.start_min_battery_mv = 11000u;
    EXPECT(OBDA_IL_INVALID_ARG, eval("STATUS"));
    EXPECT(OBDA_IL_INVALID_ARG, eval("LOCK"));
}

/* ---- arguments, whitelist, names ---- */

static void test_null_arguments_and_foreign_commands(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_IL_INVALID_ARG, obda_il_evaluate(NULL));
    req.cmd = cmd("LOCK");
    obda_il_input_t in = {&req, &veh, &cfg, prof, &hist, now};
    in.vehicle = NULL;
    EXPECT(OBDA_IL_INVALID_ARG, obda_il_evaluate(&in));
    in.vehicle = &veh;
    in.history = NULL;
    EXPECT(OBDA_IL_INVALID_ARG, obda_il_evaluate(&in));
    in.history = &hist;
    in.request = NULL;
    EXPECT(OBDA_IL_INVALID_ARG, obda_il_evaluate(&in));
    in.request = &req;
    in.config = NULL;
    EXPECT(OBDA_IL_INVALID_ARG, obda_il_evaluate(&in));
    in.config = &cfg;

    /* Only pointers into the compiled whitelist are accepted, never a look-alike copy. */
    obda_cmd_def_t copy = *cmd("STATUS");
    req.cmd = &copy;
    EXPECT(OBDA_IL_NOT_WHITELISTED, obda_il_evaluate(&in));
    req.cmd = NULL;
    EXPECT(OBDA_IL_NOT_WHITELISTED, obda_il_evaluate(&in));

    /* `scheduled` exists only for ENGINE_START. */
    req.scheduled = true;
    EXPECT(OBDA_IL_INVALID_ARG, eval("LOCK"));
    EXPECT(OBDA_IL_INVALID_ARG, eval("STATUS"));
}

static void test_reason_names_categories_and_sms_status(void)
{
    for (unsigned i = 0; i < (unsigned)OBDA_IL_REASON_COUNT; i++) {
        const char *name = obda_il_reason_name((obda_il_reason_t)i);
        TEST_ASSERT_NOT_NULL(name);
        TEST_ASSERT_TRUE_MESSAGE(strcmp(name, "INVALID") != 0, "every reason has a name");
        for (unsigned j = 0; j < i; j++) {
            TEST_ASSERT_TRUE_MESSAGE(strcmp(name, obda_il_reason_name((obda_il_reason_t)j)) != 0, name);
        }
        obda_il_category_t cat = obda_il_reason_category((obda_il_reason_t)i);
        TEST_ASSERT_TRUE_MESSAGE((i == 0u) == (cat == OBDA_IL_CAT_ALLOW), name);
        TEST_ASSERT_TRUE_MESSAGE((i == 0u) == (obda_il_reason_sms_status((obda_il_reason_t)i) == OBDA_SMS_STATUS_OK),
                                 name);
    }
    TEST_ASSERT_EQUAL_STRING("INVALID", obda_il_reason_name(OBDA_IL_REASON_COUNT));
    TEST_ASSERT_EQUAL_STRING("INVALID", obda_il_reason_name((obda_il_reason_t)-1));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_CAT_UNKNOWN, obda_il_reason_category(OBDA_IL_SPEED_UNKNOWN));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_CAT_FAILED, obda_il_reason_category(OBDA_IL_DOORS_OPEN));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_CAT_ERROR, obda_il_reason_category(OBDA_IL_REASON_COUNT));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_PRECOND, obda_il_reason_sms_status(OBDA_IL_SPEED_UNKNOWN));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_PRECOND, obda_il_reason_sms_status(OBDA_IL_BATTERY_LOW));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_UNSUPPORTED, obda_il_reason_sms_status(OBDA_IL_NO_REMOTE_START_MODULE));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_UNSUPPORTED, obda_il_reason_sms_status(OBDA_IL_WAKE_REQUIRED));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_BUSY, obda_il_reason_sms_status(OBDA_IL_START_STREAK_COOLDOWN));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_DENIED, obda_il_reason_sms_status(OBDA_IL_NOT_WHITELISTED));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_ERROR, obda_il_reason_sms_status(OBDA_IL_INVALID_ARG));
}

static void test_command_classes(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_IL_CLASS_QUERY, obda_il_cmd_class(OBDA_CMD_STATUS));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_CLASS_QUERY, obda_il_cmd_class(OBDA_CMD_LOCATE));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_CLASS_BODY, obda_il_cmd_class(OBDA_CMD_LOCK));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_CLASS_BODY, obda_il_cmd_class(OBDA_CMD_UNLOCK));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_CLASS_BODY, obda_il_cmd_class(OBDA_CMD_MIRROR_FOLD));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_CLASS_BODY, obda_il_cmd_class(OBDA_CMD_MIRROR_UNFOLD));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_CLASS_ENGINE, obda_il_cmd_class(OBDA_CMD_ENGINE_START));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_CLASS_ENGINE, obda_il_cmd_class(OBDA_CMD_ENGINE_STOP));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_CLASS_COUNT, obda_il_cmd_class(OBDA_CMD_COUNT));
}

/* ---- the happy path and fail-safe defaults ---- */

static void test_all_conditions_met_allows(void)
{
    EXPECT(OBDA_IL_ALLOW, eval("LOCK"));
    EXPECT(OBDA_IL_ALLOW, eval("UNLOCK"));
    EXPECT(OBDA_IL_ALLOW, eval("MIRROR_UNFOLD"));
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
    record("ENGINE_START", false);
    set_flag(&veh.ignition_on, OBDA_YES);
    set_flag(&veh.engine_running, OBDA_YES);
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_STOP"));
}

static void test_zero_initialised_vehicle_denies_every_actuating_command(void)
{
    memset(&veh, 0, sizeof veh);
    record("ENGINE_START", false); /* even with a session, ENGINE_STOP needs a known speed */
    for (size_t i = 0; i < sizeof k_actuating / sizeof k_actuating[0]; i++) {
        obda_il_reason_t r = eval(k_actuating[i]);
        TEST_ASSERT_TRUE_MESSAGE(r != OBDA_IL_ALLOW, k_actuating[i]);
    }
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("LOCK"));
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("ENGINE_STOP"));
}

static void test_status_and_locate_need_no_vehicle_interlock(void)
{
    memset(&veh, 0, sizeof veh);
    veh.power_state = OBDA_POWER_CUTOFF;
    prof = NULL;
    cfg.remote_start_module_present = false;
    EXPECT(OBDA_IL_ALLOW, eval("STATUS"));
    EXPECT(OBDA_IL_ALLOW, eval("LOCATE"));
}

/* ---- support: profile, module, power ---- */

static void test_unsupported_profile_actions(void)
{
    EXPECT(OBDA_IL_UNSUPPORTED_PROFILE, eval("MIRROR_FOLD")); /* defined, not verified */
    obda_profile_t p = obda_fixture_profile;
    p.actions[OBDA_CMD_LOCK].defined = false;
    prof = &p;
    EXPECT(OBDA_IL_UNSUPPORTED_PROFILE, eval("LOCK"));
    p.actions[OBDA_CMD_LOCK].preconditions = 0x100u; /* unknown bit in a defined action */
    p.actions[OBDA_CMD_LOCK].defined = true;
    EXPECT(OBDA_IL_PROFILE_INVALID, eval("LOCK"));
    p = obda_fixture_profile;
    p.caps = 0x80u;
    EXPECT(OBDA_IL_PROFILE_INVALID, eval("LOCK"));
    prof = NULL;
    for (size_t i = 0; i < sizeof k_actuating / sizeof k_actuating[0]; i++) {
        EXPECT(OBDA_IL_UNSUPPORTED_PROFILE, eval(k_actuating[i]));
    }
}

static void test_engine_commands_need_the_remote_start_module(void)
{
    cfg.remote_start_module_present = false;
    EXPECT(OBDA_IL_NO_REMOTE_START_MODULE, eval("ENGINE_START"));
    EXPECT(OBDA_IL_NO_REMOTE_START_MODULE, eval("ENGINE_STOP"));
    EXPECT(OBDA_IL_ALLOW, eval("LOCK"));
}

static void test_power_cutoff_blocks_actuation(void)
{
    veh.power_state = OBDA_POWER_CUTOFF;
    EXPECT(OBDA_IL_POWER_CUTOFF, eval("LOCK"));
    EXPECT(OBDA_IL_POWER_CUTOFF, eval("ENGINE_START"));
    veh.power_state = (obda_power_state_t)99;
    EXPECT(OBDA_IL_POWER_CUTOFF, eval("LOCK"));
    veh.power_state = OBDA_POWER_LOW_BATT;
    EXPECT(OBDA_IL_ALLOW, eval("LOCK"));
    veh.power_state = OBDA_POWER_DRIVING;
    EXPECT(OBDA_IL_ALLOW, eval("LOCK"));
}

/* ---- speed ---- */

static void test_speed_from_the_car(void)
{
    veh.gnss_speed.valid = false;
    set_flag(&veh.ignition_on, OBDA_YES);
    EXPECT(OBDA_IL_ALLOW, eval("LOCK"));
    veh.vehicle_speed.kmh_x10 = 1u;
    EXPECT(OBDA_IL_SPEED_NOT_ZERO, eval("LOCK"));
    veh.vehicle_speed.kmh_x10 = 0u;
    veh.vehicle_speed.valid = false;
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("LOCK"));
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("MIRROR_UNFOLD"));
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("UNLOCK"));
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("ENGINE_START"));
}

static void test_speed_age_boundaries(void)
{
    veh.gnss_speed.valid = false;
    veh.vehicle_speed.at_ms = now - cfg.speed_max_age_ms;
    EXPECT(OBDA_IL_ALLOW, eval("MIRROR_UNFOLD"));
    veh.vehicle_speed.at_ms = now - cfg.speed_max_age_ms - 1u;
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("MIRROR_UNFOLD"));
    veh.vehicle_speed.at_ms = now + 1u; /* from the future: clock fault */
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("MIRROR_UNFOLD"));
    /* A stale "moving" reading does not veto either; a stale "still" does not confirm. */
    veh.vehicle_speed = (obda_il_speed_t){true, 500u, now - 5000u};
    veh.gnss_speed = (obda_il_speed_t){true, 0u, now};
    EXPECT(OBDA_IL_ALLOW, eval("MIRROR_UNFOLD")); /* GNSS still + ignition off */
}

/* Owner decision 2026-12-24 (G1): LOCK needs no GNSS with the ignition a fresh "off". */
static void test_lock_without_gnss_when_ignition_is_off(void)
{
    veh.vehicle_speed.valid = false;
    veh.gnss_speed.valid = false; /* underground garage: no fix */
    EXPECT(OBDA_IL_ALLOW, eval("LOCK"));
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("UNLOCK"));        /* UNLOCK stays strict */
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("MIRROR_UNFOLD")); /* so do the mirrors */
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("ENGINE_START"));  /* and the start */
    set_flag(&veh.ignition_on, OBDA_UNKNOWN);
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("LOCK"));
    veh.ignition_on = (obda_il_flag_t){OBDA_NO, now - cfg.state_max_age_ms - 1u};
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("LOCK"));
    set_flag(&veh.ignition_on, OBDA_YES);
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("LOCK"));
    /* any fresh source that reports motion still refuses */
    set_flag(&veh.ignition_on, OBDA_NO);
    veh.gnss_speed = (obda_il_speed_t){true, 80u, now};
    EXPECT(OBDA_IL_SPEED_NOT_ZERO, eval("LOCK"));
    veh.gnss_speed.valid = false;
    veh.vehicle_speed = (obda_il_speed_t){true, 10u, now};
    EXPECT(OBDA_IL_SPEED_NOT_ZERO, eval("LOCK"));
}

static void test_gnss_speed_counts_only_with_ignition_off(void)
{
    veh.vehicle_speed.valid = false;
    EXPECT(OBDA_IL_ALLOW, eval("LOCK"));
    veh.gnss_speed.kmh_x10 = OBDA_IL_DEFAULT_GNSS_STILL_KMH_X10;
    EXPECT(OBDA_IL_ALLOW, eval("LOCK"));
    veh.gnss_speed.kmh_x10 = OBDA_IL_DEFAULT_GNSS_STILL_KMH_X10 + 1u;
    EXPECT(OBDA_IL_SPEED_NOT_ZERO, eval("LOCK"));
    veh.gnss_speed.kmh_x10 = 0u;
    set_flag(&veh.ignition_on, OBDA_YES);
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("LOCK"));
    set_flag(&veh.ignition_on, OBDA_UNKNOWN);
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("LOCK"));
    veh.ignition_on = (obda_il_flag_t){OBDA_NO, now - cfg.state_max_age_ms - 1u};
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("LOCK"));
    veh.ignition_on = (obda_il_flag_t){(obda_tristate_t)7, now}; /* garbage value = unknown */
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("LOCK"));
}

static void test_any_fresh_source_reporting_motion_denies(void)
{
    veh.gnss_speed.kmh_x10 = 200u; /* car says 0, GNSS says 20 km/h */
    EXPECT(OBDA_IL_SPEED_NOT_ZERO, eval("LOCK"));
    EXPECT(OBDA_IL_SPEED_NOT_ZERO, eval("ENGINE_START"));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_SPEED_STATE_MOVING, obda_il_speed_state(&veh, &cfg, now));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_SPEED_STATE_UNKNOWN, obda_il_speed_state(NULL, &cfg, now));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_SPEED_STATE_UNKNOWN, obda_il_speed_state(&veh, NULL, now));
}

/* ---- UNLOCK: engine off for 60 s or ignition off ---- */

static void test_unlock_engine_and_ignition_rules(void)
{
    /* Ignition off: allowed even without the engine-off time. */
    veh.engine_off_since_valid = false;
    EXPECT(OBDA_IL_ALLOW, eval("UNLOCK"));

    /* Ignition on: the engine must have been off for 60 s. */
    set_flag(&veh.ignition_on, OBDA_YES);
    EXPECT(OBDA_IL_ENGINE_STATE_UNKNOWN, eval("UNLOCK"));
    veh.engine_off_since_valid = true;
    veh.engine_off_since_ms = now - 60000u;
    EXPECT(OBDA_IL_ALLOW, eval("UNLOCK"));
    veh.engine_off_since_ms = now - 59999u;
    EXPECT(OBDA_IL_ENGINE_OFF_TOO_RECENT, eval("UNLOCK"));
    veh.engine_off_since_ms = now + 1u;
    EXPECT(OBDA_IL_ENGINE_STATE_UNKNOWN, eval("UNLOCK"));
    veh.engine_off_since_ms = now - 60000u;
    set_flag(&veh.engine_running, OBDA_UNKNOWN);
    EXPECT(OBDA_IL_ENGINE_STATE_UNKNOWN, eval("UNLOCK"));
    veh.engine_running = (obda_il_flag_t){OBDA_NO, now - cfg.state_max_age_ms - 1u};
    EXPECT(OBDA_IL_ENGINE_STATE_UNKNOWN, eval("UNLOCK"));

    /* Ignition unknown: same as on. */
    set_flag(&veh.engine_running, OBDA_NO);
    set_flag(&veh.ignition_on, OBDA_UNKNOWN);
    EXPECT(OBDA_IL_ALLOW, eval("UNLOCK"));

    /* A running engine always denies, even with the ignition reading off. */
    set_flag(&veh.ignition_on, OBDA_NO);
    set_flag(&veh.engine_running, OBDA_YES);
    EXPECT(OBDA_IL_ENGINE_RUNNING, eval("UNLOCK"));
    /* LOCK has no engine rule. */
    EXPECT(OBDA_IL_ALLOW, eval("LOCK"));
}

/* ---- ENGINE_START conditions ---- */

static void test_start_gear_rule_follows_profile_capability(void)
{
    set_flag(&veh.gear_park, OBDA_NO);
    EXPECT(OBDA_IL_GEAR_NOT_PARK, eval("ENGINE_START"));
    set_flag(&veh.gear_park, OBDA_UNKNOWN);
    EXPECT(OBDA_IL_GEAR_UNKNOWN, eval("ENGINE_START"));
    veh.gear_park = (obda_il_flag_t){OBDA_YES, now - cfg.state_max_age_ms - 1u};
    EXPECT(OBDA_IL_GEAR_UNKNOWN, eval("ENGINE_START"));
    veh.gear_park = (obda_il_flag_t){OBDA_YES, now - cfg.state_max_age_ms};
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));

    /* "P position, if checkable": a profile that cannot read the selector skips the check. */
    obda_profile_t p = obda_fixture_profile;
    p.caps = OBDA_PROFILE_CAP_HOOD;
    prof = &p;
    set_flag(&veh.gear_park, OBDA_UNKNOWN);
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
    /* ... unless the profile declares it, then it must be readable. */
    p.actions[OBDA_CMD_ENGINE_START].preconditions |= OBDA_PRECOND_GEAR_PARK;
    EXPECT(OBDA_IL_GEAR_UNKNOWN, eval("ENGINE_START"));
    /* A profile can add a condition to any command. */
    p.actions[OBDA_CMD_LOCK].preconditions |= OBDA_PRECOND_GEAR_PARK;
    EXPECT(OBDA_IL_GEAR_UNKNOWN, eval("LOCK"));
}

static void test_start_hood_rule_follows_profile_capability(void)
{
    set_flag(&veh.hood_closed, OBDA_NO);
    EXPECT(OBDA_IL_HOOD_OPEN, eval("ENGINE_START"));
    set_flag(&veh.hood_closed, OBDA_UNKNOWN);
    EXPECT(OBDA_IL_HOOD_UNKNOWN, eval("ENGINE_START"));
    veh.hood_closed = (obda_il_flag_t){OBDA_YES, now + 5u};
    EXPECT(OBDA_IL_HOOD_UNKNOWN, eval("ENGINE_START"));
    obda_profile_t p = obda_fixture_profile;
    p.caps = OBDA_PROFILE_CAP_GEAR;
    prof = &p;
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
}

static void test_start_doors(void)
{
    set_flag(&veh.doors_closed, OBDA_NO);
    EXPECT(OBDA_IL_DOORS_OPEN, eval("ENGINE_START"));
    set_flag(&veh.doors_closed, OBDA_UNKNOWN);
    EXPECT(OBDA_IL_DOORS_UNKNOWN, eval("ENGINE_START"));
    veh.doors_closed = (obda_il_flag_t){OBDA_YES, now - cfg.state_max_age_ms - 1u};
    EXPECT(OBDA_IL_DOORS_UNKNOWN, eval("ENGINE_START"));
    /* Doors are not a LOCK condition in the spec. */
    set_flag(&veh.doors_closed, OBDA_NO);
    EXPECT(OBDA_IL_ALLOW, eval("LOCK"));
}

static void test_start_battery_threshold_and_freshness(void)
{
    veh.battery_mv = 12000u;
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
    veh.battery_mv = 11999u;
    EXPECT(OBDA_IL_BATTERY_LOW, eval("ENGINE_START"));
    veh.battery_mv = 12600u;
    veh.battery_valid = false;
    EXPECT(OBDA_IL_BATTERY_UNKNOWN, eval("ENGINE_START"));
    veh.battery_valid = true;
    veh.battery_at_ms = now - cfg.battery_max_age_ms;
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
    veh.battery_at_ms = now - cfg.battery_max_age_ms - 1u;
    EXPECT(OBDA_IL_BATTERY_UNKNOWN, eval("ENGINE_START"));
    veh.battery_at_ms = now;
    veh.battery_mv = OBDA_POWER_SUPPLY_MIN_MV - 1u; /* sensor fault, not a measurement */
    EXPECT(OBDA_IL_BATTERY_UNKNOWN, eval("ENGINE_START"));
    veh.battery_mv = OBDA_POWER_SUPPLY_MAX_MV + 1u;
    EXPECT(OBDA_IL_BATTERY_UNKNOWN, eval("ENGINE_START"));
    /* A stricter config threshold. */
    cfg.start_min_battery_mv = 12400u;
    veh.battery_mv = 12399u;
    EXPECT(OBDA_IL_BATTERY_LOW, eval("ENGINE_START"));
    /* Battery is not a body-command condition. */
    EXPECT(OBDA_IL_ALLOW, eval("LOCK"));
}

static void test_start_garage_acknowledgement(void)
{
    req.garage_ack = OBDA_NO;
    EXPECT(OBDA_IL_GARAGE_ACK_MISSING, eval("ENGINE_START"));
    req.garage_ack = OBDA_UNKNOWN;
    EXPECT(OBDA_IL_GARAGE_ACK_MISSING, eval("ENGINE_START"));
    req.garage_ack = (obda_tristate_t)9;
    EXPECT(OBDA_IL_GARAGE_ACK_MISSING, eval("ENGINE_START"));
}

static void test_start_never_cranks_a_running_or_unknown_engine(void)
{
    set_flag(&veh.engine_running, OBDA_YES);
    EXPECT(OBDA_IL_ENGINE_RUNNING, eval("ENGINE_START"));
    set_flag(&veh.engine_running, OBDA_UNKNOWN);
    EXPECT(OBDA_IL_ENGINE_STATE_UNKNOWN, eval("ENGINE_START"));
    veh.engine_running = (obda_il_flag_t){OBDA_NO, now - cfg.state_max_age_ms - 1u};
    EXPECT(OBDA_IL_ENGINE_STATE_UNKNOWN, eval("ENGINE_START"));
    /* An open session also means running, whatever the engine flag says. */
    at(now);
    record("ENGINE_START", false);
    now += 2u * 60u * MIN_MS;
    good_vehicle();
    EXPECT(OBDA_IL_ENGINE_RUNNING, eval("ENGINE_START"));
}

/* ---- ENGINE_STOP ---- */

static void test_stop_only_after_our_own_start_and_at_standstill(void)
{
    set_flag(&veh.engine_running, OBDA_YES);
    EXPECT(OBDA_IL_NOT_REMOTE_STARTED, eval("ENGINE_STOP"));
    record("ENGINE_START", false);
    set_flag(&veh.ignition_on, OBDA_YES);
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_STOP")); /* immediately: no cooldown on a stop */
    veh.vehicle_speed.kmh_x10 = 50u;
    EXPECT(OBDA_IL_SPEED_NOT_ZERO, eval("ENGINE_STOP"));
    veh.vehicle_speed.valid = false; /* ignition on: GNSS alone is not enough */
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("ENGINE_STOP"));
    veh.vehicle_speed = (obda_il_speed_t){true, 0u, now};
    record("ENGINE_STOP", false);
    /* finding B: a stop that may not have taken keeps the session open */
    TEST_ASSERT_TRUE(hist.remote_active);
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_STOP"));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_STOPPING, obda_il_remote_tick(&hist, &veh, &cfg, now));
    stop_and_engine_off();
    EXPECT(OBDA_IL_NOT_REMOTE_STARTED, eval("ENGINE_STOP"));
}

/* Finding A (owner decision 2026-12-24): ignition on, the engine running, no car speed. Our own
 * session still stops on GNSS still + no brake press since the start; START and UNLOCK do not
 * take that proof. */
static void test_stop_own_session_with_ignition_on_and_no_car_speed(void)
{
    record("ENGINE_START", false);
    uint64_t start = now;
    now += MIN_MS;
    good_vehicle();
    veh.sources = OBDA_IL_SRC_GNSS | OBDA_IL_SRC_BRAKE;
    veh.vehicle_speed.valid = false;
    set_flag(&veh.ignition_on, OBDA_YES);
    set_flag(&veh.engine_running, OBDA_YES);
    set_flag(&veh.brake_pressed, OBDA_NO);
    TEST_ASSERT_EQUAL_INT(OBDA_IL_SPEED_STATE_UNKNOWN, obda_il_speed_state(&veh, &cfg, now));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_SPEED_STATE_STILL, obda_il_own_still(&veh, &cfg, start, now));
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_STOP"));
    /* the brake input not fresh, or no reading at all: no proof */
    veh.brake_pressed = (obda_il_flag_t){OBDA_NO, now - cfg.state_max_age_ms - 1u};
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("ENGINE_STOP"));
    veh.brake_pressed = (obda_il_flag_t){OBDA_UNKNOWN, 0u};
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("ENGINE_STOP"));
    set_flag(&veh.brake_pressed, OBDA_NO);
    /* a press since the start (latched between two samples) ends the proof */
    veh.brake_press_seen = true;
    veh.brake_press_ms = start + 5000u;
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("ENGINE_STOP"));
    TEST_ASSERT_TRUE(obda_il_brake_pressed_since(&veh, &cfg, start, now));
    veh.brake_press_ms = start - 1u; /* before the start: fine */
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_STOP"));
    set_flag(&veh.brake_pressed, OBDA_YES); /* pressed right now */
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("ENGINE_STOP"));
    set_flag(&veh.brake_pressed, OBDA_NO);
    /* GNSS stale, or moving */
    veh.gnss_speed = (obda_il_speed_t){true, 0u, now - cfg.speed_max_age_ms - 1u};
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("ENGINE_STOP"));
    veh.gnss_speed = (obda_il_speed_t){true, OBDA_IL_DEFAULT_GNSS_STILL_KMH_X10 + 1u, now};
    EXPECT(OBDA_IL_SPEED_NOT_ZERO, eval("ENGINE_STOP"));
    veh.gnss_speed = (obda_il_speed_t){true, 0u, now};
    /* UNLOCK keeps the strict rule (G2 needs a strict standstill) */
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("UNLOCK"));
    TEST_ASSERT_TRUE(obda_il_brake_pressed_since(NULL, &cfg, start, now));
}

/* G2 (owner decision 2026-12-24): UNLOCK while our own remote-started engine runs, inside our
 * session, at a strict standstill. */
static void test_unlock_while_our_own_engine_runs(void)
{
    set_flag(&veh.ignition_on, OBDA_YES);
    set_flag(&veh.engine_running, OBDA_YES);
    EXPECT(OBDA_IL_ENGINE_RUNNING, eval("UNLOCK")); /* not ours */
    record("ENGINE_START", false);
    EXPECT(OBDA_IL_ENGINE_RUNNING, eval("UNLOCK")); /* ours, but never read running yet */
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_RUNNING, obda_il_remote_tick(&hist, &veh, &cfg, now));
    TEST_ASSERT_TRUE(hist.remote_confirmed);
    EXPECT(OBDA_IL_ALLOW, eval("UNLOCK"));
    veh.vehicle_speed.valid = false; /* strict standstill only */
    EXPECT(OBDA_IL_SPEED_UNKNOWN, eval("UNLOCK"));
    veh.vehicle_speed = (obda_il_speed_t){true, 0u, now};
    hist.remote_active = false; /* the session ended (a driver took over) */
    EXPECT(OBDA_IL_ENGINE_RUNNING, eval("UNLOCK"));
}

/* A start is refused when, once the engine runs, nothing could confirm standstill. */
static void test_start_needs_a_way_to_confirm_standstill_later(void)
{
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
    veh.sources = OBDA_IL_SRC_GNSS;
    EXPECT(OBDA_IL_STANDSTILL_UNPROVABLE, eval("ENGINE_START"));
    veh.sources = OBDA_IL_SRC_BRAKE;
    EXPECT(OBDA_IL_STANDSTILL_UNPROVABLE, eval("ENGINE_START"));
    veh.sources = 0u;
    EXPECT(OBDA_IL_STANDSTILL_UNPROVABLE, eval("ENGINE_START"));
    EXPECT(OBDA_IL_ALLOW, eval("LOCK")); /* nothing else needs it */
    veh.sources = OBDA_IL_SRC_GNSS | OBDA_IL_SRC_BRAKE;
    set_flag(&veh.brake_pressed, OBDA_NO);
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
    /* with a brake input it must read a fresh "not pressed" */
    set_flag(&veh.brake_pressed, OBDA_YES);
    EXPECT(OBDA_IL_BRAKE_PRESSED, eval("ENGINE_START"));
    veh.brake_pressed = (obda_il_flag_t){OBDA_NO, now - cfg.state_max_age_ms - 1u};
    EXPECT(OBDA_IL_BRAKE_UNKNOWN, eval("ENGINE_START"));
    veh.sources = OBDA_IL_SRC_CAR_SPEED; /* no brake input: nothing to read */
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
}

/* A hood read open refuses the start even when the profile cannot read the hood (wired pin). */
static void test_start_refused_with_hood_read_open_without_capability(void)
{
    prof = NULL;
    cfg.start_module = (obda_sm_spec_t){0};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_sm_spec_default(OBDA_SM_DIRECTED, &cfg.start_module));
    veh.hood_closed = (obda_il_flag_t){OBDA_UNKNOWN, 0u};
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
    set_flag(&veh.hood_closed, OBDA_NO);
    EXPECT(OBDA_IL_HOOD_OPEN, eval("ENGINE_START"));
}

/* ---- re-check while a sequence runs (finding C) ---- */

static obda_il_reason_t cont(const char *name, uint64_t since)
{
    return obda_il_continue(cmd(name), &veh, &cfg, prof, since, now);
}

static void test_continue_rechecks_the_changing_conditions(void)
{
    uint64_t since = now;
    veh.sources = OBDA_IL_SRC_GNSS | OBDA_IL_SRC_BRAKE;
    set_flag(&veh.brake_pressed, OBDA_NO);
    EXPECT(OBDA_IL_ALLOW, cont("ENGINE_START", since));
    /* our own ignition is on now, no car speed: GNSS still + no brake is enough to go on */
    veh.vehicle_speed.valid = false;
    set_flag(&veh.ignition_on, OBDA_YES);
    EXPECT(OBDA_IL_ALLOW, cont("ENGINE_START", since));
    set_flag(&veh.brake_pressed, OBDA_YES);
    EXPECT(OBDA_IL_SPEED_UNKNOWN, cont("ENGINE_START", since)); /* also no standstill proof */
    veh.vehicle_speed = (obda_il_speed_t){true, 0u, now};
    EXPECT(OBDA_IL_BRAKE_PRESSED, cont("ENGINE_START", since));
    set_flag(&veh.brake_pressed, OBDA_NO);
    veh.brake_press_seen = true;
    veh.brake_press_ms = since + 1u; /* short press between two samples */
    EXPECT(OBDA_IL_BRAKE_PRESSED, cont("ENGINE_START", since));
    veh.brake_press_seen = false;
    set_flag(&veh.doors_closed, OBDA_NO);
    EXPECT(OBDA_IL_DOORS_OPEN, cont("ENGINE_START", since));
    set_flag(&veh.doors_closed, OBDA_UNKNOWN);
    EXPECT(OBDA_IL_DOORS_UNKNOWN, cont("ENGINE_START", since));
    set_flag(&veh.doors_closed, OBDA_YES);
    set_flag(&veh.hood_closed, OBDA_NO);
    EXPECT(OBDA_IL_HOOD_OPEN, cont("ENGINE_START", since));
    set_flag(&veh.hood_closed, OBDA_YES);
    set_flag(&veh.gear_park, OBDA_NO);
    EXPECT(OBDA_IL_GEAR_NOT_PARK, cont("ENGINE_START", since));
    set_flag(&veh.gear_park, OBDA_YES);
    veh.gnss_speed = (obda_il_speed_t){true, 200u, now};
    EXPECT(OBDA_IL_SPEED_NOT_ZERO, cont("ENGINE_START", since));
    veh.gnss_speed = (obda_il_speed_t){true, 0u, now};
    /* battery and engine are not re-checked (cranking dips; the engine is meant to start) */
    veh.battery_mv = 9000u;
    set_flag(&veh.engine_running, OBDA_YES);
    EXPECT(OBDA_IL_ALLOW, cont("ENGINE_START", since));
    /* body: speed and what the profile declared */
    good_vehicle();
    EXPECT(OBDA_IL_ALLOW, cont("UNLOCK", since));
    veh.vehicle_speed = (obda_il_speed_t){true, 10u, now};
    EXPECT(OBDA_IL_SPEED_NOT_ZERO, cont("UNLOCK", since));
    veh.vehicle_speed.valid = false;
    set_flag(&veh.ignition_on, OBDA_YES); /* GNSS alone with the ignition on: not for UNLOCK */
    EXPECT(OBDA_IL_SPEED_UNKNOWN, cont("UNLOCK", since));
    EXPECT(OBDA_IL_ALLOW, cont("STATUS", since));
    EXPECT(OBDA_IL_NOT_WHITELISTED, obda_il_continue(NULL, &veh, &cfg, prof, since, now));
    EXPECT(OBDA_IL_INVALID_ARG, obda_il_continue(cmd("LOCK"), NULL, &cfg, prof, since, now));
}

/* ---- cooldowns and start limits ---- */

static void test_class_cooldowns(void)
{
    record("LOCK", false);
    now += cfg.cooldown_ms[OBDA_IL_CLASS_BODY] - 1u;
    good_vehicle();
    EXPECT(OBDA_IL_COOLDOWN, eval("LOCK"));
    EXPECT(OBDA_IL_COOLDOWN, eval("UNLOCK")); /* same class */
    EXPECT(OBDA_IL_ALLOW, eval("STATUS"));    /* other class */
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
    now += 1u;
    good_vehicle();
    EXPECT(OBDA_IL_ALLOW, eval("LOCK"));

    record("STATUS", false);
    EXPECT(OBDA_IL_COOLDOWN, eval("LOCATE"));
    now += cfg.cooldown_ms[OBDA_IL_CLASS_QUERY];
    EXPECT(OBDA_IL_ALLOW, eval("LOCATE"));
}

static void test_start_cooldown_counts_from_the_last_start(void)
{
    record("ENGINE_START", false);
    now += 1000u;
    set_flag(&veh.engine_running, OBDA_YES);
    stop_and_engine_off();
    good_vehicle();
    EXPECT(OBDA_IL_COOLDOWN, eval("ENGINE_START"));
    now = T0 + cfg.cooldown_ms[OBDA_IL_CLASS_ENGINE] - 1u;
    good_vehicle();
    EXPECT(OBDA_IL_COOLDOWN, eval("ENGINE_START"));
    now += 1u;
    good_vehicle();
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
}

static void start_and_stop(void)
{
    good_vehicle();
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
    record("ENGINE_START", false);
    stop_and_engine_off();
}

static void test_two_starts_in_a_row_need_a_30_minute_wait(void)
{
    start_and_stop();
    at(T0 + 2u * MIN_MS);
    start_and_stop();
    uint64_t second = now;
    at(second + 2u * MIN_MS);
    EXPECT(OBDA_IL_START_STREAK_COOLDOWN, eval("ENGINE_START"));
    at(second + 30u * MIN_MS - 1u);
    EXPECT(OBDA_IL_START_STREAK_COOLDOWN, eval("ENGINE_START"));
    at(second + 30u * MIN_MS);
    start_and_stop(); /* the streak restarts at 1 */
    at(now + 2u * MIN_MS);
    start_and_stop();
    at(now + 2u * MIN_MS);
    EXPECT(OBDA_IL_START_STREAK_COOLDOWN, eval("ENGINE_START"));
}

static void test_starts_far_apart_are_not_a_streak(void)
{
    start_and_stop();
    at(T0 + 30u * MIN_MS);
    start_and_stop();
    at(now + 2u * MIN_MS);
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
    /* A stricter config cooldown also stretches what counts as "in a row". */
    cfg.start_cooldown_ms = 40u * 60000u;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_history_init(&hist, false, 0u));
    at(T0);
    start_and_stop();
    at(T0 + 35u * MIN_MS);
    start_and_stop();
    at(now + 2u * MIN_MS);
    EXPECT(OBDA_IL_START_STREAK_COOLDOWN, eval("ENGINE_START"));
    cfg.start_streak = 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_history_init(&hist, false, 0u));
    at(T0);
    start_and_stop();
    at(T0 + 2u * MIN_MS);
    EXPECT(OBDA_IL_START_STREAK_COOLDOWN, eval("ENGINE_START"));
}

static void test_lost_history_blocks_starts_for_one_cooldown(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_history_init(&hist, true, T0));
    EXPECT(OBDA_IL_START_HISTORY_UNKNOWN, eval("ENGINE_START"));
    EXPECT(OBDA_IL_ALLOW, eval("LOCK"));
    set_flag(&veh.engine_running, OBDA_YES);
    EXPECT(OBDA_IL_NOT_REMOTE_STARTED, eval("ENGINE_STOP")); /* never stop what we did not start */
    at(T0 + 30u * MIN_MS - 1u);
    EXPECT(OBDA_IL_START_HISTORY_UNKNOWN, eval("ENGINE_START"));
    at(T0 + 30u * MIN_MS);
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_il_history_init(NULL, false, 0u));
}

static void scheduled_start_and_stop(void)
{
    good_vehicle();
    req.scheduled = true;
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
    record("ENGINE_START", true);
    stop_and_engine_off();
    req.scheduled = false;
}

static void test_scheduled_starts_at_most_three_a_day(void)
{
    scheduled_start_and_stop();
    at(T0 + 60u * MIN_MS);
    scheduled_start_and_stop();
    at(T0 + 120u * MIN_MS);
    scheduled_start_and_stop();
    at(T0 + 180u * MIN_MS);
    req.scheduled = true;
    EXPECT(OBDA_IL_SCHEDULED_DAILY_LIMIT, eval("ENGINE_START"));
    req.scheduled = false;
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START")); /* a start the user sends now is not scheduled */
    at(T0 + OBDA_IL_DAY_MS - 1u);
    req.scheduled = true;
    EXPECT(OBDA_IL_SCHEDULED_DAILY_LIMIT, eval("ENGINE_START"));
    at(T0 + OBDA_IL_DAY_MS);
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
    /* Stricter config: one a day. */
    cfg.scheduled_per_day = 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_history_init(&hist, false, 0u));
    at(T0);
    scheduled_start_and_stop();
    at(T0 + 60u * MIN_MS);
    req.scheduled = true;
    EXPECT(OBDA_IL_SCHEDULED_DAILY_LIMIT, eval("ENGINE_START"));
}

static void test_history_record_rejects_bad_input(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_il_history_record(NULL, &cfg, cmd("LOCK"), false, now));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_il_history_record(&hist, NULL, cmd("LOCK"), false, now));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_il_history_record(&hist, &cfg, NULL, false, now));
    obda_cmd_def_t copy = *cmd("LOCK");
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_il_history_record(&hist, &cfg, &copy, false, now));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_il_history_record(&hist, &cfg, cmd("LOCK"), true, now));
    record("LOCK", false);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_il_history_record(&hist, &cfg, cmd("STATUS"), false, now - 1u));
}

/* ---- remote-start session ---- */

static void running_engine(void)
{
    good_vehicle();
    set_flag(&veh.ignition_on, OBDA_YES);
    set_flag(&veh.engine_running, OBDA_YES);
}

static void test_remote_session_runtime_limit(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_IDLE, obda_il_remote_tick(&hist, &veh, &cfg, now));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_IDLE, obda_il_remote_tick(NULL, &veh, &cfg, now));
    record("ENGINE_START", false);
    uint64_t start = now;
    now = start + 15u * MIN_MS - 1u;
    running_engine();
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_RUNNING, obda_il_remote_tick(&hist, &veh, &cfg, now));
    now = start + 15u * MIN_MS;
    running_engine();
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_STOP_NOW, obda_il_remote_tick(&hist, &veh, &cfg, now));
    TEST_ASSERT_TRUE(hist.remote_active); /* the caller stops, then records ENGINE_STOP */
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_STOP"));
    record("ENGINE_STOP", false);
    /* finding B: the stop may not have taken; give it OBDA_IL_STOP_RETRY_MS, then try again */
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_STOPPING, obda_il_remote_tick(&hist, &veh, &cfg, now));
    now += OBDA_IL_STOP_RETRY_MS - 1u;
    running_engine();
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_STOPPING, obda_il_remote_tick(&hist, &veh, &cfg, now));
    now += 1u;
    running_engine();
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_STOP_NOW, obda_il_remote_tick(&hist, &veh, &cfg, now));
    record("ENGINE_STOP", false);
    good_vehicle(); /* engine reads off: closed */
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_ENDED_ENGINE_OFF, obda_il_remote_tick(&hist, &veh, &cfg, now));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_IDLE, obda_il_remote_tick(&hist, &veh, &cfg, now));

    /* A shorter configured runtime. */
    cfg.max_runtime_ms = 10u * 60000u;
    at(start + 60u * MIN_MS);
    record("ENGINE_START", false);
    now += 10u * MIN_MS;
    running_engine();
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_STOP_NOW, obda_il_remote_tick(&hist, &veh, &cfg, now));
}

static void test_remote_session_never_stops_without_confirmed_standstill(void)
{
    record("ENGINE_START", false);
    now += 20u * MIN_MS;
    running_engine();
    veh.vehicle_speed.valid = false;
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_OVERDUE_UNSAFE, obda_il_remote_tick(&hist, &veh, &cfg, now));
    TEST_ASSERT_TRUE(hist.remote_active);
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_OVERDUE_UNSAFE, obda_il_remote_tick(&hist, NULL, &cfg, now));
    TEST_ASSERT_TRUE(hist.remote_active);
    running_engine();
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_STOP_NOW, obda_il_remote_tick(&hist, &veh, &cfg, now));
}

static void test_remote_session_ends_when_driven_or_engine_off(void)
{
    record("ENGINE_START", false);
    now += MIN_MS;
    running_engine();
    veh.vehicle_speed.kmh_x10 = 30u;
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_ENDED_DRIVEN, obda_il_remote_tick(&hist, &veh, &cfg, now));
    TEST_ASSERT_FALSE(hist.remote_active);
    veh.vehicle_speed.kmh_x10 = 0u;
    EXPECT(OBDA_IL_NOT_REMOTE_STARTED, eval("ENGINE_STOP")); /* a driver has the car now */

    at(now + 60u * MIN_MS);
    record("ENGINE_START", false);
    now += MIN_MS;
    good_vehicle(); /* engine reads off */
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_ENDED_ENGINE_OFF, obda_il_remote_tick(&hist, &veh, &cfg, now));
    TEST_ASSERT_FALSE(hist.remote_active);
}

static void test_remote_session_start_in_the_future_counts_as_overdue(void)
{
    record("ENGINE_START", false);
    hist.remote_started_ms = now + 5u * MIN_MS; /* corrupted stamp */
    running_engine();
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_STOP_NOW, obda_il_remote_tick(&hist, &veh, &cfg, now));
    /* a stop attempt stamped in the future does not hold the next stop back */
    hist.remote_started_ms = now - 20u * MIN_MS;
    hist.stop_attempted = true;
    hist.stop_attempt_ms = now + MIN_MS;
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_STOP_NOW, obda_il_remote_tick(&hist, &veh, &cfg, now));
}

/* Finding B: a start after a stop that did not take is still refused (the session is open). */
static void test_session_stays_open_until_the_engine_reads_off(void)
{
    record("ENGINE_START", false);
    now += MIN_MS;
    running_engine();
    record("ENGINE_STOP", false); /* the stop plan failed: the engine still runs */
    now += cfg.cooldown_ms[OBDA_IL_CLASS_ENGINE];
    running_engine();
    EXPECT(OBDA_IL_ENGINE_RUNNING, eval("ENGINE_START"));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_RUNNING, obda_il_remote_tick(&hist, &veh, &cfg, now));
    /* the 15 min auto-stop still comes */
    now = hist.remote_started_ms + cfg.max_runtime_ms;
    running_engine();
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_STOP_NOW, obda_il_remote_tick(&hist, &veh, &cfg, now));
    /* engine read off without any stop (the driver used the key): closed too */
    good_vehicle();
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_ENDED_ENGINE_OFF, obda_il_remote_tick(&hist, &veh, &cfg, now));
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_default_config_is_valid_and_matches_spec);
    RUN_TEST(test_config_looser_than_spec_is_rejected);
    RUN_TEST(test_null_arguments_and_foreign_commands);
    RUN_TEST(test_reason_names_categories_and_sms_status);
    RUN_TEST(test_command_classes);
    RUN_TEST(test_all_conditions_met_allows);
    RUN_TEST(test_zero_initialised_vehicle_denies_every_actuating_command);
    RUN_TEST(test_status_and_locate_need_no_vehicle_interlock);
    RUN_TEST(test_unsupported_profile_actions);
    RUN_TEST(test_engine_commands_need_the_remote_start_module);
    RUN_TEST(test_power_cutoff_blocks_actuation);
    RUN_TEST(test_speed_from_the_car);
    RUN_TEST(test_speed_age_boundaries);
    RUN_TEST(test_lock_without_gnss_when_ignition_is_off);
    RUN_TEST(test_gnss_speed_counts_only_with_ignition_off);
    RUN_TEST(test_any_fresh_source_reporting_motion_denies);
    RUN_TEST(test_unlock_engine_and_ignition_rules);
    RUN_TEST(test_start_gear_rule_follows_profile_capability);
    RUN_TEST(test_start_hood_rule_follows_profile_capability);
    RUN_TEST(test_start_doors);
    RUN_TEST(test_start_battery_threshold_and_freshness);
    RUN_TEST(test_start_garage_acknowledgement);
    RUN_TEST(test_start_never_cranks_a_running_or_unknown_engine);
    RUN_TEST(test_stop_only_after_our_own_start_and_at_standstill);
    RUN_TEST(test_stop_own_session_with_ignition_on_and_no_car_speed);
    RUN_TEST(test_unlock_while_our_own_engine_runs);
    RUN_TEST(test_start_needs_a_way_to_confirm_standstill_later);
    RUN_TEST(test_start_refused_with_hood_read_open_without_capability);
    RUN_TEST(test_continue_rechecks_the_changing_conditions);
    RUN_TEST(test_class_cooldowns);
    RUN_TEST(test_start_cooldown_counts_from_the_last_start);
    RUN_TEST(test_two_starts_in_a_row_need_a_30_minute_wait);
    RUN_TEST(test_starts_far_apart_are_not_a_streak);
    RUN_TEST(test_lost_history_blocks_starts_for_one_cooldown);
    RUN_TEST(test_scheduled_starts_at_most_three_a_day);
    RUN_TEST(test_history_record_rejects_bad_input);
    RUN_TEST(test_remote_session_runtime_limit);
    RUN_TEST(test_remote_session_never_stops_without_confirmed_standstill);
    RUN_TEST(test_remote_session_ends_when_driven_or_engine_off);
    RUN_TEST(test_remote_session_start_in_the_future_counts_as_overdue);
    RUN_TEST(test_session_stays_open_until_the_engine_reads_off);
    return UNITY_END();
}
