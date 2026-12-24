/*
 * Aftermarket remote-start modules wired to the device (docs/specs/remote-start-module.md).
 * SECURITY-REVIEW: this decides how an allowed ENGINE_START / ENGINE_STOP reaches the engine on
 * a car whose start path is a module instead of verified profile CAN steps.
 *
 * Pure C, no I/O. Three parts:
 *   1. the module spec: which module, how many (-) pulses start and stop it, pulse and gap
 *      length, output polarity, whether it has a "running" status output and a manual
 *      transmission (reservation) mode. Defaults per module come from the makers' installation
 *      guides and are all `unverified` until a bench check (docs/OWNER-ACTIONS.md);
 *   2. the manual-transmission reservation (obda_mt_*): the industry procedure that lets a
 *      remote start happen only after the driver left the car in neutral with the handbrake on;
 *   3. nothing else: the pulse runner and the executor routing are in obda_startmod_exec.h,
 *      the relay sequencer of the device's own start stage in obda_relay_start.h.
 *
 * DIRECT_RELAY is the T2 rev-B relay stage (docs/specs/remote-start-module.md §8): the device
 * itself switches IGN1, IGN2, ACC and the starter, with an iDatalink (ADS-AL-CA) immobilizer
 * bypass in its standard hardwire mode. Its input does not toggle (stop = every relay off), so a
 * stop is never refused for an engine read off; its own cranking is limited (crank_max_ms,
 * crank_attempts) and needs a brake input for the driver's takeover and a hardware runtime
 * timer the installer confirms (hw_runtime_limit). No manual gearbox on this stage.
 *
 * Rules that the interlock (obda_interlock.h) and the plan builder (obda_cmd_plan.h) apply with
 * this spec, and why:
 *   - no start pulse while any fresh source says the engine runs, and no stop pulse unless a
 *     fresh source says it runs: on most modules one input toggles, so a "start" pulse stops a
 *     running engine and a "stop" pulse starts a stopped one;
 *   - no automatic retry: a start that is not confirmed within confirm_ms ends the session
 *     (obda_il_remote_tick START_FAILED). The module's own crank limits stay in charge;
 *   - a manual-transmission car starts only through a module with a reservation mode, with the
 *     reservation held (obda_mt_*) and the handbrake read on.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    OBDA_SM_NONE = 0,       /* no module: the start path is the profile's CAN steps, if any */
    OBDA_SM_DIRECTED,       /* Directed (Viper, Avital, Python) 4x05 family: (-) remote start input */
    OBDA_SM_COMPUSTAR,      /* Compustar / Firstech CM800-S family: (-) start input */
    OBDA_SM_GENERIC_PULSE,  /* any module with a (-) pulse start input; every value set by the installer */
    OBDA_SM_DIRECT_RELAY,   /* the device's own relay stage (T2 rev-B) + iDatalink bypass; `unverified` */
    OBDA_SM_KIND_COUNT
} obda_sm_kind_t;

/* Stable name for logs and config ("DIRECTED", ...); "INVALID" outside the enum. */
const char *obda_sm_kind_name(obda_sm_kind_t kind);

/* Limits a spec must keep (obda_sm_spec_check). */
#define OBDA_SM_MAX_PULSES 5u
#define OBDA_SM_PULSE_MIN_MS 50u
#define OBDA_SM_PULSE_MAX_MS 3000u
#define OBDA_SM_GAP_MIN_MS 50u
#define OBDA_SM_GAP_MAX_MS 3000u
#define OBDA_SM_CONFIRM_MIN_MS 5000u
#define OBDA_SM_CONFIRM_MAX_MS 60000u
/* DIRECT_RELAY limits. The starter is never held longer than OBDA_SM_CRANK_MAX_MS by firmware;
 * the rev-B stage adds a hardware limit of its own (proposal, docs). */
#define OBDA_SM_CRANK_MIN_MS 300u
#define OBDA_SM_CRANK_MAX_MS 4000u
#define OBDA_SM_CRANK_ATTEMPTS_MAX 3u
#define OBDA_SM_REST_MIN_MS 5000u
#define OBDA_SM_REST_MAX_MS 30000u
#define OBDA_SM_PRIME_MAX_MS 5000u
#define OBDA_SM_BYPASS_MAX_MS 5000u

typedef struct {
    obda_sm_kind_t kind;
    uint8_t start_pulses;   /* 1..OBDA_SM_MAX_PULSES */
    uint8_t stop_pulses;    /* 1..OBDA_SM_MAX_PULSES */
    uint16_t pulse_ms;      /* active time of one pulse */
    uint16_t gap_ms;        /* inactive time between pulses and after the last one */
    bool output_active_low; /* (-) input: the device pulls it to ground */
    /* The same input stops a running engine (true for every module found so far). The plan
     * builder then refuses a stop pulse unless the engine is read running. */
    bool same_input_toggles;
    /* The module has a manual-transmission (reservation) mode. Without it a manual car is never
     * started through this module. */
    bool supports_manual;
    /* Wired "engine running" status output of the module (device input). */
    bool has_status_input;
    bool status_active_low;
    /* Time from the first pulse to a confirmed running engine (cranking, the module's own
     * retries); OBDA_SM_CONFIRM_MIN_MS..OBDA_SM_CONFIRM_MAX_MS. */
    uint32_t confirm_ms;
    /* DIRECT_RELAY only (zero for the others). */
    bool has_bypass;          /* iDatalink in standard hardwire mode on the BYPASS output */
    uint16_t bypass_ms;       /* bypass on before the ignition: 0..OBDA_SM_BYPASS_MAX_MS */
    uint16_t prime_ms;        /* IGN on before the starter (fuel pump, gauges): 0..OBDA_SM_PRIME_MAX_MS */
    uint16_t crank_max_ms;    /* longest starter run: OBDA_SM_CRANK_MIN_MS..OBDA_SM_CRANK_MAX_MS */
    uint16_t crank_rest_ms;   /* pause between attempts: OBDA_SM_REST_MIN_MS..OBDA_SM_REST_MAX_MS */
    uint8_t crank_attempts;   /* starter runs within one ENGINE_START: 1..OBDA_SM_CRANK_ATTEMPTS_MAX */
    bool has_brake_input;     /* required: pressing the brake at standstill hands the car over */
    /* The installer confirmed the stage's hardware runtime timer is fitted (it cuts IGN/START
     * without the firmware). Firmware cannot check hardware: without this, ENGINE_START is
     * refused (RELAY_HW_LIMIT_MISSING). Default false. */
    bool hw_runtime_limit;
} obda_sm_spec_t;

