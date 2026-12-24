/* Host tests for the remote-start module path (obda_startmod*.h, module plans, interlock). */
#include <string.h>

#include "obda_cmd_plan.h"
#include "obda_interlock.h"
#include "obda_startmod.h"
#include "obda_startmod_exec.h"
#include "profile_fixture.h"
#include "unity.h"

#define T0 1000000000ull
#define MIN_MS 60000ull

static obda_il_config_t cfg;
static obda_il_history_t hist;
static obda_il_vehicle_t veh;
static obda_il_request_t req;
static const obda_profile_t *prof;
static uint64_t now;

#define EXPECT(reason, actual) TEST_ASSERT_EQUAL_STRING(obda_il_reason_name(reason), obda_il_reason_name(actual))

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

/* Parked car, engine off, every condition met; no gear/hood reading (no-OBD car). */
static void good_vehicle(void)
{
    memset(&veh, 0, sizeof veh);
    veh.vehicle_speed = (obda_il_speed_t){false, 0u, 0u};
    veh.gnss_speed = (obda_il_speed_t){true, 0u, now};
    set_flag(&veh.ignition_on, OBDA_NO);
    set_flag(&veh.engine_running, OBDA_NO);
    veh.engine_off_since_valid = true;
    veh.engine_off_since_ms = now - 10u * MIN_MS;
    set_flag(&veh.doors_closed, OBDA_YES);
    veh.battery_valid = true;
    veh.battery_mv = 12600u;
    veh.battery_at_ms = now;
    veh.power_state = OBDA_POWER_STANDBY;
    veh.sources = OBDA_IL_SRC_GNSS | OBDA_IL_SRC_BRAKE; /* no OBD: GNSS and a wired brake switch */
    set_flag(&veh.brake_pressed, OBDA_NO);
}

static void at(uint64_t t)
{
    now = t;
    good_vehicle();
}

static void module(obda_sm_kind_t kind, obda_il_transmission_t trans)
{
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_sm_spec_default(kind, &cfg.start_module));
    cfg.transmission = trans;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_config_check(&cfg));
}

void setUp(void)
{
    obda_il_config_default(&cfg);
    cfg.remote_start_module_present = true;
    module(OBDA_SM_DIRECTED, OBDA_IL_TRANS_AUTOMATIC);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_history_init(&hist, false, 0u));
    prof = NULL; /* no OBD / no profile */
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

static obda_il_reason_t gate(const char *name, obda_cmd_plan_t *plan)
{
    req.cmd = cmd(name);
    const obda_il_input_t in = {&req, &veh, &cfg, prof, &hist, now};
    return obda_cmd_gate(&in, plan);
}

/* ---- spec ---- */

static void test_spec_defaults_are_valid_and_none_is_default(void)
{
    obda_il_config_t d;
    obda_il_config_default(&d);
    TEST_ASSERT_EQUAL_INT(OBDA_SM_NONE, d.start_module.kind);
    TEST_ASSERT_EQUAL_INT(OBDA_IL_TRANS_UNKNOWN, d.transmission);
    for (int k = 0; k < (int)OBDA_SM_KIND_COUNT; k++) {
        obda_sm_spec_t s;
        TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_sm_spec_default((obda_sm_kind_t)k, &s));
        TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_sm_spec_check(&s));
    }
    obda_sm_spec_t s;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_sm_spec_default(OBDA_SM_COMPUSTAR, &s));
    TEST_ASSERT_EQUAL_UINT8(3u, s.start_pulses);
    TEST_ASSERT_FALSE(s.supports_manual);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sm_spec_default(OBDA_SM_KIND_COUNT, &s));
    TEST_ASSERT_EQUAL_STRING("DIRECTED", obda_sm_kind_name(OBDA_SM_DIRECTED));
    TEST_ASSERT_EQUAL_STRING("INVALID", obda_sm_kind_name(OBDA_SM_KIND_COUNT));
}

