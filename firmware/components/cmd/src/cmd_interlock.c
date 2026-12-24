/* SECURITY-REVIEW: vehicle interlocks for remote commands (SECURITY.md section 2). */
#include "obda_interlock.h"

#include <string.h>

/* ---- Reasons ---- */

static const char *const k_reason_names[OBDA_IL_REASON_COUNT] = {
    [OBDA_IL_ALLOW] = "ALLOW",
    [OBDA_IL_INVALID_ARG] = "INVALID_ARG",
    [OBDA_IL_NOT_WHITELISTED] = "NOT_WHITELISTED",
    [OBDA_IL_UNSUPPORTED_PROFILE] = "UNSUPPORTED_PROFILE",
    [OBDA_IL_NO_REMOTE_START_MODULE] = "NO_REMOTE_START_MODULE",
    [OBDA_IL_POWER_CUTOFF] = "POWER_CUTOFF",
    [OBDA_IL_SPEED_UNKNOWN] = "SPEED_UNKNOWN",
    [OBDA_IL_SPEED_NOT_ZERO] = "SPEED_NOT_ZERO",
    [OBDA_IL_ENGINE_STATE_UNKNOWN] = "ENGINE_STATE_UNKNOWN",
    [OBDA_IL_ENGINE_RUNNING] = "ENGINE_RUNNING",
    [OBDA_IL_ENGINE_OFF_TOO_RECENT] = "ENGINE_OFF_TOO_RECENT",
    [OBDA_IL_GEAR_UNKNOWN] = "GEAR_UNKNOWN",
    [OBDA_IL_GEAR_NOT_PARK] = "GEAR_NOT_PARK",
    [OBDA_IL_DOORS_UNKNOWN] = "DOORS_UNKNOWN",
    [OBDA_IL_DOORS_OPEN] = "DOORS_OPEN",
    [OBDA_IL_HOOD_UNKNOWN] = "HOOD_UNKNOWN",
    [OBDA_IL_HOOD_OPEN] = "HOOD_OPEN",
    [OBDA_IL_BATTERY_UNKNOWN] = "BATTERY_UNKNOWN",
    [OBDA_IL_BATTERY_LOW] = "BATTERY_LOW",
    [OBDA_IL_GARAGE_ACK_MISSING] = "GARAGE_ACK_MISSING",
    [OBDA_IL_NOT_REMOTE_STARTED] = "NOT_REMOTE_STARTED",
    [OBDA_IL_COOLDOWN] = "COOLDOWN",
    [OBDA_IL_START_STREAK_COOLDOWN] = "START_STREAK_COOLDOWN",
    [OBDA_IL_START_HISTORY_UNKNOWN] = "START_HISTORY_UNKNOWN",
    [OBDA_IL_SCHEDULED_DAILY_LIMIT] = "SCHEDULED_DAILY_LIMIT",
    [OBDA_IL_PROFILE_INVALID] = "PROFILE_INVALID",
    [OBDA_IL_STEP_UNVERIFIED] = "STEP_UNVERIFIED",
    [OBDA_IL_STEP_SERVICE] = "STEP_SERVICE",
    [OBDA_IL_WAKE_REQUIRED] = "WAKE_REQUIRED",
    [OBDA_IL_WAKE_UNVERIFIED] = "WAKE_UNVERIFIED",
    [OBDA_IL_TRANSMISSION_UNKNOWN] = "TRANSMISSION_UNKNOWN",
    [OBDA_IL_MANUAL_UNSUPPORTED] = "MANUAL_UNSUPPORTED",
    [OBDA_IL_HANDBRAKE_UNKNOWN] = "HANDBRAKE_UNKNOWN",
    [OBDA_IL_HANDBRAKE_OFF] = "HANDBRAKE_OFF",
    [OBDA_IL_MT_NOT_RESERVED] = "MT_NOT_RESERVED",
    [OBDA_IL_ENGINE_NOT_RUNNING] = "ENGINE_NOT_RUNNING",
    [OBDA_IL_STANDSTILL_UNPROVABLE] = "STANDSTILL_UNPROVABLE",
    [OBDA_IL_BRAKE_UNKNOWN] = "BRAKE_UNKNOWN",
    [OBDA_IL_BRAKE_PRESSED] = "BRAKE_PRESSED",
    [OBDA_IL_RELAY_HW_LIMIT_MISSING] = "RELAY_HW_LIMIT_MISSING",
};

const char *obda_il_reason_name(obda_il_reason_t reason)
{
    if ((unsigned)reason >= (unsigned)OBDA_IL_REASON_COUNT || k_reason_names[reason] == NULL) {
        return "INVALID";
    }
    return k_reason_names[reason];
}

