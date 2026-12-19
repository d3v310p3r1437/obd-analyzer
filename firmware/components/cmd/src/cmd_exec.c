/* SECURITY-REVIEW: runs verified command plans on the CAN bus (see obda_cmd_exec.h). */
#include "obda_cmd_exec.h"

#include <string.h>

#include "obda_profile.h"

#define NRC_RESPONSE_PENDING 0x78u
#define SID_NEGATIVE 0x7Fu
#define SID_SESSION 0x10u
#define SID_ROUTINE 0x31u

void obda_exec_config_default(obda_exec_config_t *cfg)
{
    if (cfg == NULL) {
        return;
    }
    memset(cfg, 0, sizeof *cfg);
    cfg->p2_ms = 200u;
    cfg->p2_star_ms = 5000u;
    cfg->max_pending = 6u;
    cfg->max_per_sec = OBDA_CAN_MAX_REQUESTS_PER_SEC;
    cfg->wake_settle_ms = 200u;
    obda_isotp_config_default(&cfg->isotp);
}

const char *obda_exec_status_name(obda_exec_status_t status)
{
    switch (status) {
    case OBDA_EXEC_OK:
        return "OK";
    case OBDA_EXEC_NO_IO:
        return "NO_IO";
    case OBDA_EXEC_INVALID_PLAN:
        return "INVALID_PLAN";
    case OBDA_EXEC_BUS_BUSY:
        return "BUS_BUSY";
    case OBDA_EXEC_BUS_ERROR:
        return "BUS_ERROR";
    case OBDA_EXEC_TIMEOUT:
        return "TIMEOUT";
    case OBDA_EXEC_NEGATIVE:
        return "NEGATIVE";
    case OBDA_EXEC_PENDING_LIMIT:
        return "PENDING_LIMIT";
    case OBDA_EXEC_UNEXPECTED:
        return "UNEXPECTED";
    case OBDA_EXEC_TRANSPORT:
        return "TRANSPORT";
    default:
        return "?";
    }
}

obda_err_t obda_cmd_exec_init(obda_cmd_exec_t *ex, const obda_can_bus_t *bus, const obda_exec_config_t *cfg)
{
    if (ex == NULL || !obda_can_bus_ok(bus) || cfg == NULL || cfg->p2_ms == 0u || cfg->p2_star_ms == 0u ||
        cfg->isotp.n_bs_ms == 0u || cfg->isotp.n_cr_ms == 0u || cfg->isotp.fc_stmin > 0x7Fu) {
        return OBDA_ERR_INVALID_ARG;
    }
    obda_can_rate_t rate;
    if (obda_can_rate_init(&rate, cfg->max_per_sec) != OBDA_OK) {
        return OBDA_ERR_INVALID_ARG;
    }
    memset(ex, 0, sizeof *ex);
    ex->bus = *bus;
    ex->cfg = *cfg;
    ex->rate = rate;
    ex->last.failed_step = OBDA_EXEC_NO_STEP;
    return OBDA_OK;
}

/* ---- plan re-check (defense in depth: obda_cmd_plan_build already did this) ---- */

static bool id_ok(uint32_t id, bool extended)
{
    return id <= (extended ? OBDA_CAN_ID_29_MAX : OBDA_CAN_ID_11_MAX);
}

static bool step_ok(const obda_plan_step_t *s)
{
    if (!id_ok(s->tx, s->extended) || !id_ok(s->rx, s->extended) || s->tx == s->rx) {
        return false;
    }
    if (s->request == NULL || s->request_len == 0u || s->request_len > OBDA_PROFILE_MAX_REQUEST ||
        !obda_action_request_allowed(s->request, s->request_len)) {
        return false;
    }
    if (s->expect == NULL || s->expect_len == 0u || s->expect_len > OBDA_PROFILE_MAX_REQUEST ||
        s->expect[0] != (uint8_t)(s->request[0] + 0x40u)) {
        return false;
    }
    return s->delay_ms <= OBDA_PROFILE_MAX_DELAY_MS;
}

static bool plan_ok(const obda_cmd_plan_t *p)
{
    if (p->kind != OBDA_PLAN_CAN_STEPS || p->step_count == 0u || p->step_count > OBDA_PLAN_MAX_STEPS) {
        return false;
    }
    if (p->has_wake && (p->wake.dlc < 1u || p->wake.dlc > 8u || !id_ok(p->wake.id, p->wake.extended))) {
        return false;
    }
    for (uint8_t i = 0u; i < p->step_count; i++) {
        if (!step_ok(&p->steps[i])) {
            return false;
        }
    }
    return true;
}