static void test_spec_out_of_limits_is_rejected(void)
{
    obda_sm_spec_t s;
    obda_sm_spec_default(OBDA_SM_DIRECTED, &s);
    s.start_pulses = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sm_spec_check(&s));
    obda_sm_spec_default(OBDA_SM_DIRECTED, &s);
    s.stop_pulses = OBDA_SM_MAX_PULSES + 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sm_spec_check(&s));
    obda_sm_spec_default(OBDA_SM_DIRECTED, &s);
    s.pulse_ms = OBDA_SM_PULSE_MAX_MS + 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sm_spec_check(&s));
    obda_sm_spec_default(OBDA_SM_DIRECTED, &s);
    s.gap_ms = OBDA_SM_GAP_MIN_MS - 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sm_spec_check(&s));
    obda_sm_spec_default(OBDA_SM_DIRECTED, &s);
    s.confirm_ms = OBDA_SM_CONFIRM_MAX_MS + 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sm_spec_check(&s));
    /* the config check refuses a bad spec, an unknown gearbox value too */
    cfg.start_module.pulse_ms = 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_il_config_check(&cfg));
    module(OBDA_SM_DIRECTED, OBDA_IL_TRANS_AUTOMATIC);
    cfg.transmission = (obda_il_transmission_t)7;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_il_config_check(&cfg));
}

/* ---- manual reservation ---- */

static obda_mt_inputs_t mt_in(obda_tristate_t engine, obda_tristate_t doors)
{
    obda_mt_inputs_t in = {engine, OBDA_YES, doors, OBDA_UNKNOWN, false, OBDA_YES};
    return in;
}

static void reserve(obda_mt_resv_t *r)
{
    obda_mt_inputs_t in = mt_in(OBDA_YES, OBDA_NO); /* engine running, driver's door open */
    TEST_ASSERT_EQUAL_INT(OBDA_MT_EXITING, obda_mt_update(r, &in, T0 + 1000u));
    in = mt_in(OBDA_YES, OBDA_YES); /* door closed */
    TEST_ASSERT_EQUAL_INT(OBDA_MT_RESERVED, obda_mt_update(r, &in, T0 + 5000u));
}

static void test_mt_reservation_procedure(void)
{
    obda_mt_resv_t r;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_mt_init(&r, 0u, T0));
    TEST_ASSERT_EQUAL_INT(OBDA_MT_IDLE, r.state);
    /* engine off, doors closed: nothing */
    obda_mt_inputs_t in = mt_in(OBDA_NO, OBDA_YES);
    TEST_ASSERT_EQUAL_INT(OBDA_MT_IDLE, obda_mt_update(&r, &in, T0 + 100u));
    reserve(&r);
    TEST_ASSERT_TRUE(obda_mt_reserved(&r));
    /* the module (or the key) stops the engine: still reserved */
    in = mt_in(OBDA_NO, OBDA_YES);
    TEST_ASSERT_EQUAL_INT(OBDA_MT_RESERVED, obda_mt_update(&r, &in, T0 + 10000u));
    /* a door opens: cancelled */
    in = mt_in(OBDA_NO, OBDA_NO);
    TEST_ASSERT_EQUAL_INT(OBDA_MT_IDLE, obda_mt_update(&r, &in, T0 + 20000u));
    TEST_ASSERT_FALSE(obda_mt_reserved(&r));
}

static void test_mt_handbrake_hood_motion_unknown_cancel(void)
{
    obda_mt_resv_t r;
    obda_mt_inputs_t in;
    obda_mt_init(&r, 0u, T0);
    reserve(&r);
    in = mt_in(OBDA_NO, OBDA_YES);
    in.handbrake_on = OBDA_NO;
    TEST_ASSERT_EQUAL_INT(OBDA_MT_IDLE, obda_mt_update(&r, &in, T0 + 6000u));

    obda_mt_init(&r, 0u, T0);
    reserve(&r);
    in = mt_in(OBDA_NO, OBDA_YES);
    in.handbrake_on = OBDA_UNKNOWN;
    TEST_ASSERT_EQUAL_INT(OBDA_MT_IDLE, obda_mt_update(&r, &in, T0 + 6000u));

    obda_mt_init(&r, 0u, T0);
    reserve(&r);
    in = mt_in(OBDA_NO, OBDA_YES);
    in.still = OBDA_UNKNOWN;
    TEST_ASSERT_EQUAL_INT(OBDA_MT_IDLE, obda_mt_update(&r, &in, T0 + 6000u));

    obda_mt_init(&r, 0u, T0);
    reserve(&r);
    in = mt_in(OBDA_NO, OBDA_YES);
    in.doors_closed = OBDA_UNKNOWN;
    TEST_ASSERT_EQUAL_INT(OBDA_MT_IDLE, obda_mt_update(&r, &in, T0 + 6000u));

    /* hood: ignored when the car cannot report it, cancels when it can */
    obda_mt_init(&r, 0u, T0);
    reserve(&r);
    in = mt_in(OBDA_NO, OBDA_YES);
    in.hood_readable = true;
    in.hood_closed = OBDA_NO;
    TEST_ASSERT_EQUAL_INT(OBDA_MT_IDLE, obda_mt_update(&r, &in, T0 + 6000u));
}

