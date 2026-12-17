#include "obda_power.h"

#include <stddef.h>

/* sm->flags bits: which "since" timestamps are running, plus the latched supply-loss event. */
#define F_IGN_EVIDENCE (1u << 0)
#define F_HOLD_LOST (1u << 1)
#define F_BATT_LOW (1u << 2)
#define F_BATT_CUTOFF (1u << 3)
#define F_BATT_RECOVER (1u << 4)
#define F_SUPPLY_LOST (1u << 5)
#define F_BATT_ALL (F_BATT_LOW | F_BATT_CUTOFF | F_BATT_RECOVER)

/* A hysteresis this large would move a threshold across the neighbouring band. */
#define MAX_HYSTERESIS_MV 1000u

obda_vband_t obda_power_voltage_band(uint32_t battery_mv)
{
    if (battery_mv < OBDA_POWER_CUTOFF_MV) {
        return OBDA_VBAND_CUTOFF;
    }
    if (battery_mv < OBDA_POWER_LOW_BATT_MV) {
        return OBDA_VBAND_LOW;
    }
    if (battery_mv > OBDA_POWER_CHARGING_MV) {
        return OBDA_VBAND_CHARGING;
    }
    return OBDA_VBAND_NORMAL;
}

const char *obda_power_state_name(obda_power_state_t state)
{
    switch (state) {
    case OBDA_POWER_DRIVING:
        return "DRIVING";
    case OBDA_POWER_STANDBY:
        return "STANDBY";
    case OBDA_POWER_SLEEP:
        return "SLEEP";
    case OBDA_POWER_LOW_BATT:
        return "LOW_BATT";
    case OBDA_POWER_CUTOFF:
        return "CUTOFF";
    }
    return "INVALID";
}

const char *obda_power_reason_name(obda_power_reason_t reason)
{
    switch (reason) {
    case OBDA_POWER_REASON_NONE:
        return "NONE";
    case OBDA_POWER_REASON_IGNITION_ON:
        return "IGNITION_ON";
    case OBDA_POWER_REASON_IGNITION_OFF:
        return "IGNITION_OFF";
    case OBDA_POWER_REASON_PARK_TIMEOUT:
        return "PARK_TIMEOUT";
    case OBDA_POWER_REASON_BATTERY_LOW:
        return "BATTERY_LOW";
    case OBDA_POWER_REASON_BATTERY_CUTOFF:
        return "BATTERY_CUTOFF";
    case OBDA_POWER_REASON_BATTERY_RECOVERED:
        return "BATTERY_RECOVERED";
    }
    return "INVALID";
}

void obda_power_config_default(obda_power_config_t *cfg)
{
    if (cfg == NULL) {
        return;
    }
    cfg->ignition_on_ms = 5u * 1000u;
    cfg->ignition_off_ms = 30u * 1000u;
    cfg->charge_hold_hysteresis_mv = 300u;
    cfg->can_counts_as_ignition = true;
    cfg->battery_debounce_ms = 60u * 1000u;
    cfg->battery_recover_hysteresis_mv = 100u;
    cfg->standby_ms = OBDA_POWER_STANDBY_MS;
    cfg->sleep_timer_ms = 30u * 60u * 1000u;
    cfg->low_batt_timer_ms = 2u * 60u * 60u * 1000u;
}

static bool config_valid(const obda_power_config_t *cfg)
{
    return cfg->ignition_on_ms > 0u && cfg->ignition_off_ms > 0u && cfg->battery_debounce_ms > 0u &&
           cfg->standby_ms > 0u && cfg->sleep_timer_ms > 0u && cfg->low_batt_timer_ms > 0u &&
           cfg->charge_hold_hysteresis_mv < MAX_HYSTERESIS_MV &&
           cfg->battery_recover_hysteresis_mv < MAX_HYSTERESIS_MV;
}