/* ---- running ---- */

/* Blocks until the request rate allows one more request, then records it. */
static void rate_wait(obda_cmd_exec_t *ex)
{
    for (;;) {
        uint32_t now = ex->bus.now_ms(ex->bus.user);
        if (obda_can_rate_try(&ex->rate, now) == OBDA_OK) {
            return;
        }
        uint32_t since = now - ex->rate.last_ms;
        uint32_t wait = ex->rate.min_interval_ms > since ? ex->rate.min_interval_ms - since : 1u;
        ex->bus.sleep_ms(ex->bus.user, wait);
    }
}

static bool suppress_positive(const obda_plan_step_t *s)
{
    return (s->request[0] == SID_SESSION || s->request[0] == SID_ROUTINE) && s->request_len >= 2u &&
           (s->request[1] & 0x80u) != 0u;
}

static bool is_session_change(const obda_plan_step_t *s)
{
    return s->request[0] == SID_SESSION && s->request_len == 2u;
}

static bool is_default_session(const obda_plan_step_t *s)
{
    return is_session_change(s) && (s->request[1] & 0x7Fu) == 0x01u;
}

static obda_exec_status_t transport_status(obda_isotp_result_t r)
{
    return r == OBDA_ISOTP_BUS ? OBDA_EXEC_BUS_ERROR : OBDA_EXEC_TRANSPORT;
}

/* One request and its answer. */
static obda_exec_status_t run_step(obda_cmd_exec_t *ex, const obda_plan_step_t *s, obda_exec_report_t *rep)
{
    const obda_can_bus_t *bus = &ex->bus;
    obda_isotp_addr_t addr = {s->tx, s->rx, s->extended};
    uint8_t sid = s->request[0];

    rate_wait(ex);
    rep->requests++;
    obda_isotp_result_t r = obda_isotp_send(bus, &addr, s->request, s->request_len, &ex->cfg.isotp);
    if (r != OBDA_ISOTP_OK) {
        rep->transport = r;
        return transport_status(r);
    }

    bool sprm = suppress_positive(s);
    uint8_t pending = 0u;
    uint32_t deadline = bus->now_ms(bus->user) + ex->cfg.p2_ms;
    for (;;) {
        size_t n = 0u;
        r = obda_isotp_recv(bus, &addr, deadline, ex->resp, sizeof ex->resp, &n, &ex->cfg.isotp);
        if (r == OBDA_ISOTP_TIMEOUT) {
            /* With suppress-positive-response silence is success, unless the ECU announced an
             * answer with 0x78 (ISO 14229-1: the final response is then always sent). */
            return (sprm && pending == 0u) ? OBDA_EXEC_OK : OBDA_EXEC_TIMEOUT;
        }
        if (r != OBDA_ISOTP_OK) {
            rep->transport = r;
            return transport_status(r);
        }
        if (n >= 3u && ex->resp[0] == SID_NEGATIVE && ex->resp[1] == sid) {
            if (ex->resp[2] == NRC_RESPONSE_PENDING) {
                if (++pending > ex->cfg.max_pending) {
                    return OBDA_EXEC_PENDING_LIMIT;
                }
                deadline = bus->now_ms(bus->user) + ex->cfg.p2_star_ms;
                continue;
            }
            rep->nrc = ex->resp[2];
            return OBDA_EXEC_NEGATIVE;
        }
        if (n >= 1u && ex->resp[0] == (uint8_t)(sid + 0x40u)) {
            if (n >= s->expect_len && memcmp(ex->resp, s->expect, s->expect_len) == 0) {
                return OBDA_EXEC_OK;
            }
            return OBDA_EXEC_UNEXPECTED;
        }
        /* An answer to some other service (another tester): not ours, keep waiting. */
    }
}

/* After a failure: send the plan's own later default-session steps for ECUs that a session step
 * of this run may have left outside the default session. Results are not checked. */
static void cleanup_sessions(obda_cmd_exec_t *ex, const obda_cmd_plan_t *p, uint8_t failed,
                             const bool *nondefault, obda_exec_report_t *rep)
{
    bool open[OBDA_PLAN_MAX_STEPS];
    memcpy(open, nondefault, sizeof open);
    for (uint8_t j = (uint8_t)(failed + 1u); j < p->step_count; j++) {
        const obda_plan_step_t *s = &p->steps[j];
        if (!is_default_session(s)) {
            continue;
        }
        bool needed = false;
        for (uint8_t i = 0u; i < p->step_count; i++) {
            if (open[i] && p->steps[i].tx == s->tx && p->steps[i].extended == s->extended) {
                open[i] = false;
                needed = true;
            }
        }
        if (needed) {
            obda_exec_report_t scratch = *rep;
            (void)run_step(ex, s, &scratch);
            rep->requests = scratch.requests;
            rep->cleanup = true;
        }
    }
}