static void test_mt_exit_window_and_engine_off_while_exiting(void)
{
    obda_mt_resv_t r;
    obda_mt_init(&r, 0u, T0);
    obda_mt_inputs_t in = mt_in(OBDA_YES, OBDA_NO);
    TEST_ASSERT_EQUAL_INT(OBDA_MT_EXITING, obda_mt_update(&r, &in, T0));
    /* the driver takes longer than the window: back to idle */
    TEST_ASSERT_EQUAL_INT(OBDA_MT_IDLE, obda_mt_update(&r, &in, T0 + OBDA_MT_DEFAULT_EXIT_WINDOW_MS + 1u));
    /* engine stops before the doors close: no reservation (the car may be left in gear) */
    obda_mt_init(&r, 0u, T0);
    TEST_ASSERT_EQUAL_INT(OBDA_MT_EXITING, obda_mt_update(&r, &in, T0));
    in = mt_in(OBDA_NO, OBDA_NO);
    TEST_ASSERT_EQUAL_INT(OBDA_MT_IDLE, obda_mt_update(&r, &in, T0 + 1000u));
    in = mt_in(OBDA_NO, OBDA_YES);
    TEST_ASSERT_EQUAL_INT(OBDA_MT_IDLE, obda_mt_update(&r, &in, T0 + 2000u));
    /* NULL, a clock that goes back, a too long window */
    TEST_ASSERT_EQUAL_INT(OBDA_MT_IDLE, obda_mt_update(&r, NULL, T0));
    obda_mt_init(&r, 0u, T0);
    reserve(&r);
    in = mt_in(OBDA_NO, OBDA_YES);
    TEST_ASSERT_EQUAL_INT(OBDA_MT_IDLE, obda_mt_update(&r, &in, T0 - 1u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_mt_init(&r, OBDA_MT_EXIT_WINDOW_MAX_MS + 1u, T0));
    obda_mt_init(&r, 0u, T0);
    reserve(&r);
    obda_mt_cancel(&r, T0 + 6000u);
    TEST_ASSERT_FALSE(obda_mt_reserved(&r));
}

/* ---- interlock and plan, automatic ---- */

static void test_module_path_starts_a_car_without_profile(void)
{
    obda_cmd_plan_t plan;
    EXPECT(OBDA_IL_ALLOW, gate("ENGINE_START", &plan));
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_MODULE_PULSES, plan.kind);
    TEST_ASSERT_EQUAL_UINT8(1u, plan.pulses.count);
    TEST_ASSERT_TRUE(plan.pulses.active_low);
    TEST_ASSERT_EQUAL_UINT8(0u, plan.step_count);
    TEST_ASSERT_FALSE(plan.has_wake);
    /* Compustar: its 3 pulses */
    module(OBDA_SM_COMPUSTAR, OBDA_IL_TRANS_AUTOMATIC);
    EXPECT(OBDA_IL_ALLOW, gate("ENGINE_START", &plan));
    TEST_ASSERT_EQUAL_UINT8(3u, plan.pulses.count);
    /* other commands still need a verified profile action */
    EXPECT(OBDA_IL_UNSUPPORTED_PROFILE, eval("LOCK"));
}

static void test_module_path_keeps_the_usual_conditions(void)
{
    veh.gnss_speed.kmh_x10 = 120u;
    EXPECT(OBDA_IL_SPEED_NOT_ZERO, eval("ENGINE_START"));
    at(T0);
    veh.gnss_speed.valid = false; /* speed unknown */
    TEST_ASSERT_NOT_EQUAL(OBDA_IL_ALLOW, eval("ENGINE_START"));
    at(T0);
    set_flag(&veh.doors_closed, OBDA_NO);
    EXPECT(OBDA_IL_DOORS_OPEN, eval("ENGINE_START"));
    at(T0);
    veh.battery_mv = 11500u;
    TEST_ASSERT_NOT_EQUAL(OBDA_IL_ALLOW, eval("ENGINE_START"));
    at(T0);
    cfg.remote_start_module_present = false;
    EXPECT(OBDA_IL_NO_REMOTE_START_MODULE, eval("ENGINE_START"));
}

