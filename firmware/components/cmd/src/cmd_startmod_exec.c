/* SECURITY-REVIEW: the only code that moves the remote-start module output. */
#include "obda_startmod_exec.h"

#include <string.h>

#include "obda_startmod.h"

static bool plan_ok(const obda_cmd_plan_t *plan)
{
    if (plan == NULL || plan->kind != OBDA_PLAN_MODULE_PULSES) {
        return false;
    }
    if (plan->cmd != OBDA_CMD_ENGINE_START && plan->cmd != OBDA_CMD_ENGINE_STOP) {
        return false;
    }
    const obda_plan_pulses_t *p = &plan->pulses;
    return p->count >= 1u && p->count <= OBDA_SM_MAX_PULSES && p->pulse_ms >= OBDA_SM_PULSE_MIN_MS &&
           p->pulse_ms <= OBDA_SM_PULSE_MAX_MS && p->gap_ms >= OBDA_SM_GAP_MIN_MS && p->gap_ms <= OBDA_SM_GAP_MAX_MS &&
           plan->step_count == 0u && !plan->has_wake;
}

obda_sm_run_t obda_sm_run(const obda_sm_output_t *out, const obda_cmd_plan_t *plan)
{
    if (out == NULL || out->set_level == NULL || out->sleep_ms == NULL || !plan_ok(plan)) {
        return OBDA_SM_RUN_INVALID;
    }
    const obda_plan_pulses_t *p = &plan->pulses;
    bool active = !p->active_low;
    bool inactive = p->active_low;
    if (out->set_level(out->user, inactive) != OBDA_OK) {
        (void)out->set_level(out->user, inactive);
        return OBDA_SM_RUN_IO;
    }
    for (uint8_t i = 0; i < p->count; i++) {
        if (out->set_level(out->user, active) != OBDA_OK) {
            (void)out->set_level(out->user, inactive);
            return OBDA_SM_RUN_IO;
        }
        out->sleep_ms(out->user, p->pulse_ms);
        if (out->set_level(out->user, inactive) != OBDA_OK) {
            (void)out->set_level(out->user, inactive);
            return OBDA_SM_RUN_IO;
        }
        out->sleep_ms(out->user, p->gap_ms);
    }
    return OBDA_SM_RUN_OK;
}

obda_err_t obda_sm_router_init(obda_sm_router_t *r, const obda_sm_output_t *out, const obda_pipe_executor_t *inner)
{
    if (r == NULL || out == NULL || out->set_level == NULL || out->sleep_ms == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    memset(r, 0, sizeof *r);
    r->out = *out;
    if (inner != NULL) {
        r->inner = *inner;
    }
    r->last = OBDA_SM_RUN_OK;
    return OBDA_OK;
}

static void route(void *user, const obda_pipe_exec_request_t *req, obda_pipe_exec_result_t *out)
{
    obda_sm_router_t *r = user;
    if (out == NULL) {
        return;
    }
    memset(out, 0, sizeof *out);
    if (r == NULL || req == NULL || req->plan == NULL) {
        out->status = OBDA_SMS_STATUS_ERROR;
        return;
    }
    if (req->plan->kind == OBDA_PLAN_MODULE_PULSES) {
        if (req->cmd == NULL || req->cmd->id != req->plan->cmd) {
            r->last = OBDA_SM_RUN_INVALID;
            out->status = OBDA_SMS_STATUS_ERROR;
            return;
        }
        r->last = obda_sm_run(&r->out, req->plan);
        out->status = r->last == OBDA_SM_RUN_OK ? OBDA_SMS_STATUS_OK : OBDA_SMS_STATUS_ERROR;
        return;
    }
    if (r->inner.execute == NULL) {
        out->status = OBDA_SMS_STATUS_UNSUPPORTED;
        return;
    }
    r->inner.execute(r->inner.user, req, out);
}

void obda_sm_router_port(obda_sm_router_t *r, obda_pipe_executor_t *port)
{
    if (port != NULL) {
        *port = (obda_pipe_executor_t){r, route};
    }
}
