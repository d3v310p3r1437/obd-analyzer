/* SECURITY-REVIEW: the only code that switches the device's own ignition and starter relays. */
#include "obda_relay_start.h"

#include <string.h>

#include "obda_startmod.h"

static const char *const k_run_names[] = {
    [OBDA_RELAY_RUN_RUNNING] = "RUNNING",       [OBDA_RELAY_RUN_STOPPED] = "STOPPED",
    [OBDA_RELAY_RUN_NOT_STARTED] = "NOT_STARTED", [OBDA_RELAY_RUN_LOW_BATTERY] = "LOW_BATTERY",
    [OBDA_RELAY_RUN_FAULT] = "FAULT",           [OBDA_RELAY_RUN_IO] = "IO",
    [OBDA_RELAY_RUN_INVALID] = "INVALID",       [OBDA_RELAY_RUN_ABORTED] = "ABORTED",
};

const char *obda_relay_run_name(obda_relay_run_t r)
{
    if ((unsigned)r > (unsigned)OBDA_RELAY_RUN_ABORTED) {
        return "INVALID";
    }
    return k_run_names[r];
}

obda_sms_status_t obda_relay_run_status(obda_relay_run_t r)
{
    switch (r) {
    case OBDA_RELAY_RUN_RUNNING:
    case OBDA_RELAY_RUN_STOPPED:
        return OBDA_SMS_STATUS_OK;
    case OBDA_RELAY_RUN_LOW_BATTERY:
    case OBDA_RELAY_RUN_ABORTED:
        return OBDA_SMS_STATUS_PRECOND;
    case OBDA_RELAY_RUN_NOT_STARTED:
    case OBDA_RELAY_RUN_FAULT:
    case OBDA_RELAY_RUN_IO:
    case OBDA_RELAY_RUN_INVALID:
    default:
        return OBDA_SMS_STATUS_ERROR;
    }
}