static void test_no_start_pulse_when_engine_running_or_unknown(void)
{
    obda_cmd_plan_t plan;
    set_flag(&veh.engine_running, OBDA_YES);
    EXPECT(OBDA_IL_ENGINE_RUNNING, gate("ENGINE_START", &plan));
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_NONE, plan.kind);
    /* the plan builder checks it again even when called alone (watchdog path) */
    EXPECT(OBDA_IL_ENGINE_RUNNING, obda_cmd_plan_build(cmd("ENGINE_START"), NULL, &veh, &cfg, now, &plan));
    at(T0);
    veh.engine_running.at_ms = now - cfg.state_max_age_ms - 1u; /* stale */
    EXPECT(OBDA_IL_ENGINE_STATE_UNKNOWN, obda_cmd_plan_build(cmd("ENGINE_START"), NULL, &veh, &cfg, now, &plan));
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_NONE, plan.kind);
}

static void test_no_stop_pulse_when_engine_off_on_a_toggling_input(void)
{
    obda_cmd_plan_t plan;
    /* GENERIC_PULSE has no status input: the engine reading decides */
    module(OBDA_SM_GENERIC_PULSE, OBDA_IL_TRANS_AUTOMATIC);
    TEST_ASSERT_TRUE(cfg.start_module.same_input_toggles);
    TEST_ASSERT_FALSE(cfg.start_module.has_status_input);
    EXPECT(OBDA_IL_ALLOW, obda_il_history_record(&hist, &cfg, cmd("ENGINE_START"), false, now) == OBDA_OK
                              ? OBDA_IL_ALLOW
                              : OBDA_IL_INVALID_ARG);
    /* engine reads off: the stop pulse would start it */
    EXPECT(OBDA_IL_ENGINE_NOT_RUNNING, obda_cmd_plan_build(cmd("ENGINE_STOP"), NULL, &veh, &cfg, now, &plan));
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_NONE, plan.kind);
    veh.engine_running.value = OBDA_UNKNOWN;
    EXPECT(OBDA_IL_ENGINE_STATE_UNKNOWN, obda_cmd_plan_build(cmd("ENGINE_STOP"), NULL, &veh, &cfg, now, &plan));
    set_flag(&veh.engine_running, OBDA_YES);
    EXPECT(OBDA_IL_ALLOW, obda_cmd_plan_build(cmd("ENGINE_STOP"), NULL, &veh, &cfg, now, &plan));
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_MODULE_PULSES, plan.kind);
}

/* Finding D: with a status input, that input decides the stop pulse. The voltage can still read
 * "running" just after the module ended its own run; a toggle pulse then would restart it. */
static void test_status_input_wins_for_the_stop_pulse(void)
{
    obda_cmd_plan_t plan;
    TEST_ASSERT_TRUE(cfg.start_module.has_status_input); /* Directed */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_history_record(&hist, &cfg, cmd("ENGINE_START"), false, now));
    set_flag(&veh.engine_running, OBDA_YES); /* charging voltage */
    set_flag(&veh.module_running, OBDA_NO);  /* the module says it does not run the engine */
    EXPECT(OBDA_IL_ENGINE_NOT_RUNNING, obda_cmd_plan_build(cmd("ENGINE_STOP"), NULL, &veh, &cfg, now, &plan));
    EXPECT(OBDA_IL_ENGINE_NOT_RUNNING, eval("ENGINE_STOP"));
    veh.module_running = (obda_il_flag_t){OBDA_UNKNOWN, 0u};
    EXPECT(OBDA_IL_ENGINE_STATE_UNKNOWN, obda_cmd_plan_build(cmd("ENGINE_STOP"), NULL, &veh, &cfg, now, &plan));
    EXPECT(OBDA_IL_ENGINE_STATE_UNKNOWN, eval("ENGINE_STOP"));
    set_flag(&veh.module_running, OBDA_YES);
    EXPECT(OBDA_IL_ALLOW, obda_cmd_plan_build(cmd("ENGINE_STOP"), NULL, &veh, &cfg, now, &plan));
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_STOP"));
}

/* Finding A + B on a module car without OBD: the ignition is on while the engine runs and there
 * is no car speed. Stop and auto-stop work on GNSS still + no brake since the start; a second
 * toggle pulse waits OBDA_IL_STOP_RETRY_MS; the session closes when the module reads off. */
