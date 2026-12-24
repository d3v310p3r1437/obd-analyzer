/*
 * Sequencer of the device's own remote-start relay stage (T2 rev-B, OBDA_SM_DIRECT_RELAY).
 * SECURITY-REVIEW. Every timing and threshold is `unverified`: nothing here ran on a car or a
 * bench (docs/specs/remote-start-module.md §8, docs/OWNER-ACTIONS.md "Реле асаах шат").
 *
 * Outputs (relay coils through the driver, BYPASS to the iDatalink's (-) ground-when-running
 * input in standard hardwire mode):
 *   IGN1, IGN2, ACC, START, BYPASS.
 * START is wired after IGN1 on the board, so it can never crank with the ignition off.
 *
 * Start (plan.relay.start):
 *   1. every output off;
 *   2. BYPASS on (if fitted), wait bypass_ms; IGN1 + IGN2 on (ACC off), wait prime_ms;
 *   3. up to `attempts` times: refuse to crank when the battery is unknown or below
 *      battery_min_mv (LOW_BATTERY, all off), or when the engine already reads running (stop
 *      trying, it runs); run START for at most crank_max_ms, releasing it as soon as the
 *      engine reads running; check START reads back off (else FAULT, all off); running ->
 *      ACC on, outputs stay latched (RUNNING); otherwise rest rest_ms and try again;
 *   4. never running -> every output off (NOT_STARTED). No retry after that: the interlock
 *      closes the session (START_FAILED) and its start limits apply to any new command.
 * Throughout (review 2026-12-24): the optional may_continue port is asked before every output
 * goes on and every OBDA_RELAY_POLL_MS of every wait and crank; false releases every output
 * (ABORTED). A start takes up to ~18-82 s, long enough for a door, the hood or the brake.
 * Stop: every output off (STOPPED). The engine stops with the ignition unless the key is on.
 *
 * Takeover: while the outputs are latched, the brake pressed at a confirmed standstill
 * releases every output (obda_relay_on_brake). With the key in ON the engine keeps running on
 * the key; without the key it stops (the usual remote-starter rule). Never while moving. The
 * standstill for this comes from obda_il_takeover_still: the first press after a start, before
 * any motion, counts (an automatic cannot leave P without it).
 *
 * Pure C: outputs, readback, sleep and the engine/battery feedback are ports (GPIO and the
 * vehicle state on the device, fakes in the host tests).
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "obda_cmd_plan.h"
#include "obda_err.h"
#include "obda_sms.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    OBDA_RELAY_IGN1 = 0,
    OBDA_RELAY_IGN2,
    OBDA_RELAY_ACC,
    OBDA_RELAY_START,
    OBDA_RELAY_BYPASS,
    OBDA_RELAY_COUNT
} obda_relay_out_t;

typedef struct {
    void *user;
    obda_err_t (*set)(void *user, obda_relay_out_t out, bool on);
    /* Output readback (rev-B reads the IGN1 and START contacts). NULL = none; else OK + *on. */
    obda_err_t (*read_back)(void *user, obda_relay_out_t out, bool *on);
    void (*sleep_ms)(void *user, uint32_t ms);
    /* Fresh engine state (tach comparator / vehicle state): YES, NO or UNKNOWN. */
    obda_tristate_t (*engine)(void *user);
    /* Fresh battery voltage; false when unknown. */
    bool (*battery_mv)(void *user, uint32_t *mv);
    /* Optional re-check of the vehicle while a start runs (obda_il_continue on the device: brake,
     * doors, hood, motion, a condition turned unknown). Asked before the bypass and the ignition,
     * every OBDA_RELAY_POLL_MS during every wait and every crank. false = stop now: every output
     * off, ABORTED. NULL = none. */
    bool (*may_continue)(void *user);
} obda_relay_port_t;

typedef enum {
    OBDA_RELAY_RUN_RUNNING = 0, /* engine read running, outputs latched (ACC on) */
    OBDA_RELAY_RUN_STOPPED,     /* every output off */
    OBDA_RELAY_RUN_NOT_STARTED, /* attempts used up, every output off */
    OBDA_RELAY_RUN_LOW_BATTERY, /* battery unknown or low before a crank, every output off */
    OBDA_RELAY_RUN_FAULT,       /* readback says START stuck on: every output off */
    OBDA_RELAY_RUN_IO,          /* the port refused a level: every output off (best effort) */
    OBDA_RELAY_RUN_INVALID,     /* bad plan or port: nothing moved */
    OBDA_RELAY_RUN_ABORTED,     /* may_continue said stop: every output off */
} obda_relay_run_t;

const char *obda_relay_run_name(obda_relay_run_t r);

/* Poll interval while cranking. */
#define OBDA_RELAY_POLL_MS 50u

/* Latched outputs with the engine not read running for this long are released (stall). */
#define OBDA_RELAY_STALL_MS 5000u

typedef struct {
    obda_relay_port_t port;
    bool latched; /* outputs held by a start (RUNNING) */
    obda_relay_run_t last;
    uint64_t running_seen_ms; /* last time a tick saw the engine running while latched */
} obda_relay_t;

/* OBDA_ERR_INVALID_ARG for NULL or a port without set/sleep_ms/engine/battery_mv. */
obda_err_t obda_relay_init(obda_relay_t *r, const obda_relay_port_t *port);

/* Runs one RELAY_SEQ plan (ENGINE_START or ENGINE_STOP), checked first (limits as in obda_startmod.h). */
obda_relay_run_t obda_relay_run(obda_relay_t *r, const obda_cmd_plan_t *plan);

/* Every output off, latched cleared (session ended, engine off, start failed). */
void obda_relay_release(obda_relay_t *r);

/* Takeover: releases the outputs when latched, brake YES and standstill YES. Returns true if it did. */
bool obda_relay_on_brake(obda_relay_t *r, obda_tristate_t brake_pressed, obda_tristate_t still);

/* Once a second while latched: releases every output when the engine has not read running for
 * OBDA_RELAY_STALL_MS (a stalled engine must not leave the ignition on). Returns true if it did.
 * A clock going backwards counts as a stall. */
bool obda_relay_tick(obda_relay_t *r, uint64_t now_ms);

/* The pipeline's executor port result for a run. */
obda_sms_status_t obda_relay_run_status(obda_relay_run_t r);

#ifdef __cplusplus
}
#endif