obda_il_category_t obda_il_reason_category(obda_il_reason_t reason)
{
    switch (reason) {
    case OBDA_IL_ALLOW:
        return OBDA_IL_CAT_ALLOW;
    case OBDA_IL_SPEED_UNKNOWN:
    case OBDA_IL_ENGINE_STATE_UNKNOWN:
    case OBDA_IL_GEAR_UNKNOWN:
    case OBDA_IL_DOORS_UNKNOWN:
    case OBDA_IL_HOOD_UNKNOWN:
    case OBDA_IL_BATTERY_UNKNOWN:
    case OBDA_IL_HANDBRAKE_UNKNOWN:
    case OBDA_IL_BRAKE_UNKNOWN:
        return OBDA_IL_CAT_UNKNOWN;
    case OBDA_IL_POWER_CUTOFF:
    case OBDA_IL_SPEED_NOT_ZERO:
    case OBDA_IL_ENGINE_RUNNING:
    case OBDA_IL_ENGINE_OFF_TOO_RECENT:
    case OBDA_IL_GEAR_NOT_PARK:
    case OBDA_IL_DOORS_OPEN:
    case OBDA_IL_HOOD_OPEN:
    case OBDA_IL_BATTERY_LOW:
    case OBDA_IL_GARAGE_ACK_MISSING:
    case OBDA_IL_NOT_REMOTE_STARTED:
    case OBDA_IL_HANDBRAKE_OFF:
    case OBDA_IL_MT_NOT_RESERVED:
    case OBDA_IL_ENGINE_NOT_RUNNING:
    case OBDA_IL_BRAKE_PRESSED:
        return OBDA_IL_CAT_FAILED;
    case OBDA_IL_UNSUPPORTED_PROFILE:
    case OBDA_IL_NO_REMOTE_START_MODULE:
    case OBDA_IL_PROFILE_INVALID:
    case OBDA_IL_STEP_UNVERIFIED:
    case OBDA_IL_STEP_SERVICE:
    case OBDA_IL_WAKE_REQUIRED:
    case OBDA_IL_WAKE_UNVERIFIED:
    case OBDA_IL_TRANSMISSION_UNKNOWN:
    case OBDA_IL_MANUAL_UNSUPPORTED:
    case OBDA_IL_STANDSTILL_UNPROVABLE:
    case OBDA_IL_RELAY_HW_LIMIT_MISSING:
        return OBDA_IL_CAT_UNSUPPORTED;
    case OBDA_IL_COOLDOWN:
    case OBDA_IL_START_STREAK_COOLDOWN:
    case OBDA_IL_START_HISTORY_UNKNOWN:
    case OBDA_IL_SCHEDULED_DAILY_LIMIT:
        return OBDA_IL_CAT_BUSY;
    case OBDA_IL_NOT_WHITELISTED:
        return OBDA_IL_CAT_DENIED;
    case OBDA_IL_INVALID_ARG:
    case OBDA_IL_REASON_COUNT:
    default:
        return OBDA_IL_CAT_ERROR;
    }
}

obda_sms_status_t obda_il_reason_sms_status(obda_il_reason_t reason)
{
    switch (obda_il_reason_category(reason)) {
    case OBDA_IL_CAT_ALLOW:
        return OBDA_SMS_STATUS_OK;
    case OBDA_IL_CAT_UNKNOWN:
    case OBDA_IL_CAT_FAILED:
        return OBDA_SMS_STATUS_PRECOND;
    case OBDA_IL_CAT_UNSUPPORTED:
        return OBDA_SMS_STATUS_UNSUPPORTED;
    case OBDA_IL_CAT_BUSY:
        return OBDA_SMS_STATUS_BUSY;
    case OBDA_IL_CAT_DENIED:
        return OBDA_SMS_STATUS_DENIED;
    case OBDA_IL_CAT_ERROR:
    default:
        return OBDA_SMS_STATUS_ERROR;
    }
}

obda_il_class_t obda_il_cmd_class(obda_cmd_id_t id)
{
    switch (id) {
    case OBDA_CMD_STATUS:
    case OBDA_CMD_LOCATE:
        return OBDA_IL_CLASS_QUERY;
    case OBDA_CMD_LOCK:
    case OBDA_CMD_UNLOCK:
    case OBDA_CMD_MIRROR_FOLD:
    case OBDA_CMD_MIRROR_UNFOLD:
        return OBDA_IL_CLASS_BODY;
    case OBDA_CMD_ENGINE_START:
    case OBDA_CMD_ENGINE_STOP:
        return OBDA_IL_CLASS_ENGINE;
    case OBDA_CMD_COUNT:
    default:
        return OBDA_IL_CLASS_COUNT;
    }
}

/* ---- Config ---- */

void obda_il_config_default(obda_il_config_t *cfg)
{
    if (cfg == NULL) {
        return;
    }
    memset(cfg, 0, sizeof *cfg);
    cfg->remote_start_module_present = false;
    cfg->start_module.kind = OBDA_SM_NONE; /* profile CAN steps */
    cfg->transmission = OBDA_IL_TRANS_UNKNOWN;
    cfg->speed_max_age_ms = OBDA_IL_DEFAULT_SPEED_MAX_AGE_MS;
    cfg->state_max_age_ms = OBDA_IL_DEFAULT_STATE_MAX_AGE_MS;
    cfg->battery_max_age_ms = OBDA_IL_DEFAULT_BATTERY_MAX_AGE_MS;
    cfg->gnss_still_kmh_x10 = OBDA_IL_DEFAULT_GNSS_STILL_KMH_X10;
    cfg->start_min_battery_mv = OBDA_IL_SPEC_START_MIN_BATTERY_MV;
    cfg->unlock_engine_off_ms = OBDA_IL_SPEC_UNLOCK_ENGINE_OFF_MS;
    cfg->max_runtime_ms = OBDA_IL_SPEC_MAX_RUNTIME_MS;
    cfg->start_cooldown_ms = OBDA_IL_SPEC_START_COOLDOWN_MS;
    cfg->start_streak = OBDA_IL_SPEC_START_STREAK;
    cfg->scheduled_per_day = OBDA_IL_SPEC_SCHEDULED_PER_DAY;
    cfg->cooldown_ms[OBDA_IL_CLASS_QUERY] = OBDA_IL_DEFAULT_COOLDOWN_QUERY_MS;
    cfg->cooldown_ms[OBDA_IL_CLASS_BODY] = OBDA_IL_DEFAULT_COOLDOWN_BODY_MS;
    cfg->cooldown_ms[OBDA_IL_CLASS_ENGINE] = OBDA_IL_DEFAULT_COOLDOWN_START_MS;
}

static bool age_ok(uint32_t max_age_ms)
{
    return max_age_ms > 0u && max_age_ms <= OBDA_IL_MAX_AGE_CAP_MS;
}