static void test_module_session_with_ignition_on_and_no_car_speed(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_history_record(&hist, &cfg, cmd("ENGINE_START"), false, now));
    uint64_t start = now;
    at(start + 5000u);
    set_flag(&veh.ignition_on, OBDA_YES);
    set_flag(&veh.engine_running, OBDA_YES);
    set_flag(&veh.module_running, OBDA_YES);
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_RUNNING, obda_il_remote_tick(&hist, &veh, &cfg, now));
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_STOP"));
    /* the stop pulse went out but did not take */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_history_record(&hist, &cfg, cmd("ENGINE_STOP"), false, now));
    TEST_ASSERT_TRUE(hist.remote_active);
    EXPECT(OBDA_IL_COOLDOWN, eval("ENGINE_STOP")); /* never a second toggle right away */
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_STOPPING, obda_il_remote_tick(&hist, &veh, &cfg, now));
    uint64_t attempt = now;
    at(attempt + OBDA_IL_STOP_RETRY_MS);
    set_flag(&veh.ignition_on, OBDA_YES);
    set_flag(&veh.engine_running, OBDA_YES);
    set_flag(&veh.module_running, OBDA_YES);
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_STOP"));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_RUNNING, obda_il_remote_tick(&hist, &veh, &cfg, now));
    /* the 15 min auto-stop fires with the ignition on */
    at(start + cfg.max_runtime_ms);
    set_flag(&veh.ignition_on, OBDA_YES);
    set_flag(&veh.engine_running, OBDA_YES);
    set_flag(&veh.module_running, OBDA_YES);
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_STOP_NOW, obda_il_remote_tick(&hist, &veh, &cfg, now));
    obda_cmd_plan_t plan;
    EXPECT(OBDA_IL_ALLOW, obda_cmd_plan_build(cmd("ENGINE_STOP"), NULL, &veh, &cfg, now, &plan));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_history_record(&hist, &cfg, cmd("ENGINE_STOP"), false, now));
    /* the module reads "not running" after our stop (voltage still high): session over */
    set_flag(&veh.module_running, OBDA_NO);
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_ENDED_ENGINE_OFF, obda_il_remote_tick(&hist, &veh, &cfg, now));
    TEST_ASSERT_FALSE(hist.remote_active);
}

/* Without a brake input or GNSS the start is refused: nothing could stop it again. */
static void test_module_start_needs_a_standstill_source_for_later(void)
{
    veh.sources = OBDA_IL_SRC_GNSS;
    EXPECT(OBDA_IL_STANDSTILL_UNPROVABLE, eval("ENGINE_START"));
    obda_cmd_plan_t plan;
    EXPECT(OBDA_IL_STANDSTILL_UNPROVABLE, gate("ENGINE_START", &plan));
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_NONE, plan.kind);
    at(T0);
    set_flag(&veh.brake_pressed, OBDA_YES);
    EXPECT(OBDA_IL_BRAKE_PRESSED, eval("ENGINE_START"));
}

static void test_transmission_unknown_refuses_start(void)
{
    cfg.transmission = OBDA_IL_TRANS_UNKNOWN;
    EXPECT(OBDA_IL_TRANSMISSION_UNKNOWN, eval("ENGINE_START"));
    obda_cmd_plan_t plan;
    EXPECT(OBDA_IL_TRANSMISSION_UNKNOWN, obda_cmd_plan_build(cmd("ENGINE_START"), NULL, &veh, &cfg, now, &plan));
}

/* ---- manual ---- */

static void manual_ready(void)
{
    module(OBDA_SM_DIRECTED, OBDA_IL_TRANS_MANUAL);
    cfg.manual_start_opt_in = true; /* G4: the install opted in */
    set_flag(&veh.handbrake_on, OBDA_YES);
    veh.mt_reserved = true;
}

/* G4 (owner decision 2026-12-24): a manual car starts only on an install that opted in. */
static void test_manual_needs_the_install_opt_in(void)
{
    manual_ready();
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
    cfg.manual_start_opt_in = false;
    EXPECT(OBDA_IL_MANUAL_UNSUPPORTED, eval("ENGINE_START"));
    obda_cmd_plan_t plan;
    EXPECT(OBDA_IL_MANUAL_UNSUPPORTED, obda_cmd_plan_build(cmd("ENGINE_START"), NULL, &veh, &cfg, now, &plan));
    obda_il_config_t d;
    obda_il_config_default(&d);
    TEST_ASSERT_FALSE(d.manual_start_opt_in);
}

