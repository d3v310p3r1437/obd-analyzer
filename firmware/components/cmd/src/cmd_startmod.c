/* SECURITY-REVIEW: remote-start module specs and the manual-transmission reservation. */
#include "obda_startmod.h"

#include <stddef.h>
#include <string.h>

static const char *const k_kind_names[OBDA_SM_KIND_COUNT] = {
    [OBDA_SM_NONE] = "NONE",
    [OBDA_SM_DIRECTED] = "DIRECTED",
    [OBDA_SM_COMPUSTAR] = "COMPUSTAR",
    [OBDA_SM_GENERIC_PULSE] = "GENERIC_PULSE",
    [OBDA_SM_DIRECT_RELAY] = "DIRECT_RELAY",
};

const char *obda_sm_kind_name(obda_sm_kind_t kind)
{
    if ((unsigned)kind >= (unsigned)OBDA_SM_KIND_COUNT) {
        return "INVALID";
    }
    return k_kind_names[kind];
}

/* All `unverified` (installation guides, no bench check): docs/specs/remote-start-module.md. */
obda_err_t obda_sm_spec_default(obda_sm_kind_t kind, obda_sm_spec_t *out)
{
    if (out == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    memset(out, 0, sizeof *out);
    switch (kind) {
    case OBDA_SM_NONE:
        out->kind = OBDA_SM_NONE;
        return OBDA_OK;
    case OBDA_SM_DIRECTED:
        *out = (obda_sm_spec_t){
            .kind = OBDA_SM_DIRECTED,
            .start_pulses = 1u,
            .stop_pulses = 1u,
            .pulse_ms = 400u,
            .gap_ms = 600u,
            .output_active_low = true,
            .same_input_toggles = true,
            .supports_manual = true,
            .has_status_input = true,
            .status_active_low = true,
            .confirm_ms = 30000u,
        };
        return OBDA_OK;
    case OBDA_SM_COMPUSTAR:
        *out = (obda_sm_spec_t){
            .kind = OBDA_SM_COMPUSTAR,
            .start_pulses = 3u,
            .stop_pulses = 3u,
            .pulse_ms = 400u,
            .gap_ms = 600u,
            .output_active_low = true,
            .same_input_toggles = true,
            .supports_manual = false,
            .has_status_input = true,
            .status_active_low = true,
            .confirm_ms = 30000u,
        };
        return OBDA_OK;
    case OBDA_SM_GENERIC_PULSE:
        *out = (obda_sm_spec_t){
            .kind = OBDA_SM_GENERIC_PULSE,
            .start_pulses = 1u,
            .stop_pulses = 1u,
            .pulse_ms = 400u,
            .gap_ms = 600u,
            .output_active_low = true,
            .same_input_toggles = true, /* assume the worst until the installer knows */
            .supports_manual = false,
            .has_status_input = false,
            .status_active_low = true,
            .confirm_ms = 30000u,
        };
        return OBDA_OK;
    case OBDA_SM_DIRECT_RELAY:
        *out = (obda_sm_spec_t){
            .kind = OBDA_SM_DIRECT_RELAY,
            .start_pulses = 1u,
            .stop_pulses = 1u,
            .pulse_ms = OBDA_SM_PULSE_MIN_MS,
            .gap_ms = OBDA_SM_GAP_MIN_MS,
            .output_active_low = false,
            .same_input_toggles = false, /* stop = every relay off */
            /* Not until an ignition takeover exists: nothing holds IGN when the key is removed,
             * so a manual car would stall in gear or be left without a running engine. */
            .supports_manual = false,
            .has_status_input = true,    /* tach comparator of the stage */
            .status_active_low = true,
            .confirm_ms = 30000u,
            .has_bypass = true,
            .bypass_ms = 2000u,
            .prime_ms = 2000u,
            .crank_max_ms = 2000u,
            .crank_rest_ms = 10000u,
            .crank_attempts = 2u,
            .has_brake_input = true,
            .hw_runtime_limit = false, /* the installer confirms the timer (Kconfig) */
        };
        return OBDA_OK;
    case OBDA_SM_KIND_COUNT:
    default:
        return OBDA_ERR_INVALID_ARG;
    }
}

obda_err_t obda_sm_spec_check(const obda_sm_spec_t *spec)
{
    if (spec == NULL || (unsigned)spec->kind >= (unsigned)OBDA_SM_KIND_COUNT) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (spec->kind == OBDA_SM_NONE) {
        return OBDA_OK;
    }
    bool ok = spec->start_pulses >= 1u && spec->start_pulses <= OBDA_SM_MAX_PULSES && spec->stop_pulses >= 1u &&
              spec->stop_pulses <= OBDA_SM_MAX_PULSES && spec->pulse_ms >= OBDA_SM_PULSE_MIN_MS &&
              spec->pulse_ms <= OBDA_SM_PULSE_MAX_MS && spec->gap_ms >= OBDA_SM_GAP_MIN_MS &&
              spec->gap_ms <= OBDA_SM_GAP_MAX_MS && spec->confirm_ms >= OBDA_SM_CONFIRM_MIN_MS &&
              spec->confirm_ms <= OBDA_SM_CONFIRM_MAX_MS;
    if (spec->kind == OBDA_SM_DIRECT_RELAY) {
        ok = ok && !spec->same_input_toggles && spec->has_brake_input && spec->has_status_input &&
             spec->bypass_ms <= OBDA_SM_BYPASS_MAX_MS && spec->prime_ms <= OBDA_SM_PRIME_MAX_MS &&
             spec->crank_max_ms >= OBDA_SM_CRANK_MIN_MS && spec->crank_max_ms <= OBDA_SM_CRANK_MAX_MS &&
             spec->crank_rest_ms >= OBDA_SM_REST_MIN_MS && spec->crank_rest_ms <= OBDA_SM_REST_MAX_MS &&
             spec->crank_attempts >= 1u && spec->crank_attempts <= OBDA_SM_CRANK_ATTEMPTS_MAX;
    } else {
        ok = ok && !spec->has_bypass && spec->crank_attempts == 0u && spec->crank_max_ms == 0u &&
             !spec->hw_runtime_limit;
    }
    return ok ? OBDA_OK : OBDA_ERR_INVALID_ARG;
}

/* ---- Manual-transmission reservation ---- */

obda_err_t obda_mt_init(obda_mt_resv_t *resv, uint32_t exit_window_ms, uint64_t now_ms)
{
    if (resv == NULL || exit_window_ms > OBDA_MT_EXIT_WINDOW_MAX_MS) {
        return OBDA_ERR_INVALID_ARG;
    }
    resv->state = OBDA_MT_IDLE;
    resv->since_ms = now_ms;
    resv->exit_window_ms = exit_window_ms == 0u ? OBDA_MT_DEFAULT_EXIT_WINDOW_MS : exit_window_ms;
    return OBDA_OK;
}

static void enter(obda_mt_resv_t *resv, obda_mt_state_t state, uint64_t now_ms)
{
    if (resv->state != state) {
        resv->state = state;
        resv->since_ms = now_ms;
    }
}

void obda_mt_cancel(obda_mt_resv_t *resv, uint64_t now_ms)
{
    if (resv != NULL) {
        enter(resv, OBDA_MT_IDLE, now_ms);
    }
}

obda_mt_state_t obda_mt_update(obda_mt_resv_t *resv, const obda_mt_inputs_t *in, uint64_t now_ms)
{
    if (resv == NULL) {
        return OBDA_MT_IDLE;
    }
    if (in == NULL || now_ms < resv->since_ms) {
        enter(resv, OBDA_MT_IDLE, now_ms); /* no inputs or a clock fault: never stay reserved */
        return resv->state;
    }
    /* Conditions every state needs: handbrake on, standstill, hood closed when readable. */
    bool hood_bad = resv->state != OBDA_MT_IDLE && (in->hood_closed == OBDA_NO ||
                                                    (in->hood_readable && in->hood_closed != OBDA_YES));
    if (in->handbrake_on != OBDA_YES || in->still != OBDA_YES || hood_bad) {
        enter(resv, OBDA_MT_IDLE, now_ms);
        return resv->state;
    }
    switch (resv->state) {
    case OBDA_MT_IDLE:
        /* The driver opens a door with the engine running, handbrake on, car still. */
        if (in->engine_running == OBDA_YES && in->doors_closed == OBDA_NO &&
            !(in->hood_readable && in->hood_closed != OBDA_YES)) {
            enter(resv, OBDA_MT_EXITING, now_ms);
        }
        break;
    case OBDA_MT_EXITING:
        if (now_ms - resv->since_ms > (uint64_t)resv->exit_window_ms) {
            enter(resv, OBDA_MT_IDLE, now_ms); /* took too long: the procedure starts over */
        } else if (in->engine_running != OBDA_YES) {
            enter(resv, OBDA_MT_IDLE, now_ms); /* engine stopped before the doors closed */
        } else if (in->doors_closed == OBDA_YES) {
            enter(resv, OBDA_MT_RESERVED, now_ms);
        } else if (in->doors_closed != OBDA_NO) {
            enter(resv, OBDA_MT_IDLE, now_ms); /* doors unknown */
        }
        break;
    case OBDA_MT_RESERVED:
        /* The module may stop the engine now; any door opening (or unknown) cancels. */
        if (in->doors_closed != OBDA_YES) {
            enter(resv, OBDA_MT_IDLE, now_ms);
        }
        break;
    default:
        enter(resv, OBDA_MT_IDLE, now_ms);
        break;
    }
    return resv->state;
}
