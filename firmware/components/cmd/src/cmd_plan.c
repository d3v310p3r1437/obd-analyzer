/* SECURITY-REVIEW: maps an allowed command to verified profile steps only (CLAUDE.md rules 2, 4, 7). */
#include "obda_cmd_plan.h"

#include <string.h>

static bool can_id_ok(uint32_t id, bool extended)
{
    return id <= (extended ? OBDA_CAN_ID_29_MAX : OBDA_CAN_ID_11_MAX);
}

static obda_il_reason_t check_wake(const obda_profile_wake_t *wake)
{
    switch (wake->method) {
    case OBDA_WAKE_NONE:
        return OBDA_IL_ALLOW;
    case OBDA_WAKE_CAN_FRAME:
        if (!wake->verified) {
            return OBDA_IL_WAKE_UNVERIFIED;
        }
        if (wake->frame.dlc < 1u || wake->frame.dlc > 8u || !can_id_ok(wake->frame.id, wake->frame.extended)) {
            return OBDA_IL_PROFILE_INVALID;
        }
        return OBDA_IL_ALLOW;
    default:
        return OBDA_IL_PROFILE_INVALID;
    }
}

static obda_il_reason_t check_step(const obda_profile_t *profile, const obda_profile_step_t *step)
{
    if (step->ecu >= profile->ecu_count) {
        return OBDA_IL_PROFILE_INVALID;
    }
    const obda_profile_ecu_t *ecu = &profile->ecus[step->ecu];
    if (!step->verified || !ecu->verified) {
        return OBDA_IL_STEP_UNVERIFIED; /* rule 7: unverified data is read-only */
    }
    if (!can_id_ok(ecu->tx, ecu->extended) || !can_id_ok(ecu->rx, ecu->extended) || ecu->tx == ecu->rx) {
        return OBDA_IL_PROFILE_INVALID;
    }
    if (step->request == NULL || step->request_len == 0u || step->request_len > OBDA_PROFILE_MAX_REQUEST) {
        return OBDA_IL_PROFILE_INVALID;
    }
    if (!obda_action_request_allowed(step->request, step->request_len)) {
        return OBDA_IL_STEP_SERVICE;
    }
    if (step->expect == NULL || step->expect_len == 0u || step->expect_len > OBDA_PROFILE_MAX_REQUEST) {
        return OBDA_IL_PROFILE_INVALID; /* a write needs the expected positive response */
    }
    if (step->delay_ms > OBDA_PROFILE_MAX_DELAY_MS) {
        return OBDA_IL_PROFILE_INVALID;
    }
    return OBDA_IL_ALLOW;
}

static obda_il_reason_t refuse(obda_cmd_plan_t *out, obda_il_reason_t reason)
{
    obda_cmd_id_t id = out->cmd;
    memset(out, 0, sizeof *out);
    out->kind = OBDA_PLAN_NONE;
    out->cmd = id;
    return reason;
}

obda_il_reason_t obda_cmd_plan_build(const obda_cmd_def_t *cmd, const obda_profile_t *profile,
                                     const obda_il_vehicle_t *vehicle, const obda_il_config_t *cfg, uint64_t now_ms,
                                     obda_cmd_plan_t *out)
{
    if (out == NULL) {
        return OBDA_IL_INVALID_ARG;
    }
    memset(out, 0, sizeof *out);
    out->kind = OBDA_PLAN_NONE;
    out->cmd = OBDA_CMD_COUNT;
    if (cmd == NULL || obda_cmd_get(cmd->id) != cmd) {
        return OBDA_IL_NOT_WHITELISTED;
    }
    out->cmd = cmd->id;
    if (vehicle == NULL || cfg == NULL || obda_il_config_check(cfg) != OBDA_OK) {
        return refuse(out, OBDA_IL_INVALID_ARG);
    }
    if (!cmd->actuates) {
        return OBDA_IL_ALLOW; /* STATUS, LOCATE: the device reports its own state, no vehicle I/O */
    }

    const obda_profile_action_t *action = obda_profile_action(profile, cmd->id);
    if (action == NULL || !action->verified) {
        return refuse(out, OBDA_IL_UNSUPPORTED_PROFILE);
    }
    uint32_t required = obda_precond_required(cmd->id);
    if ((action->preconditions & ~OBDA_PRECOND_ALL) != 0u || (action->preconditions & required) != required) {
        return refuse(out, OBDA_IL_PROFILE_INVALID);
    }
    if (action->steps == NULL || action->step_count == 0u || action->step_count > OBDA_PLAN_MAX_STEPS ||
        profile->ecus == NULL) {
        return refuse(out, OBDA_IL_PROFILE_INVALID);
    }
    obda_il_reason_t r = check_wake(&action->wake);
    if (r != OBDA_IL_ALLOW) {
        return refuse(out, r);
    }
    for (uint8_t i = 0; i < action->step_count; i++) {
        r = check_step(profile, &action->steps[i]);
        if (r != OBDA_IL_ALLOW) {
            return refuse(out, r);
        }
    }

    /* Rule 4: with the ignition not confirmed on, the ECUs may be asleep. Only the profile's
     * verified wake frame may wake them; without one the command is refused. */
    bool ignition_on = vehicle->ignition_on.value == OBDA_YES && vehicle->ignition_on.at_ms <= now_ms &&
                       now_ms - vehicle->ignition_on.at_ms <= (uint64_t)cfg->state_max_age_ms;
    if (!ignition_on) {
        if (action->wake.method != OBDA_WAKE_CAN_FRAME) {
            return refuse(out, OBDA_IL_WAKE_REQUIRED);
        }
        out->has_wake = true;
        out->wake = action->wake.frame;
    }

    out->kind = OBDA_PLAN_CAN_STEPS;
    out->step_count = action->step_count;
    for (uint8_t i = 0; i < action->step_count; i++) {
        const obda_profile_step_t *src = &action->steps[i];
        const obda_profile_ecu_t *ecu = &profile->ecus[src->ecu];
        out->steps[i] = (obda_plan_step_t){
            .tx = ecu->tx,
            .rx = ecu->rx,
            .extended = ecu->extended,
            .request = src->request,
            .request_len = src->request_len,
            .expect = src->expect,
            .expect_len = src->expect_len,
            .delay_ms = src->delay_ms,
        };
    }
    return OBDA_IL_ALLOW;
}

obda_il_reason_t obda_cmd_gate(const obda_il_input_t *in, obda_cmd_plan_t *out)
{
    if (out == NULL) {
        return OBDA_IL_INVALID_ARG;
    }
    memset(out, 0, sizeof *out);
    out->kind = OBDA_PLAN_NONE;
    out->cmd = OBDA_CMD_COUNT;
    obda_il_reason_t r = obda_il_evaluate(in);
    if (r != OBDA_IL_ALLOW) {
        return r;
    }
    return obda_cmd_plan_build(in->request->cmd, in->profile, in->vehicle, in->config, in->now_ms, out);
}