static void test_manual_starts_only_reserved_with_handbrake(void)
{
    obda_cmd_plan_t plan;
    manual_ready();
    EXPECT(OBDA_IL_ALLOW, gate("ENGINE_START", &plan));
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_MODULE_PULSES, plan.kind);
    veh.mt_reserved = false;
    EXPECT(OBDA_IL_MT_NOT_RESERVED, eval("ENGINE_START"));
    manual_ready();
    set_flag(&veh.handbrake_on, OBDA_NO);
    EXPECT(OBDA_IL_HANDBRAKE_OFF, eval("ENGINE_START"));
    manual_ready();
    veh.handbrake_on.at_ms = now - cfg.state_max_age_ms - 1u;
    EXPECT(OBDA_IL_HANDBRAKE_UNKNOWN, eval("ENGINE_START"));
}

static void test_manual_needs_a_module_with_reservation_mode(void)
{
    module(OBDA_SM_COMPUSTAR, OBDA_IL_TRANS_MANUAL);
    set_flag(&veh.handbrake_on, OBDA_YES);
    veh.mt_reserved = true;
    EXPECT(OBDA_IL_MANUAL_UNSUPPORTED, eval("ENGINE_START"));
    obda_cmd_plan_t plan;
    EXPECT(OBDA_IL_MANUAL_UNSUPPORTED, obda_cmd_plan_build(cmd("ENGINE_START"), NULL, &veh, &cfg, now, &plan));
    /* the profile CAN path never starts a manual car */
    cfg.start_module.kind = OBDA_SM_NONE;
    prof = &obda_fixture_profile;
    EXPECT(OBDA_IL_MANUAL_UNSUPPORTED, eval("ENGINE_START"));
}

static void test_manual_ignores_gear_park_even_when_readable(void)
{
    prof = &obda_fixture_profile; /* has CAP_GEAR: P is not a manual car's state */
    manual_ready();
    set_flag(&veh.gear_park, OBDA_NO);
    set_flag(&veh.hood_closed, OBDA_YES);
    veh.vehicle_speed = (obda_il_speed_t){true, 0u, now};
    EXPECT(OBDA_IL_ALLOW, eval("ENGINE_START"));
    /* the automatic still needs P */
    cfg.transmission = OBDA_IL_TRANS_AUTOMATIC;
    EXPECT(OBDA_IL_GEAR_NOT_PARK, eval("ENGINE_START"));
}

/* ---- remote session ---- */

static void start_session(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_history_record(&hist, &cfg, cmd("ENGINE_START"), false, now));
    TEST_ASSERT_TRUE(hist.remote_active);
    TEST_ASSERT_FALSE(hist.remote_confirmed);
}

static void test_session_waits_while_cranking_then_fails_without_retry(void)
{
    start_session();
    /* engine still off within the confirm window: cranking, not ended */
    at(T0 + 5000u);
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_RUNNING, obda_il_remote_tick(&hist, &veh, &cfg, now));
    /* never seen running: failed, closed, no retry */
    at(T0 + cfg.start_module.confirm_ms);
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_START_FAILED, obda_il_remote_tick(&hist, &veh, &cfg, now));
    TEST_ASSERT_FALSE(hist.remote_active);
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_IDLE, obda_il_remote_tick(&hist, &veh, &cfg, now));
}

static void test_session_confirmed_then_engine_off_ends(void)
{
    start_session();
    at(T0 + 3000u);
    set_flag(&veh.engine_running, OBDA_YES);
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_RUNNING, obda_il_remote_tick(&hist, &veh, &cfg, now));
    TEST_ASSERT_TRUE(hist.remote_confirmed);
    at(T0 + 8000u); /* engine off inside the window, but it ran: ended, not cranking */
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_ENDED_ENGINE_OFF, obda_il_remote_tick(&hist, &veh, &cfg, now));
}

static void test_manual_session_stops_when_reservation_lost(void)
{
    manual_ready();
    start_session();
    at(T0 + 3000u);
    set_flag(&veh.engine_running, OBDA_YES);
    set_flag(&veh.handbrake_on, OBDA_YES);
    veh.mt_reserved = true;
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_RUNNING, obda_il_remote_tick(&hist, &veh, &cfg, now));
    veh.mt_reserved = false; /* a door opened */
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_STOP_NOW, obda_il_remote_tick(&hist, &veh, &cfg, now));
    set_flag(&veh.module_running, OBDA_YES);
    obda_cmd_plan_t plan;
    EXPECT(OBDA_IL_ALLOW, obda_cmd_plan_build(cmd("ENGINE_STOP"), NULL, &veh, &cfg, now, &plan));
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_MODULE_PULSES, plan.kind);
}