obda_err_t obda_il_config_check(const obda_il_config_t *cfg)
{
    if (cfg == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    bool ok = age_ok(cfg->speed_max_age_ms) && age_ok(cfg->state_max_age_ms) && age_ok(cfg->battery_max_age_ms) &&
              cfg->gnss_still_kmh_x10 <= OBDA_IL_GNSS_STILL_CAP_KMH_X10 &&
              cfg->start_min_battery_mv >= OBDA_IL_SPEC_START_MIN_BATTERY_MV &&
              cfg->start_min_battery_mv <= OBDA_POWER_SUPPLY_MAX_MV &&
              cfg->unlock_engine_off_ms >= OBDA_IL_SPEC_UNLOCK_ENGINE_OFF_MS &&
              cfg->unlock_engine_off_ms <= OBDA_IL_COOLDOWN_CAP_MS && cfg->max_runtime_ms > 0u &&
              cfg->max_runtime_ms <= OBDA_IL_SPEC_MAX_RUNTIME_MS &&
              cfg->start_cooldown_ms >= OBDA_IL_SPEC_START_COOLDOWN_MS &&
              cfg->start_cooldown_ms <= OBDA_IL_DAY_MS && cfg->start_streak >= 1u &&
              cfg->start_streak <= OBDA_IL_SPEC_START_STREAK && cfg->scheduled_per_day >= 1u &&
              cfg->scheduled_per_day <= OBDA_IL_SPEC_SCHEDULED_PER_DAY;
    for (size_t i = 0; ok && i < (size_t)OBDA_IL_CLASS_COUNT; i++) {
        ok = cfg->cooldown_ms[i] <= OBDA_IL_COOLDOWN_CAP_MS;
    }
    ok = ok && obda_sm_spec_check(&cfg->start_module) == OBDA_OK &&
         (unsigned)cfg->transmission <= (unsigned)OBDA_IL_TRANS_MANUAL;
    return ok ? OBDA_OK : OBDA_ERR_INVALID_ARG;
}

/* ---- Freshness ---- */

/* A reading stamped at_ms is fresh when it is not from the future and at most max_age_ms old. */
static bool fresh(uint64_t at_ms, uint32_t max_age_ms, uint64_t now_ms)
{
    return at_ms <= now_ms && now_ms - at_ms <= (uint64_t)max_age_ms;
}

/* The flag's value when fresh, else UNKNOWN. */
static obda_tristate_t flag_value(const obda_il_flag_t *flag, uint32_t max_age_ms, uint64_t now_ms)
{
    if (flag->value != OBDA_YES && flag->value != OBDA_NO) {
        return OBDA_UNKNOWN;
    }
    return fresh(flag->at_ms, max_age_ms, now_ms) ? flag->value : OBDA_UNKNOWN;
}

static bool speed_fresh(const obda_il_speed_t *speed, uint32_t max_age_ms, uint64_t now_ms)
{
    return speed->valid && fresh(speed->at_ms, max_age_ms, now_ms);
}

obda_il_speed_state_t obda_il_speed_state(const obda_il_vehicle_t *vehicle, const obda_il_config_t *cfg,
                                          uint64_t now_ms)
{
    if (vehicle == NULL || cfg == NULL) {
        return OBDA_IL_SPEED_STATE_UNKNOWN;
    }
    bool car = speed_fresh(&vehicle->vehicle_speed, cfg->speed_max_age_ms, now_ms);
    bool gnss = speed_fresh(&vehicle->gnss_speed, cfg->speed_max_age_ms, now_ms);
    if (car && vehicle->vehicle_speed.kmh_x10 > 0u) {
        return OBDA_IL_SPEED_STATE_MOVING;
    }
    if (gnss && vehicle->gnss_speed.kmh_x10 > cfg->gnss_still_kmh_x10) {
        return OBDA_IL_SPEED_STATE_MOVING;
    }
    if (car) {
        return OBDA_IL_SPEED_STATE_STILL;
    }
    /* GNSS alone: only with the ignition confirmed off, so a slow creep in traffic never counts. */
    if (gnss && flag_value(&vehicle->ignition_on, cfg->state_max_age_ms, now_ms) == OBDA_NO) {
        return OBDA_IL_SPEED_STATE_STILL;
    }
    return OBDA_IL_SPEED_STATE_UNKNOWN;
}

bool obda_il_brake_pressed_since(const obda_il_vehicle_t *vehicle, const obda_il_config_t *cfg, uint64_t since_ms,
                                 uint64_t now_ms)
{
    if (vehicle == NULL || cfg == NULL) {
        return true; /* nothing to go by: count it as pressed (never proves standstill) */
    }
    if (flag_value(&vehicle->brake_pressed, cfg->state_max_age_ms, now_ms) == OBDA_YES) {
        return true;
    }
    /* A latched press stamped in the future counts as "since" too. */
    return vehicle->brake_press_seen && vehicle->brake_press_ms >= since_ms;
}

obda_il_speed_state_t obda_il_own_still(const obda_il_vehicle_t *vehicle, const obda_il_config_t *cfg,
                                        uint64_t since_ms, uint64_t now_ms)
{
    obda_il_speed_state_t st = obda_il_speed_state(vehicle, cfg, now_ms);
    if (st != OBDA_IL_SPEED_STATE_UNKNOWN) {
        return st; /* motion always wins; a strict standstill needs nothing more */
    }
    /* Ignition on, no car speed: GNSS still and the brake never touched since we started. An
     * automatic car cannot leave P without the brake (owner decision 2026-12-24). */
    if (!speed_fresh(&vehicle->gnss_speed, cfg->speed_max_age_ms, now_ms) ||
        vehicle->gnss_speed.kmh_x10 > cfg->gnss_still_kmh_x10) {
        return OBDA_IL_SPEED_STATE_UNKNOWN;
    }
    if (flag_value(&vehicle->brake_pressed, cfg->state_max_age_ms, now_ms) != OBDA_NO ||
        obda_il_brake_pressed_since(vehicle, cfg, since_ms, now_ms)) {
        return OBDA_IL_SPEED_STATE_UNKNOWN; /* no brake input, stale, pressed now or since */
    }
    return OBDA_IL_SPEED_STATE_STILL;
}

obda_tristate_t obda_il_takeover_still(const obda_il_history_t *history, const obda_il_vehicle_t *vehicle,
                                       const obda_il_config_t *cfg, uint64_t now_ms)
{
    if (vehicle == NULL || cfg == NULL || obda_il_config_check(cfg) != OBDA_OK) {
        return OBDA_UNKNOWN;
    }
    switch (obda_il_speed_state(vehicle, cfg, now_ms)) {
    case OBDA_IL_SPEED_STATE_MOVING:
        return OBDA_NO; /* never release a moving car */
    case OBDA_IL_SPEED_STATE_STILL:
        return OBDA_YES;
    case OBDA_IL_SPEED_STATE_UNKNOWN:
    default:
        break;
    }
    if (history != NULL && history->remote_active) {
        /* Our session is open, so no motion was seen since the start: the first press is the
         * driver about to shift out of P. */
        return OBDA_YES;
    }
    if (speed_fresh(&vehicle->gnss_speed, cfg->speed_max_age_ms, now_ms) &&
        vehicle->gnss_speed.kmh_x10 <= cfg->gnss_still_kmh_x10) {
        return OBDA_YES; /* stopped on the brake after a drive on the relays */
    }
    return OBDA_UNKNOWN;
}

/* ---- History ---- */

obda_err_t obda_il_history_init(obda_il_history_t *history, bool history_lost, uint64_t now_ms)
{
    if (history == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    memset(history, 0, sizeof *history);
    history->history_lost = history_lost;
    history->init_ms = now_ms;
    return OBDA_OK;
}

static uint64_t latest_record_ms(const obda_il_history_t *h)
{
    uint64_t latest = h->init_ms;
    for (size_t i = 0; i < (size_t)OBDA_IL_CLASS_COUNT; i++) {
        if ((h->class_seen & (1u << i)) != 0u && h->class_last_ms[i] > latest) {
            latest = h->class_last_ms[i];
        }
    }
    if (h->has_last_start && h->last_start_ms > latest) {
        latest = h->last_start_ms;
    }
    if (h->remote_active && h->remote_started_ms > latest) {
        latest = h->remote_started_ms;
    }
    if (h->remote_active && h->stop_attempted && h->stop_attempt_ms > latest) {
        latest = h->stop_attempt_ms;
    }
    return latest;
}

obda_err_t obda_il_history_record(obda_il_history_t *history, const obda_il_config_t *cfg, const obda_cmd_def_t *cmd,
                                  bool scheduled, uint64_t now_ms)
{
    if (history == NULL || cmd == NULL || obda_cmd_get(cmd->id) != cmd || obda_il_config_check(cfg) != OBDA_OK) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (scheduled && cmd->id != OBDA_CMD_ENGINE_START) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (now_ms < latest_record_ms(history)) {
        return OBDA_ERR_INVALID_ARG;
    }
    obda_il_class_t cls = obda_il_cmd_class(cmd->id);
    if (cmd->id == OBDA_CMD_ENGINE_STOP) {
        /* The ENGINE cooldown counts from the last start. The session stays open until the engine
         * reads off (obda_il_remote_tick), so a stop that did not take can be tried again. */
        if (history->remote_active) {
            history->stop_attempted = true;
            history->stop_attempt_ms = now_ms;
        }
        return OBDA_OK;
    }
    history->class_seen = (uint8_t)(history->class_seen | (1u << (unsigned)cls));
    history->class_last_ms[cls] = now_ms;
    if (cmd->id == OBDA_CMD_ENGINE_START) {
        /* The streak ends once a full start cooldown passed since the last start. */
        if (history->has_last_start && now_ms - history->last_start_ms >= (uint64_t)cfg->start_cooldown_ms) {
            history->start_streak = 0u;
        }
        if (history->start_streak < UINT8_MAX) {
            history->start_streak++;
        }
        history->has_last_start = true;
        history->last_start_ms = now_ms;
        if (scheduled) {
            for (size_t i = (size_t)OBDA_IL_SPEC_SCHEDULED_PER_DAY - 1u; i > 0u; i--) {
                history->sched_ms[i] = history->sched_ms[i - 1u];
            }
            history->sched_ms[0] = now_ms;
            if (history->sched_count < OBDA_IL_SPEC_SCHEDULED_PER_DAY) {
                history->sched_count++;
            }
        }
        history->remote_active = true;
        history->remote_started_ms = now_ms;
        history->remote_confirmed = false;
        history->stop_attempted = false;
        history->stop_attempt_ms = 0u;
    }
    return OBDA_OK;
}

/* ---- Condition checks ---- */

typedef struct {
    const obda_il_vehicle_t *v;
    const obda_il_config_t *cfg;
    uint64_t now;
} ctx_t;

static obda_tristate_t state_flag(const ctx_t *c, const obda_il_flag_t *flag)
{
    return flag_value(flag, c->cfg->state_max_age_ms, c->now);
}

/* UNLOCK: "engine off for the last 60 s, or ignition off". A running engine always denies. */
static obda_il_reason_t check_engine_off_or_ignition_off(const ctx_t *c)
{
    obda_tristate_t engine = state_flag(c, &c->v->engine_running);
    if (engine == OBDA_YES) {
        return OBDA_IL_ENGINE_RUNNING;
    }
    if (state_flag(c, &c->v->ignition_on) == OBDA_NO) {
        return OBDA_IL_ALLOW;
    }
    if (engine != OBDA_NO || !c->v->engine_off_since_valid || c->v->engine_off_since_ms > c->now) {
        return OBDA_IL_ENGINE_STATE_UNKNOWN;
    }
    if (c->now - c->v->engine_off_since_ms < (uint64_t)c->cfg->unlock_engine_off_ms) {
        return OBDA_IL_ENGINE_OFF_TOO_RECENT;
    }
    return OBDA_IL_ALLOW;
}

static obda_il_reason_t check_flag(const ctx_t *c, const obda_il_flag_t *flag, obda_il_reason_t if_no,
                                   obda_il_reason_t if_unknown)
{
    switch (state_flag(c, flag)) {
    case OBDA_YES:
        return OBDA_IL_ALLOW;
    case OBDA_NO:
        return if_no;
    case OBDA_UNKNOWN:
    default:
        return if_unknown;
    }
}

static obda_il_reason_t check_battery(const ctx_t *c)
{
    const obda_il_vehicle_t *v = c->v;
    if (!v->battery_valid || !fresh(v->battery_at_ms, c->cfg->battery_max_age_ms, c->now) ||
        v->battery_mv < OBDA_POWER_SUPPLY_MIN_MV || v->battery_mv > OBDA_POWER_SUPPLY_MAX_MV) {
        return OBDA_IL_BATTERY_UNKNOWN;
    }
    return v->battery_mv >= c->cfg->start_min_battery_mv ? OBDA_IL_ALLOW : OBDA_IL_BATTERY_LOW;
}

/* Time since an earlier event; 0 when the stamp lies in the future (treated as "just now"). */
static uint64_t since(uint64_t at_ms, uint64_t now_ms)
{
    return at_ms <= now_ms ? now_ms - at_ms : 0u;
}

static obda_il_reason_t check_limits(const obda_il_request_t *req, const obda_il_config_t *cfg,
                                     const obda_il_history_t *h, uint64_t now)
{
    obda_cmd_id_t id = req->cmd->id;
    obda_il_class_t cls = obda_il_cmd_class(id);
    if (id == OBDA_CMD_ENGINE_STOP) {
        return OBDA_IL_ALLOW; /* stopping is never delayed by a cooldown */
    }
    if ((h->class_seen & (1u << (unsigned)cls)) != 0u && since(h->class_last_ms[cls], now) < cfg->cooldown_ms[cls]) {
        return OBDA_IL_COOLDOWN;
    }
    if (id != OBDA_CMD_ENGINE_START) {
        return OBDA_IL_ALLOW;
    }
    if (h->history_lost && since(h->init_ms, now) < cfg->start_cooldown_ms) {
        return OBDA_IL_START_HISTORY_UNKNOWN;
    }
    if (h->has_last_start && h->start_streak >= cfg->start_streak &&
        since(h->last_start_ms, now) < cfg->start_cooldown_ms) {
        return OBDA_IL_START_STREAK_COOLDOWN;
    }
    if (req->scheduled) {
        size_t n = cfg->scheduled_per_day;
        if ((size_t)h->sched_count >= n && since(h->sched_ms[n - 1u], now) < OBDA_IL_DAY_MS) {
            return OBDA_IL_SCHEDULED_DAILY_LIMIT;
        }
    }
    return OBDA_IL_ALLOW;
}

/* ---- Evaluation ---- */

/* A stop attempt less than OBDA_IL_STOP_RETRY_MS ago. A stamp in the future (clock fault) counts as
 * long ago: stopping a stationary car is the safe side. */
static bool stop_retry_pending(const obda_il_history_t *h, uint64_t now)
{
    return h->remote_active && h->stop_attempted && h->stop_attempt_ms <= now &&
           now - h->stop_attempt_ms < (uint64_t)OBDA_IL_STOP_RETRY_MS;
}

/* LOCK (owner decision 2026-12-24): with the ignition a fresh "off" and no source reporting
 * motion, standstill needs no GNSS. Every other command keeps obda_il_speed_state. */
static obda_il_speed_state_t lock_still(const ctx_t *c)
{
    obda_il_speed_state_t st = obda_il_speed_state(c->v, c->cfg, c->now);
    if (st == OBDA_IL_SPEED_STATE_UNKNOWN && state_flag(c, &c->v->ignition_on) == OBDA_NO) {
        return OBDA_IL_SPEED_STATE_STILL;
    }
    return st;
}

static obda_il_reason_t speed_reason(obda_il_speed_state_t st)
{
    switch (st) {
    case OBDA_IL_SPEED_STATE_STILL:
        return OBDA_IL_ALLOW;
    case OBDA_IL_SPEED_STATE_MOVING:
        return OBDA_IL_SPEED_NOT_ZERO;
    case OBDA_IL_SPEED_STATE_UNKNOWN:
    default:
        return OBDA_IL_SPEED_UNKNOWN;
    }
}

/* The brake must read a fresh "not pressed" when the install has a brake input (or the start
 * path requires one). Without an input there is nothing to read. */
static obda_il_reason_t check_brake_released(const ctx_t *c, bool required)
{
    if (!required && (c->v->sources & OBDA_IL_SRC_BRAKE) == 0u) {
        return OBDA_IL_ALLOW;
    }
    switch (state_flag(c, &c->v->brake_pressed)) {
    case OBDA_NO:
        return OBDA_IL_ALLOW;
    case OBDA_YES:
        return OBDA_IL_BRAKE_PRESSED;
    case OBDA_UNKNOWN:
    default:
        return OBDA_IL_BRAKE_UNKNOWN;
    }
}

static bool brake_required(const obda_il_config_t *cfg)
{
    return cfg->start_module.kind == OBDA_SM_DIRECT_RELAY && cfg->start_module.has_brake_input;
}

/* Once the engine runs (ignition on), something must be able to confirm standstill, or neither
 * ENGINE_STOP nor the auto-stop could ever run (finding A, owner decision 2026-12-24). */
static bool standstill_provable(uint8_t sources)
{
    return (sources & OBDA_IL_SRC_CAR_SPEED) != 0u ||
           ((sources & OBDA_IL_SRC_GNSS) != 0u && (sources & OBDA_IL_SRC_BRAKE) != 0u);
}

/* The conditions a command needs (spec minimum, the profile's additions, and for ENGINE_START
 * gear/hood when the profile can read them). UNSUPPORTED_PROFILE / PROFILE_INVALID when the
 * profile cannot run it. */
static obda_il_reason_t conditions_needed(const obda_cmd_def_t *cmd, const obda_il_config_t *cfg,
                                          const obda_profile_t *profile, uint32_t *need_out)
{
    bool engine_cmd = cmd->id == OBDA_CMD_ENGINE_START || cmd->id == OBDA_CMD_ENGINE_STOP;
    bool module_path = engine_cmd && cfg->start_module.kind != OBDA_SM_NONE;
    const obda_profile_action_t *action = obda_profile_action(profile, cmd->id);
    uint32_t caps = profile != NULL ? profile->caps : 0u;
    if (!module_path && (action == NULL || !action->verified)) {
        return OBDA_IL_UNSUPPORTED_PROFILE;
    }
    /* Module path: a profile action, when present and verified, may only add conditions. */
    uint32_t declared = (action != NULL && action->verified) ? action->preconditions : 0u;
    if ((declared & ~OBDA_PRECOND_ALL) != 0u || (caps & ~OBDA_PROFILE_CAP_ALL) != 0u) {
        return OBDA_IL_PROFILE_INVALID;
    }
    bool manual = cfg->transmission == OBDA_IL_TRANS_MANUAL;
    /* Effective conditions: the spec minimum, plus what the profile adds, plus (ENGINE_START)
     * gear and hood whenever the profile can read them ("if checkable"). Never fewer. */
    uint32_t need = obda_precond_required(cmd->id) | declared;
    if (cmd->id == OBDA_CMD_ENGINE_START) {
        if ((caps & OBDA_PROFILE_CAP_GEAR) != 0u && !manual) {
            need |= OBDA_PRECOND_GEAR_PARK;
        }
        if ((caps & OBDA_PROFILE_CAP_HOOD) != 0u) {
            need |= OBDA_PRECOND_HOOD_CLOSED;
        }
        if (manual) {
            need &= ~OBDA_PRECOND_GEAR_PARK; /* no P on a manual car: the reservation replaces it */
        }
    }
    if (cmd->requires_standstill) {
        need |= OBDA_PRECOND_SPEED_ZERO; /* whitelist flag, independent of the profile table */
    }
    *need_out = need;
    return OBDA_IL_ALLOW;
}

/* Gear, manual reservation, doors and hood as `need` says; a hood read open always refuses
 * ENGINE_START, readable by the profile or not (a wired hood pin). */
static obda_il_reason_t check_body_state(const ctx_t *c, obda_cmd_id_t id, uint32_t need)
{
    const obda_il_vehicle_t *v = c->v;
    obda_il_reason_t r = OBDA_IL_ALLOW;
    if ((need & OBDA_PRECOND_GEAR_PARK) != 0u &&
        (r = check_flag(c, &v->gear_park, OBDA_IL_GEAR_NOT_PARK, OBDA_IL_GEAR_UNKNOWN)) != OBDA_IL_ALLOW) {
        return r;
    }
    if (id == OBDA_CMD_ENGINE_START && c->cfg->transmission == OBDA_IL_TRANS_MANUAL) {
        if ((r = check_flag(c, &v->handbrake_on, OBDA_IL_HANDBRAKE_OFF, OBDA_IL_HANDBRAKE_UNKNOWN)) != OBDA_IL_ALLOW) {
            return r;
        }
        if (!v->mt_reserved) {
            return OBDA_IL_MT_NOT_RESERVED;
        }
    }
    if ((need & OBDA_PRECOND_DOORS_CLOSED) != 0u &&
        (r = check_flag(c, &v->doors_closed, OBDA_IL_DOORS_OPEN, OBDA_IL_DOORS_UNKNOWN)) != OBDA_IL_ALLOW) {
        return r;
    }
    if ((need & OBDA_PRECOND_HOOD_CLOSED) != 0u) {
        if ((r = check_flag(c, &v->hood_closed, OBDA_IL_HOOD_OPEN, OBDA_IL_HOOD_UNKNOWN)) != OBDA_IL_ALLOW) {
            return r;
        }
    } else if (id == OBDA_CMD_ENGINE_START && state_flag(c, &v->hood_closed) == OBDA_NO) {
        return OBDA_IL_HOOD_OPEN;
    }
    return OBDA_IL_ALLOW;
}

obda_il_reason_t obda_il_evaluate(const obda_il_input_t *in)
{
    if (in == NULL || in->request == NULL || in->vehicle == NULL || in->config == NULL || in->history == NULL) {
        return OBDA_IL_INVALID_ARG;
    }
    if (obda_il_config_check(in->config) != OBDA_OK) {
        return OBDA_IL_INVALID_ARG;
    }
    const obda_il_request_t *req = in->request;
    const obda_cmd_def_t *cmd = req->cmd;
    if (cmd == NULL || obda_cmd_get(cmd->id) != cmd) {
        return OBDA_IL_NOT_WHITELISTED; /* only pointers into the compiled table are accepted */
    }
    if (req->scheduled && cmd->id != OBDA_CMD_ENGINE_START) {
        return OBDA_IL_INVALID_ARG;
    }
    const obda_il_config_t *cfg = in->config;
    const obda_il_history_t *h = in->history;
    uint64_t now = in->now_ms;

    if (!cmd->actuates) {
        return check_limits(req, cfg, h, now); /* STATUS, LOCATE: no vehicle interlock */
    }

    bool engine_cmd = cmd->id == OBDA_CMD_ENGINE_START || cmd->id == OBDA_CMD_ENGINE_STOP;
    bool module_path = engine_cmd && cfg->start_module.kind != OBDA_SM_NONE;
    uint32_t need = 0u;
    obda_il_reason_t r = conditions_needed(cmd, cfg, in->profile, &need);
    if (r != OBDA_IL_ALLOW) {
        return r;
    }
    if (engine_cmd && !cfg->remote_start_module_present) {
        return OBDA_IL_NO_REMOTE_START_MODULE;
    }
    const obda_il_vehicle_t *v = in->vehicle;
    bool manual = cfg->transmission == OBDA_IL_TRANS_MANUAL;
    if (cmd->id == OBDA_CMD_ENGINE_START) {
        if (cfg->transmission == OBDA_IL_TRANS_UNKNOWN) {
            return OBDA_IL_TRANSMISSION_UNKNOWN;
        }
        if (manual && (!module_path || !cfg->start_module.supports_manual || !cfg->manual_start_opt_in)) {
            return OBDA_IL_MANUAL_UNSUPPORTED;
        }
        if (module_path && cfg->start_module.kind == OBDA_SM_DIRECT_RELAY && !cfg->start_module.hw_runtime_limit) {
            return OBDA_IL_RELAY_HW_LIMIT_MISSING;
        }
        if (!standstill_provable(v->sources)) {
            return OBDA_IL_STANDSTILL_UNPROVABLE;
        }
    }
    if ((unsigned)v->power_state >= (unsigned)OBDA_POWER_CUTOFF) {
        return OBDA_IL_POWER_CUTOFF; /* CUTOFF, or a value outside the enum */
    }

    const ctx_t c = {v, cfg, now};
    if ((need & OBDA_PRECOND_SPEED_ZERO) != 0u) {
        obda_il_speed_state_t st;
        if (cmd->id == OBDA_CMD_ENGINE_STOP && h->remote_active) {
            st = obda_il_own_still(v, cfg, h->remote_started_ms, now); /* our own session only */
        } else if (cmd->id == OBDA_CMD_LOCK) {
            st = lock_still(&c);
        } else {
            st = obda_il_speed_state(v, cfg, now); /* START, UNLOCK, MIRROR_*: strict */
        }
        if ((r = speed_reason(st)) != OBDA_IL_ALLOW) {
            return r;
        }
    }
    if ((need & OBDA_PRECOND_REMOTE_STARTED) != 0u && !h->remote_active) {
        return OBDA_IL_NOT_REMOTE_STARTED;
    }
    if ((need & OBDA_PRECOND_ENGINE_OFF_OR_IGNITION_OFF) != 0u) {
        /* UNLOCK while our own remote-started engine runs, inside our session, at the strict
         * standstill checked above (owner decision 2026-12-24). */
        bool own_engine =
            h->remote_active && h->remote_confirmed && state_flag(&c, &v->engine_running) == OBDA_YES;
        if (!own_engine && (r = check_engine_off_or_ignition_off(&c)) != OBDA_IL_ALLOW) {
            return r;
        }
    }
    if (cmd->id == OBDA_CMD_ENGINE_START) {
        /* Not in the SECURITY.md table; never crank a running engine (spec proposal). */
        if (h->remote_active) {
            return OBDA_IL_ENGINE_RUNNING;
        }
        switch (state_flag(&c, &v->engine_running)) {
        case OBDA_NO:
            break;
        case OBDA_YES:
            return OBDA_IL_ENGINE_RUNNING;
        case OBDA_UNKNOWN:
        default:
            return OBDA_IL_ENGINE_STATE_UNKNOWN;
        }
        if ((r = check_brake_released(&c, module_path && brake_required(cfg))) != OBDA_IL_ALLOW) {
            return r;
        }
    }
    if (module_path && cmd->id == OBDA_CMD_ENGINE_STOP && cfg->start_module.same_input_toggles) {
        /* The stop pulse is the start pulse: only with the engine read running. With a status
         * input, that input decides (finding D): the voltage alone may still read "running"
         * after the module ended its own run, and the pulse would then start the engine. */
        const obda_il_flag_t *running =
            cfg->start_module.has_status_input ? &v->module_running : &v->engine_running;
        switch (state_flag(&c, running)) {
        case OBDA_YES:
            break;
        case OBDA_NO:
            return OBDA_IL_ENGINE_NOT_RUNNING;
        case OBDA_UNKNOWN:
        default:
            return OBDA_IL_ENGINE_STATE_UNKNOWN;
        }
        if (stop_retry_pending(h, now)) {
            return OBDA_IL_COOLDOWN; /* the last stop pulse may still be taking effect */
        }
    }
    if ((r = check_body_state(&c, cmd->id, need)) != OBDA_IL_ALLOW) {
        return r;
    }
    if ((need & OBDA_PRECOND_BATTERY_OK) != 0u && (r = check_battery(&c)) != OBDA_IL_ALLOW) {
        return r;
    }
    if ((need & OBDA_PRECOND_GARAGE_WARNING_ACK) != 0u && req->garage_ack != OBDA_YES) {
        return OBDA_IL_GARAGE_ACK_MISSING;
    }
    return check_limits(req, cfg, h, now);
}

obda_il_reason_t obda_il_continue(const obda_cmd_def_t *cmd, const obda_il_vehicle_t *vehicle,
                                  const obda_il_config_t *cfg, const obda_profile_t *profile, uint64_t since_ms,
                                  uint64_t now_ms)
{
    if (cmd == NULL || obda_cmd_get(cmd->id) != cmd) {
        return OBDA_IL_NOT_WHITELISTED;
    }
    if (vehicle == NULL || cfg == NULL || obda_il_config_check(cfg) != OBDA_OK) {
        return OBDA_IL_INVALID_ARG;
    }
    if (!cmd->actuates) {
        return OBDA_IL_ALLOW;
    }
    uint32_t need = 0u;
    obda_il_reason_t r = conditions_needed(cmd, cfg, profile, &need);
    if (r != OBDA_IL_ALLOW) {
        return r;
    }
    const ctx_t c = {vehicle, cfg, now_ms};
    bool engine_cmd = cmd->id == OBDA_CMD_ENGINE_START || cmd->id == OBDA_CMD_ENGINE_STOP;
    obda_il_speed_state_t st;
    if (engine_cmd) {
        st = obda_il_own_still(vehicle, cfg, since_ms, now_ms); /* our own ignition may be on now */
    } else if (cmd->id == OBDA_CMD_LOCK) {
        st = lock_still(&c);
    } else {
        st = obda_il_speed_state(vehicle, cfg, now_ms);
    }
    if (st == OBDA_IL_SPEED_STATE_MOVING) {
        return OBDA_IL_SPEED_NOT_ZERO;
    }
    if ((need & OBDA_PRECOND_SPEED_ZERO) != 0u && st != OBDA_IL_SPEED_STATE_STILL) {
        return OBDA_IL_SPEED_UNKNOWN;
    }
    if (cmd->id == OBDA_CMD_ENGINE_START) {
        bool module_path = cfg->start_module.kind != OBDA_SM_NONE;
        if ((r = check_brake_released(&c, module_path && brake_required(cfg))) != OBDA_IL_ALLOW) {
            return r;
        }
        if (vehicle->brake_press_seen && vehicle->brake_press_ms >= since_ms) {
            return OBDA_IL_BRAKE_PRESSED; /* a short press between two samples */
        }
    }
    return check_body_state(&c, cmd->id, need);
}

/* ---- Remote-start session ---- */

obda_il_rs_action_t obda_il_remote_tick(obda_il_history_t *history, const obda_il_vehicle_t *vehicle,
                                        const obda_il_config_t *cfg, uint64_t now_ms)
{
    if (history == NULL || !history->remote_active) {
        return OBDA_IL_RS_IDLE;
    }
    if (vehicle == NULL || cfg == NULL || obda_il_config_check(cfg) != OBDA_OK) {
        /* Cannot judge anything: keep the session (so a later stop stays possible), never stop. */
        return OBDA_IL_RS_OVERDUE_UNSAFE;
    }
    obda_il_speed_state_t speed = obda_il_own_still(vehicle, cfg, history->remote_started_ms, now_ms);
    if (speed == OBDA_IL_SPEED_STATE_MOVING) {
        history->remote_active = false; /* a driver took over: never stop a moving car */
        return OBDA_IL_RS_ENDED_DRIVEN;
    }
    obda_tristate_t engine = flag_value(&vehicle->engine_running, cfg->state_max_age_ms, now_ms);
    if (engine == OBDA_YES) {
        history->remote_confirmed = true;
    }
    bool module_path = cfg->start_module.kind != OBDA_SM_NONE;
    if (module_path && !history->remote_confirmed) {
        /* Still cranking, or the module's own retries: wait up to confirm_ms, then give up. */
        bool window_over = history->remote_started_ms > now_ms ||
                           now_ms - history->remote_started_ms >= (uint64_t)cfg->start_module.confirm_ms;
        if (!window_over) {
            return OBDA_IL_RS_RUNNING;
        }
        if (engine != OBDA_YES) {
            history->remote_active = false; /* never seen running: no retry */
            return OBDA_IL_RS_START_FAILED;
        }
    }
    if (engine == OBDA_NO) {
        history->remote_active = false;
        return OBDA_IL_RS_ENDED_ENGINE_OFF;
    }
    if (history->stop_attempted && module_path && cfg->start_module.has_status_input &&
        flag_value(&vehicle->module_running, cfg->state_max_age_ms, now_ms) == OBDA_NO) {
        /* After our stop the module reports it no longer runs the engine: our session is over
         * (the key may run it now, which is not ours to stop). */
        history->remote_active = false;
        return OBDA_IL_RS_ENDED_ENGINE_OFF;
    }
    if (stop_retry_pending(history, now_ms)) {
        return OBDA_IL_RS_STOPPING; /* give the last stop time to take effect */
    }
    if (module_path && cfg->transmission == OBDA_IL_TRANS_MANUAL && !vehicle->mt_reserved) {
        /* Manual car: a door, the hood or the handbrake ended the reservation while the engine
         * runs with nobody at the key. Stop it (standstill confirmed), else alert. */
        return speed == OBDA_IL_SPEED_STATE_STILL ? OBDA_IL_RS_STOP_NOW : OBDA_IL_RS_OVERDUE_UNSAFE;
    }
    /* A start stamped in the future (clock fault) counts as already overdue: stopping a
     * stationary car is the safe side. */
    bool overdue = history->remote_started_ms > now_ms ||
                   now_ms - history->remote_started_ms >= (uint64_t)cfg->max_runtime_ms;
    if (!overdue) {
        return OBDA_IL_RS_RUNNING;
    }
    return speed == OBDA_IL_SPEED_STATE_STILL ? OBDA_IL_RS_STOP_NOW : OBDA_IL_RS_OVERDUE_UNSAFE;
}