/*
 * Defaults for a module, from its installation guide. EVERY value is `unverified` until a bench
 * check with that module (docs/OWNER-ACTIONS.md "Асаах модуль"), and the installer must program
 * the module's own option (pulse count) to match:
 *   DIRECTED:  1 pulse to start, the same 1 pulse to stop; status output (-) while running;
 *              manual-transmission (reservation) mode in the family's guides.
 *   COMPUSTAR: 3 pulses (the module's default, option 1-11 gives 2 or 1); status output (-);
 *              automatic transmission only (supports_manual false).
 *   GENERIC_PULSE: 1 pulse, no status input, no manual mode: the installer sets the rest.
 *   DIRECT_RELAY: no pulses (start/stop 1 for the checks), not toggling, status input = the
 *              stage's tach comparator, NO manual mode (nothing holds IGN when the driver removes
 *              the key: needs an ignition takeover first), bypass 2 s, prime 2 s, crank at most
 *              2 s, 2 attempts 10 s apart, brake input required, hardware runtime timer not yet
 *              confirmed (hw_runtime_limit false: the installer sets it).
 *   NONE: zeroed spec with kind NONE.
 * OBDA_ERR_INVALID_ARG for NULL or a kind outside the enum (out is zeroed then).
 */
obda_err_t obda_sm_spec_default(obda_sm_kind_t kind, obda_sm_spec_t *out);

/* OBDA_OK for kind NONE, or a known kind with every value inside the limits above; else INVALID_ARG. */
obda_err_t obda_sm_spec_check(const obda_sm_spec_t *spec);

/* ---- Manual-transmission reservation ---- */

/*
 * The usual aftermarket procedure ("reservation mode"): with the engine running, the car still,
 * the gear in neutral and the handbrake on, the driver gets out and closes the doors. Only then
 * is the car "reserved", and only a reserved car may be started remotely. Opening any door,
 * opening the hood, releasing the handbrake, moving, or any of these turning unknown, cancels
 * it. Neutral cannot be read on most manual cars: it is the driver's part of the procedure,
 * which is why the reservation needs the driver to leave the car with the engine running (a car
 * left in gear would have stalled or moved).
 *
 * Inputs are the fresh values the device has at now_ms (UNKNOWN when not fresh or not readable).
 * Kept in RAM: a cold boot starts at IDLE, so a reboot never leaves a car reserved.
 */
typedef enum {
    OBDA_MT_IDLE = 0, /* not reserved */
    OBDA_MT_EXITING,  /* engine running, handbrake on, a door opened: waiting for the doors to close */
    OBDA_MT_RESERVED, /* the driver left as the procedure says: a remote start may follow */
} obda_mt_state_t;

/* Driver's time to get out and close the door; `unverified` default. */
#define OBDA_MT_DEFAULT_EXIT_WINDOW_MS 60000u
#define OBDA_MT_EXIT_WINDOW_MAX_MS 300000u

typedef struct {
    obda_tristate_t engine_running;
    obda_tristate_t handbrake_on;
    obda_tristate_t doors_closed;
    obda_tristate_t hood_closed;  /* UNKNOWN when the car cannot report it and hood_readable is false */
    bool hood_readable;           /* the car reports the hood: then UNKNOWN cancels too */
    obda_tristate_t still;        /* YES = confirmed standstill (obda_il_speed_state STILL) */
} obda_mt_inputs_t;

typedef struct {
    obda_mt_state_t state;
    uint64_t since_ms; /* entry into the current state */
    uint32_t exit_window_ms;
} obda_mt_resv_t;

/* exit_window_ms 0 = default; above OBDA_MT_EXIT_WINDOW_MAX_MS is refused. INVALID_ARG for NULL. */
obda_err_t obda_mt_init(obda_mt_resv_t *resv, uint32_t exit_window_ms, uint64_t now_ms);

/* Advances the reservation with the current inputs; returns the new state (IDLE for NULL). */
obda_mt_state_t obda_mt_update(obda_mt_resv_t *resv, const obda_mt_inputs_t *in, uint64_t now_ms);

/* Cancels the reservation (e.g. after a remote session ended with a stop). */
void obda_mt_cancel(obda_mt_resv_t *resv, uint64_t now_ms);

static inline bool obda_mt_reserved(const obda_mt_resv_t *resv)
{
    return resv != 0 && resv->state == OBDA_MT_RESERVED;
}

#ifdef __cplusplus
}
#endif