/* ---- pulse runner ---- */

#define LOG_MAX 64
typedef struct {
    char log[LOG_MAX][8];
    int n;
    int fail_at; /* set_level call index that fails, -1 none */
    int sets;
} fake_out_t;

static fake_out_t fo;

static obda_err_t fake_set(void *user, bool high)
{
    fake_out_t *f = user;
    int idx = f->sets++;
    if (f->n < LOG_MAX) {
        strcpy(f->log[f->n++], high ? "H" : "L");
    }
    return idx == f->fail_at ? OBDA_ERR_INVALID_ARG : OBDA_OK;
}

static void fake_sleep(void *user, uint32_t ms)
{
    fake_out_t *f = user;
    if (f->n < LOG_MAX) {
        snprintf(f->log[f->n++], sizeof f->log[0], "%u", (unsigned)ms);
    }
}

static obda_sm_output_t fake_port(void)
{
    memset(&fo, 0, sizeof fo);
    fo.fail_at = -1;
    obda_sm_output_t o = {&fo, fake_set, fake_sleep};
    return o;
}

static obda_cmd_plan_t pulse_plan(uint8_t count, bool active_low)
{
    obda_cmd_plan_t p;
    memset(&p, 0, sizeof p);
    p.kind = OBDA_PLAN_MODULE_PULSES;
    p.cmd = OBDA_CMD_ENGINE_START;
    p.pulses = (obda_plan_pulses_t){count, 400u, 600u, active_low};
    return p;
}

static void test_pulse_runner_drives_the_pin(void)
{
    obda_sm_output_t o = fake_port();
    obda_cmd_plan_t p = pulse_plan(2u, true);
    TEST_ASSERT_EQUAL_INT(OBDA_SM_RUN_OK, obda_sm_run(&o, &p));
    const char *want[] = {"H", "L", "400", "H", "600", "L", "400", "H", "600"};
    TEST_ASSERT_EQUAL_INT(9, fo.n);
    for (int i = 0; i < 9; i++) {
        TEST_ASSERT_EQUAL_STRING(want[i], fo.log[i]);
    }
    /* active high */
    o = fake_port();
    p = pulse_plan(1u, false);
    TEST_ASSERT_EQUAL_INT(OBDA_SM_RUN_OK, obda_sm_run(&o, &p));
    TEST_ASSERT_EQUAL_STRING("L", fo.log[0]);
    TEST_ASSERT_EQUAL_STRING("H", fo.log[1]);
    TEST_ASSERT_EQUAL_STRING("L", fo.log[fo.n - 2]);
}

static void test_pulse_runner_refuses_bad_plans_without_touching_the_pin(void)
{
    obda_sm_output_t o = fake_port();
    obda_cmd_plan_t p = pulse_plan(0u, true);
    TEST_ASSERT_EQUAL_INT(OBDA_SM_RUN_INVALID, obda_sm_run(&o, &p));
    p = pulse_plan(OBDA_SM_MAX_PULSES + 1u, true);
    TEST_ASSERT_EQUAL_INT(OBDA_SM_RUN_INVALID, obda_sm_run(&o, &p));
    p = pulse_plan(1u, true);
    p.pulses.pulse_ms = 10u;
    TEST_ASSERT_EQUAL_INT(OBDA_SM_RUN_INVALID, obda_sm_run(&o, &p));
    p = pulse_plan(1u, true);
    p.cmd = OBDA_CMD_LOCK;
    TEST_ASSERT_EQUAL_INT(OBDA_SM_RUN_INVALID, obda_sm_run(&o, &p));
    p = pulse_plan(1u, true);
    p.kind = OBDA_PLAN_CAN_STEPS;
    TEST_ASSERT_EQUAL_INT(OBDA_SM_RUN_INVALID, obda_sm_run(&o, &p));
    p = pulse_plan(1u, true);
    p.step_count = 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_SM_RUN_INVALID, obda_sm_run(&o, &p));
    TEST_ASSERT_EQUAL_INT(0, fo.n);
    TEST_ASSERT_EQUAL_INT(OBDA_SM_RUN_INVALID, obda_sm_run(NULL, &p));
}

static void test_pulse_runner_leaves_pin_inactive_after_io_error(void)
{
    obda_sm_output_t o = fake_port();
    fo.fail_at = 1; /* the first active level fails */
    obda_cmd_plan_t p = pulse_plan(3u, true);
    TEST_ASSERT_EQUAL_INT(OBDA_SM_RUN_IO, obda_sm_run(&o, &p));
    TEST_ASSERT_EQUAL_STRING("H", fo.log[fo.n - 1]); /* inactive (active-low) last */
}