obda_err_t obda_relay_init(obda_relay_t *r, const obda_relay_port_t *port)
{
    if (r == NULL || port == NULL || port->set == NULL || port->sleep_ms == NULL || port->engine == NULL ||
        port->battery_mv == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    memset(r, 0, sizeof *r);
    r->port = *port;
    r->last = OBDA_RELAY_RUN_STOPPED;
    return OBDA_OK;
}

/* Starter first, ignition last (the starter is wired after IGN1). Best effort: tries every one. */
static bool all_off(obda_relay_t *r)
{
    static const obda_relay_out_t order[] = {OBDA_RELAY_START, OBDA_RELAY_ACC, OBDA_RELAY_IGN2, OBDA_RELAY_IGN1,
                                             OBDA_RELAY_BYPASS};
    bool ok = true;
    for (size_t i = 0; i < sizeof order / sizeof order[0]; i++) {
        if (r->port.set(r->port.user, order[i], false) != OBDA_OK) {
            ok = false;
        }
    }
    r->latched = false;
    return ok;
}

void obda_relay_release(obda_relay_t *r)
{
    if (r != NULL && r->port.set != NULL) {
        (void)all_off(r);
    }
}

bool obda_relay_on_brake(obda_relay_t *r, obda_tristate_t brake_pressed, obda_tristate_t still)
{
    if (r == NULL || !r->latched || brake_pressed != OBDA_YES || still != OBDA_YES) {
        return false;
    }
    (void)all_off(r);
    return true;
}

bool obda_relay_tick(obda_relay_t *r, uint64_t now_ms)
{
    if (r == NULL || !r->latched) {
        return false;
    }
    if (r->running_seen_ms == 0u || r->port.engine(r->port.user) == OBDA_YES) {
        r->running_seen_ms = now_ms == 0u ? 1u : now_ms; /* 0 = not stamped yet */
        return false;
    }
    if (r->running_seen_ms > now_ms || now_ms - r->running_seen_ms >= OBDA_RELAY_STALL_MS) {
        (void)all_off(r);
        return true;
    }
    return false;
}

static bool plan_ok(const obda_cmd_plan_t *plan)
{
    if (plan == NULL || plan->kind != OBDA_PLAN_RELAY_SEQ || plan->step_count != 0u || plan->has_wake) {
        return false;
    }
    const obda_plan_relay_t *p = &plan->relay;
    if (plan->cmd != (p->start ? OBDA_CMD_ENGINE_START : OBDA_CMD_ENGINE_STOP)) {
        return false;
    }
    if (!p->start) {
        return true;
    }
    return p->bypass_ms <= OBDA_SM_BYPASS_MAX_MS && p->prime_ms <= OBDA_SM_PRIME_MAX_MS &&
           p->crank_max_ms >= OBDA_SM_CRANK_MIN_MS && p->crank_max_ms <= OBDA_SM_CRANK_MAX_MS &&
           p->rest_ms >= OBDA_SM_REST_MIN_MS && p->rest_ms <= OBDA_SM_REST_MAX_MS && p->attempts >= 1u &&
           p->attempts <= OBDA_SM_CRANK_ATTEMPTS_MAX && p->battery_min_mv > 0u;
}

static obda_relay_run_t fail(obda_relay_t *r, obda_relay_run_t why)
{
    (void)all_off(r);
    r->last = why;
    return why;
}

#define SET_OR_FAIL(r, out, on)                                                                                        \
    do {                                                                                                               \
        if ((r)->port.set((r)->port.user, (out), (on)) != OBDA_OK) {                                                   \
            return fail((r), OBDA_RELAY_RUN_IO);                                                                       \
        }                                                                                                              \
    } while (0)

static bool start_reads_on(obda_relay_t *r)
{
    if (r->port.read_back == NULL) {
        return false;
    }
    bool on = true; /* a failed read counts as stuck */
    if (r->port.read_back(r->port.user, OBDA_RELAY_START, &on) != OBDA_OK) {
        return true;
    }
    return on;
}

static bool keep_going(obda_relay_t *r)
{
    return r->port.may_continue == NULL || r->port.may_continue(r->port.user);
}

/* Sleeps ms. With a may_continue port: in OBDA_RELAY_POLL_MS slices, false as soon as it says stop. */
static bool wait_guarded(obda_relay_t *r, uint32_t ms)
{
    if (r->port.may_continue == NULL) {
        r->port.sleep_ms(r->port.user, ms);
        return true;
    }
    while (ms > 0u) {
        uint32_t step = ms < OBDA_RELAY_POLL_MS ? ms : OBDA_RELAY_POLL_MS;
        r->port.sleep_ms(r->port.user, step);
        ms -= step;
        if (!keep_going(r)) {
            return false;
        }
    }
    return true;
}

#define WAIT_OR_ABORT(r, ms)                                                                                           \
    do {                                                                                                               \
        if (!wait_guarded((r), (ms))) {                                                                                \
            return fail((r), OBDA_RELAY_RUN_ABORTED);                                                                  \
        }                                                                                                              \
    } while (0)

static obda_relay_run_t latch_running(obda_relay_t *r)
{
    SET_OR_FAIL(r, OBDA_RELAY_ACC, true);
    r->latched = true;
    r->running_seen_ms = 0u; /* the first tick stamps it */
    r->last = OBDA_RELAY_RUN_RUNNING;
    return OBDA_RELAY_RUN_RUNNING;
}

obda_relay_run_t obda_relay_run(obda_relay_t *r, const obda_cmd_plan_t *plan)
{
    if (r == NULL || r->port.set == NULL || !plan_ok(plan)) {
        if (r != NULL) {
            r->last = OBDA_RELAY_RUN_INVALID;
        }
        return OBDA_RELAY_RUN_INVALID;
    }
    const obda_plan_relay_t *p = &plan->relay;
    if (!p->start) {
        bool ok = all_off(r);
        r->last = ok ? OBDA_RELAY_RUN_STOPPED : OBDA_RELAY_RUN_IO;
        return r->last;
    }
    if (r->latched || r->port.engine(r->port.user) != OBDA_NO) {
        /* Outputs already held, or the engine not a fresh "off": the plan builder refuses this
         * too; never crank here. */
        r->last = OBDA_RELAY_RUN_INVALID;
        return OBDA_RELAY_RUN_INVALID;
    }
    if (!all_off(r)) {
        return fail(r, OBDA_RELAY_RUN_IO);
    }
    if (!keep_going(r)) {
        return fail(r, OBDA_RELAY_RUN_ABORTED);
    }
    if (p->bypass) {
        SET_OR_FAIL(r, OBDA_RELAY_BYPASS, true);
        WAIT_OR_ABORT(r, p->bypass_ms);
    }
    SET_OR_FAIL(r, OBDA_RELAY_IGN1, true);
    SET_OR_FAIL(r, OBDA_RELAY_IGN2, true);
    WAIT_OR_ABORT(r, p->prime_ms);

    for (uint8_t attempt = 0; attempt < p->attempts; attempt++) {
        if (attempt > 0u) {
            WAIT_OR_ABORT(r, p->rest_ms);
        }
        if (!keep_going(r)) {
            return fail(r, OBDA_RELAY_RUN_ABORTED);
        }
        if (r->port.engine(r->port.user) == OBDA_YES) {
            return latch_running(r); /* it runs (e.g. caught after the last release) */
        }
        uint32_t mv = 0u;
        if (!r->port.battery_mv(r->port.user, &mv) || mv < p->battery_min_mv) {
            return fail(r, OBDA_RELAY_RUN_LOW_BATTERY);
        }
        SET_OR_FAIL(r, OBDA_RELAY_START, true);
        uint32_t cranked = 0u;
        bool running = false;
        while (cranked < p->crank_max_ms) {
            uint32_t step = p->crank_max_ms - cranked < OBDA_RELAY_POLL_MS ? p->crank_max_ms - cranked
                                                                           : OBDA_RELAY_POLL_MS;
            r->port.sleep_ms(r->port.user, step);
            cranked += step;
            if (r->port.engine(r->port.user) == OBDA_YES) {
                running = true;
                break;
            }
            if (!keep_going(r)) {
                return fail(r, OBDA_RELAY_RUN_ABORTED); /* starter first: all_off releases it */
            }
        }
        SET_OR_FAIL(r, OBDA_RELAY_START, false);
        if (start_reads_on(r)) {
            return fail(r, OBDA_RELAY_RUN_FAULT);
        }
        if (running) {
            return latch_running(r);
        }
    }
    return fail(r, OBDA_RELAY_RUN_NOT_STARTED);
}