obda_exec_status_t obda_cmd_exec_run(obda_cmd_exec_t *ex, const obda_cmd_plan_t *plan, obda_exec_report_t *report)
{
    obda_exec_report_t rep;
    memset(&rep, 0, sizeof rep);
    rep.failed_step = OBDA_EXEC_NO_STEP;
    rep.status = OBDA_EXEC_INVALID_PLAN;

    if (ex == NULL || plan == NULL) {
        if (report != NULL) {
            *report = rep;
        }
        return rep.status;
    }
    if (plan->kind == OBDA_PLAN_NONE) {
        rep.status = OBDA_EXEC_NO_IO;
    } else if (plan_ok(plan)) {
        obda_err_t err = ex->bus.begin(ex->bus.user);
        if (err == OBDA_ERR_RATE_LIMITED) {
            rep.status = OBDA_EXEC_BUS_BUSY;
        } else if (err != OBDA_OK) {
            rep.status = OBDA_EXEC_BUS_ERROR;
        } else {
            rep.status = OBDA_EXEC_OK;
            if (plan->has_wake) {
                /* Rule 4 exception: the profile's verified wake frame, only when the plan has it. */
                rate_wait(ex);
                rep.requests++;
                if (ex->bus.send(ex->bus.user, &plan->wake) != OBDA_OK) {
                    rep.status = OBDA_EXEC_BUS_ERROR;
                    rep.transport = OBDA_ISOTP_BUS;
                } else {
                    rep.woke = true;
                    if (ex->cfg.wake_settle_ms > 0u) {
                        ex->bus.sleep_ms(ex->bus.user, ex->cfg.wake_settle_ms);
                    }
                }
            }
            bool nondefault[OBDA_PLAN_MAX_STEPS];
            memset(nondefault, 0, sizeof nondefault);
            for (uint8_t i = 0u; i < plan->step_count && rep.status == OBDA_EXEC_OK; i++) {
                const obda_plan_step_t *s = &plan->steps[i];
                if (is_session_change(s)) {
                    /* marked before the answer: a timed-out switch may still have happened */
                    bool to_default = is_default_session(s);
                    for (uint8_t k = 0u; k < i; k++) {
                        if (to_default && plan->steps[k].tx == s->tx && plan->steps[k].extended == s->extended) {
                            nondefault[k] = false;
                        }
                    }
                    nondefault[i] = !to_default;
                }
                obda_exec_status_t st = run_step(ex, s, &rep);
                if (st != OBDA_EXEC_OK) {
                    rep.status = st;
                    rep.failed_step = i;
                    cleanup_sessions(ex, plan, i, nondefault, &rep);
                    break;
                }
                rep.steps_done++;
                if (s->delay_ms > 0u) {
                    ex->bus.sleep_ms(ex->bus.user, s->delay_ms);
                }
            }
            ex->bus.end(ex->bus.user);
        }
    }
    ex->last = rep;
    if (report != NULL) {
        *report = rep;
    }
    return rep.status;
}

/* ---- pipeline port ---- */

static void port_execute(void *user, const obda_pipe_exec_request_t *req, obda_pipe_exec_result_t *out)
{
    obda_cmd_exec_t *ex = user;
    memset(out, 0, sizeof *out);
    out->status = OBDA_SMS_STATUS_ERROR;
    if (ex == NULL || req == NULL || req->plan == NULL || req->cmd == NULL || req->plan->cmd != req->cmd->id) {
        return;
    }
    if (req->plan->kind == OBDA_PLAN_NONE) {
        if (ex->report != NULL) {
            ex->report(ex->report_user, req, out);
        } else {
            out->status = OBDA_SMS_STATUS_UNSUPPORTED;
        }
        return;
    }
    switch (obda_cmd_exec_run(ex, req->plan, NULL)) {
    case OBDA_EXEC_OK:
        out->status = OBDA_SMS_STATUS_OK;
        break;
    case OBDA_EXEC_BUS_BUSY:
        out->status = OBDA_SMS_STATUS_BUSY;
        break;
    default:
        out->status = OBDA_SMS_STATUS_ERROR;
        break;
    }
}

void obda_cmd_exec_port(obda_cmd_exec_t *ex, obda_pipe_executor_t *out)
{
    if (out == NULL) {
        return;
    }
    out->user = ex;
    out->execute = port_execute;
}