/* ---- router ---- */

static int inner_calls;
static void inner_exec(void *user, const obda_pipe_exec_request_t *req_, obda_pipe_exec_result_t *out)
{
    (void)user;
    (void)req_;
    inner_calls++;
    memset(out, 0, sizeof *out);
    out->status = OBDA_SMS_STATUS_OK;
}

static void test_router_sends_module_plans_to_the_pin_and_others_inside(void)
{
    obda_sm_output_t o = fake_port();
    obda_pipe_executor_t inner = {NULL, inner_exec};
    obda_sm_router_t r;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_sm_router_init(&r, &o, &inner));
    obda_pipe_executor_t port;
    obda_sm_router_port(&r, &port);
    obda_pipe_exec_result_t res;
    obda_cmd_plan_t p = pulse_plan(1u, true);
    obda_pipe_exec_request_t rq = {cmd("ENGINE_START"), &p, OBDA_PIPE_CH_MQTT};
    inner_calls = 0;
    port.execute(port.user, &rq, &res);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_OK, res.status);
    TEST_ASSERT_EQUAL_INT(0, inner_calls);
    TEST_ASSERT_TRUE(fo.n > 0);
    /* a plan for another command than the request: refused, pin untouched */
    o = fake_port();
    obda_sm_router_init(&r, &o, &inner);
    obda_sm_router_port(&r, &port);
    rq.cmd = cmd("ENGINE_STOP");
    port.execute(port.user, &rq, &res);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_ERROR, res.status);
    TEST_ASSERT_EQUAL_INT(0, fo.n);
    /* CAN plans go to the inner executor */
    obda_cmd_plan_t can;
    memset(&can, 0, sizeof can);
    can.kind = OBDA_PLAN_CAN_STEPS;
    can.cmd = OBDA_CMD_LOCK;
    obda_pipe_exec_request_t rq2 = {cmd("LOCK"), &can, OBDA_PIPE_CH_MQTT};
    port.execute(port.user, &rq2, &res);
    TEST_ASSERT_EQUAL_INT(1, inner_calls);
    /* without an inner executor: UNSUPPORTED */
    obda_sm_router_init(&r, &o, NULL);
    obda_sm_router_port(&r, &port);
    port.execute(port.user, &rq2, &res);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_UNSUPPORTED, res.status);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sm_router_init(&r, NULL, NULL));
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_spec_defaults_are_valid_and_none_is_default);
    RUN_TEST(test_spec_out_of_limits_is_rejected);
    RUN_TEST(test_mt_reservation_procedure);
    RUN_TEST(test_mt_handbrake_hood_motion_unknown_cancel);
    RUN_TEST(test_mt_exit_window_and_engine_off_while_exiting);
    RUN_TEST(test_module_path_starts_a_car_without_profile);
    RUN_TEST(test_module_path_keeps_the_usual_conditions);
    RUN_TEST(test_no_start_pulse_when_engine_running_or_unknown);
    RUN_TEST(test_no_stop_pulse_when_engine_off_on_a_toggling_input);
    RUN_TEST(test_status_input_wins_for_the_stop_pulse);
    RUN_TEST(test_module_session_with_ignition_on_and_no_car_speed);
    RUN_TEST(test_module_start_needs_a_standstill_source_for_later);
    RUN_TEST(test_manual_needs_the_install_opt_in);
    RUN_TEST(test_transmission_unknown_refuses_start);
    RUN_TEST(test_manual_starts_only_reserved_with_handbrake);
    RUN_TEST(test_manual_needs_a_module_with_reservation_mode);
    RUN_TEST(test_manual_ignores_gear_park_even_when_readable);
    RUN_TEST(test_session_waits_while_cranking_then_fails_without_retry);
    RUN_TEST(test_session_confirmed_then_engine_off_ends);
    RUN_TEST(test_manual_session_stops_when_reservation_lost);
    RUN_TEST(test_pulse_runner_drives_the_pin);
    RUN_TEST(test_pulse_runner_refuses_bad_plans_without_touching_the_pin);
    RUN_TEST(test_pulse_runner_leaves_pin_inactive_after_io_error);
    RUN_TEST(test_router_sends_module_plans_to_the_pin_and_others_inside);
    return UNITY_END();
}