obda_err_t obda_power_init(obda_power_sm_t *sm, const obda_power_config_t *cfg, uint64_t now_ms)
{
    obda_power_config_t chosen;

    if (sm == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (cfg == NULL) {
        obda_power_config_default(&chosen);
    } else {
        chosen = *cfg;
    }
    if (!config_valid(&chosen)) {
        return OBDA_ERR_INVALID_ARG;
    }

    *sm = (obda_power_sm_t){0};
    sm->cfg = chosen;
    sm->state = OBDA_POWER_STANDBY; /* never DRIVING without ignition evidence */
    sm->last_ms = now_ms;
    sm->parked_since_ms = now_ms;
    return OBDA_OK;
}

/*
 * Keeps a "condition has held since" timestamp: starts it when cond becomes true, clears it when
 * cond is false. Returns true once cond has held for at least hold_ms.
 */
static bool track(obda_power_sm_t *sm, uint8_t flag, uint64_t *since, bool cond, uint64_t now, uint32_t hold_ms)
{
    if (!cond) {
        sm->flags = (uint8_t)(sm->flags & ~flag);
        return false;
    }
    if ((sm->flags & flag) == 0u) {
        sm->flags = (uint8_t)(sm->flags | flag);
        *since = now;
    }
    return now - *since >= hold_ms;
}

static void clear_flags(obda_power_sm_t *sm, uint8_t flags)
{
    sm->flags = (uint8_t)(sm->flags & ~flags);
}

static void go(obda_power_sm_t *sm, obda_power_transition_t *t, obda_power_state_t to, obda_power_reason_t why)
{
    t->changed = true;
    t->from = sm->state;
    t->to = to;
    t->reason = why;
    sm->state = to;
    if (why != OBDA_POWER_REASON_PARK_TIMEOUT) {
        /* A new state needs a fresh debounce before the battery moves it again. */
        clear_flags(sm, F_BATT_ALL);
    }
}

static bool parked_long(const obda_power_sm_t *sm, uint64_t now)
{
    return now - sm->parked_since_ms >= sm->cfg.standby_ms;
}

obda_err_t obda_power_update(obda_power_sm_t *sm, const obda_power_input_t *in, obda_power_transition_t *out)
{
    obda_power_transition_t t;
    uint64_t now;
    bool voltage_ok;
    bool charging;
    bool can_ignition;

    if (sm == NULL || in == NULL || in->now_ms < sm->last_ms) {
        return OBDA_ERR_INVALID_ARG;
    }
    now = in->now_ms;
    sm->last_ms = now;
    t = (obda_power_transition_t){.changed = false, .from = sm->state, .to = sm->state};

    voltage_ok = in->battery_valid && in->battery_mv >= OBDA_POWER_SUPPLY_MIN_MV &&
                 in->battery_mv <= OBDA_POWER_SUPPLY_MAX_MV;
    if (in->battery_valid && in->battery_mv < OBDA_POWER_SUPPLY_MIN_MV) {
        if ((sm->flags & F_SUPPLY_LOST) == 0u) {
            sm->flags = (uint8_t)(sm->flags | F_SUPPLY_LOST);
            t.supply_lost = true;
        }
    } else if (voltage_ok) {
        clear_flags(sm, F_SUPPLY_LOST);
    }

    /* Only positive evidence counts: UNKNOWN CAN or an invalid reading is never ignition. */
    charging = voltage_ok && in->battery_mv > OBDA_POWER_CHARGING_MV;
    can_ignition = sm->cfg.can_counts_as_ignition && in->can_active == OBDA_YES;

    if (sm->state == OBDA_POWER_DRIVING) {
        bool hold = (voltage_ok && in->battery_mv >= OBDA_POWER_CHARGING_MV - sm->cfg.charge_hold_hysteresis_mv) ||
                    can_ignition || in->motion == OBDA_YES;

        if (track(sm, F_HOLD_LOST, &sm->ignition_hold_lost_since_ms, !hold, now, sm->cfg.ignition_off_ms)) {
            clear_flags(sm, F_HOLD_LOST | F_IGN_EVIDENCE);
            sm->parked_since_ms = now;
            go(sm, &t, OBDA_POWER_STANDBY, OBDA_POWER_REASON_IGNITION_OFF);
        }
        /* The battery bands do not apply while the engine runs (alternator, smart charging). */
        goto done;
    }

    if (track(sm, F_IGN_EVIDENCE, &sm->ignition_evidence_since_ms, charging || can_ignition, now,
              sm->cfg.ignition_on_ms)) {
        clear_flags(sm, F_IGN_EVIDENCE | F_HOLD_LOST);
        go(sm, &t, OBDA_POWER_DRIVING, OBDA_POWER_REASON_IGNITION_ON);
        goto done;
    }

    if (!voltage_ok) {
        /* No decision from a missing reading: restart every battery debounce. */
        clear_flags(sm, F_BATT_ALL);
    } else {
        uint32_t mv = in->battery_mv;
        uint32_t d = sm->cfg.battery_debounce_ms;
        bool cutoff = track(sm, F_BATT_CUTOFF, &sm->battery_cutoff_since_ms, mv < OBDA_POWER_CUTOFF_MV, now, d);
        bool low = track(sm, F_BATT_LOW, &sm->battery_low_since_ms, mv < OBDA_POWER_LOW_BATT_MV, now, d);
        bool recovered = track(sm, F_BATT_RECOVER, &sm->battery_recover_since_ms,
                               mv >= OBDA_POWER_LOW_BATT_MV + sm->cfg.battery_recover_hysteresis_mv, now, d);

        switch (sm->state) {
        case OBDA_POWER_STANDBY:
        case OBDA_POWER_SLEEP:
            if (cutoff) {
                go(sm, &t, OBDA_POWER_CUTOFF, OBDA_POWER_REASON_BATTERY_CUTOFF);
            } else if (low) {
                go(sm, &t, OBDA_POWER_LOW_BATT, OBDA_POWER_REASON_BATTERY_LOW);
            }
            break;
        case OBDA_POWER_LOW_BATT:
            if (cutoff) {
                go(sm, &t, OBDA_POWER_CUTOFF, OBDA_POWER_REASON_BATTERY_CUTOFF);
            } else if (recovered) {
                go(sm, &t, parked_long(sm, now) ? OBDA_POWER_SLEEP : OBDA_POWER_STANDBY,
                   OBDA_POWER_REASON_BATTERY_RECOVERED);
            }
            break;
        case OBDA_POWER_CUTOFF:
            /* PLAN 5.2: only the ignition wakes the device out of CUTOFF. */
            break;
        case OBDA_POWER_DRIVING:
            break;
        }
    }

    if (!t.changed && sm->state == OBDA_POWER_STANDBY && parked_long(sm, now)) {
        go(sm, &t, OBDA_POWER_SLEEP, OBDA_POWER_REASON_PARK_TIMEOUT);
    }

done:
    if (out != NULL) {
        *out = t;
    }
    return OBDA_OK;
}

obda_power_state_t obda_power_state(const obda_power_sm_t *sm)
{
    return sm == NULL ? OBDA_POWER_CUTOFF : sm->state;
}

obda_power_policy_t obda_power_policy(const obda_power_sm_t *sm)
{
    obda_power_policy_t p = {0};

    switch (obda_power_state(sm)) {
    case OBDA_POWER_DRIVING:
        p.modem_on = true;
        p.mqtt_connected = true;
        p.periodic_telemetry = true;
        p.obd_requests = true;
        break;
    case OBDA_POWER_STANDBY:
        p.modem_on = true;
        p.mqtt_connected = true;
        p.periodic_telemetry = true;
        break;
    case OBDA_POWER_SLEEP:
        p.modem_on = true; /* DRX: RI wakes on SMS or data */
        p.periodic_telemetry = true;
        p.deep_sleep = true;
        p.wake_sources = OBDA_POWER_WAKE_RI | OBDA_POWER_WAKE_IMU | OBDA_POWER_WAKE_TIMER | OBDA_POWER_WAKE_IGNITION;
        if (sm->cfg.can_counts_as_ignition) {
            p.wake_sources |= OBDA_POWER_WAKE_CAN;
        }
        p.timer_wake_ms = sm->cfg.sleep_timer_ms;
        break;
    case OBDA_POWER_LOW_BATT:
        p.modem_on = true; /* SMS/RI only */
        p.deep_sleep = true;
        /* The timer only checks the battery, so a draining battery still reaches CUTOFF. */
        p.wake_sources = OBDA_POWER_WAKE_RI | OBDA_POWER_WAKE_TIMER | OBDA_POWER_WAKE_IGNITION;
        p.timer_wake_ms = sm->cfg.low_batt_timer_ms;
        break;
    case OBDA_POWER_CUTOFF:
        p.deep_sleep = true;
        p.wake_sources = OBDA_POWER_WAKE_IGNITION;
        break;
    }
    return p;
}
