/*
 * Vehicle safety interlocks for remote commands (SECURITY.md section 2, CLAUDE.md rules 2-4).
 * SECURITY-REVIEW: this decides whether a verified command may act on the car.
 *
 * Pure C, no I/O and no clock of its own: the caller passes a snapshot of the vehicle state, the
 * device config, the command history and a monotonic millisecond time (RTC clock, never wraps,
 * the same time base as obda_power). The answer is ALLOW or one specific reason.
 *
 * Call order on the device, after obda_sms_verify / obda_mqtt_verify returned OK and the counter
 * was committed:
 *   1. obda_rate_window_try for the kid (obda_cmd_limits.h);
 *   2. obda_cmd_gate (obda_cmd_plan.h) = obda_il_evaluate + obda_cmd_plan_build;
 *   3. only on ALLOW hand the plan to the executor, then obda_il_history_record.
 *
 * Fail-safe (CLAUDE.md rule 3, SECURITY.md section 2 "PRECONDITION_UNKNOWN"): a value that was
 * never read, that is older than its max age, or whose timestamp lies in the future counts as
 * unknown, and unknown denies every body, start and stop command. A zero-initialised vehicle
 * snapshot therefore denies everything that acts on the car.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_cmd.h"
#include "obda_err.h"
#include "obda_power.h"
#include "obda_profile.h"
#include "obda_sms.h"
#include "obda_startmod.h"

#ifdef __cplusplus
extern "C" {
#endif

/* ---- Limits fixed by SECURITY.md section 2. A config may be stricter, never looser. ---- */
#define OBDA_IL_SPEC_START_MIN_BATTERY_MV 12000u            /* battery >= 12.0 V */
#define OBDA_IL_SPEC_UNLOCK_ENGINE_OFF_MS 60000u            /* engine off for the last 60 s */
#define OBDA_IL_SPEC_MAX_RUNTIME_MS (15u * 60u * 1000u)     /* remote start runs <= 15 min */
#define OBDA_IL_SPEC_START_STREAK 2u                        /* after 2 starts in a row ... */
#define OBDA_IL_SPEC_START_COOLDOWN_MS (30u * 60u * 1000u)  /* ... wait 30 min */
#define OBDA_IL_SPEC_SCHEDULED_PER_DAY 3u                   /* scheduled starts <= 3 a day */
#define OBDA_IL_DAY_MS (24u * 60u * 60u * 1000u)            /* "a day" = rolling 24 h */

/* ---- Defaults to confirm on the bench (docs/OWNER-ACTIONS.md, P4-02). ---- */
#define OBDA_IL_DEFAULT_SPEED_MAX_AGE_MS 1000u   /* speed reading older than this = unknown */
#define OBDA_IL_DEFAULT_STATE_MAX_AGE_MS 2000u   /* ignition, engine, gear, doors, hood */
#define OBDA_IL_DEFAULT_BATTERY_MAX_AGE_MS 5000u /* battery voltage */
#define OBDA_IL_DEFAULT_GNSS_STILL_KMH_X10 10u   /* GNSS speed <= 1.0 km/h counts as still */
#define OBDA_IL_DEFAULT_COOLDOWN_QUERY_MS 1000u  /* STATUS, LOCATE */
#define OBDA_IL_DEFAULT_COOLDOWN_BODY_MS 2000u   /* LOCK, UNLOCK, MIRROR_* */
#define OBDA_IL_DEFAULT_COOLDOWN_START_MS 60000u /* ENGINE_START (ENGINE_STOP has none) */

/* Sanity caps for a config: a max age above this is refused, so is a looser GNSS threshold. */
#define OBDA_IL_MAX_AGE_CAP_MS 10000u
#define OBDA_IL_GNSS_STILL_CAP_KMH_X10 30u
#define OBDA_IL_COOLDOWN_CAP_MS (60u * 60u * 1000u)

/* After a stop attempt, the next stop (timer or remote, toggling module input) waits this long
 * for the engine to read off, so a second pulse never restarts an engine that is running down. */
#define OBDA_IL_STOP_RETRY_MS 10000u

/* What the install can read to prove standstill (obda_il_vehicle_t.sources). */
#define OBDA_IL_SRC_CAR_SPEED 0x01u /* the car's own speed (verified profile signal, CAN reads on) */
#define OBDA_IL_SRC_GNSS 0x02u      /* a GNSS receiver reports (fix or not) */
#define OBDA_IL_SRC_BRAKE 0x04u     /* a brake pedal switch input is wired */

typedef enum {
    OBDA_IL_ALLOW = 0,
    OBDA_IL_INVALID_ARG,          /* NULL argument, bad config or request: run nothing */
    OBDA_IL_NOT_WHITELISTED,      /* cmd is not an entry of the compiled whitelist */
    OBDA_IL_UNSUPPORTED_PROFILE,  /* no profile, or no verified action for this command */
    OBDA_IL_NO_REMOTE_START_MODULE,
    OBDA_IL_POWER_CUTOFF,         /* power state CUTOFF (or invalid): no actuation */
    OBDA_IL_SPEED_UNKNOWN,
    OBDA_IL_SPEED_NOT_ZERO,
    OBDA_IL_ENGINE_STATE_UNKNOWN,
    OBDA_IL_ENGINE_RUNNING,
    OBDA_IL_ENGINE_OFF_TOO_RECENT, /* UNLOCK: engine off for less than 60 s */
    OBDA_IL_GEAR_UNKNOWN,
    OBDA_IL_GEAR_NOT_PARK,
    OBDA_IL_DOORS_UNKNOWN,
    OBDA_IL_DOORS_OPEN,
    OBDA_IL_HOOD_UNKNOWN,
    OBDA_IL_HOOD_OPEN,
    OBDA_IL_BATTERY_UNKNOWN,
    OBDA_IL_BATTERY_LOW,
    OBDA_IL_GARAGE_ACK_MISSING,
    OBDA_IL_NOT_REMOTE_STARTED,   /* ENGINE_STOP of an engine this device did not start */
    OBDA_IL_COOLDOWN,             /* per-class minimum interval */
    OBDA_IL_START_STREAK_COOLDOWN, /* 2 starts in a row: wait 30 min */
    OBDA_IL_START_HISTORY_UNKNOWN, /* history lost (cold boot): wait one cooldown first */
    OBDA_IL_SCHEDULED_DAILY_LIMIT,
    OBDA_IL_PROFILE_INVALID,      /* malformed action: missing interlocks, bad ECU, too many steps */
    OBDA_IL_STEP_UNVERIFIED,      /* a step or its ECU is not verified (rule 7) */
    OBDA_IL_STEP_SERVICE,         /* a step uses a service outside the action list */
    OBDA_IL_WAKE_REQUIRED,        /* ignition not on and no verified wake frame (rule 4) */
    OBDA_IL_WAKE_UNVERIFIED,      /* the action has a wake frame that is not verified */
    OBDA_IL_TRANSMISSION_UNKNOWN, /* ENGINE_START: the install did not say automatic or manual */
    OBDA_IL_MANUAL_UNSUPPORTED,   /* manual car without a module that has a reservation mode */
    OBDA_IL_HANDBRAKE_UNKNOWN,
    OBDA_IL_HANDBRAKE_OFF,
    OBDA_IL_MT_NOT_RESERVED,      /* manual car: the driver did not leave it reserved (obda_mt_*) */
    OBDA_IL_ENGINE_NOT_RUNNING,   /* module stop pulse with the engine read off: it would start it */
    /* ENGINE_START: once the engine runs (ignition on) nothing could confirm standstill, so neither
     * the remote stop nor the 15 min auto-stop could ever run: no car speed source, and not both a
     * GNSS receiver and a brake input (2026-12-24). */
    OBDA_IL_STANDSTILL_UNPROVABLE,
    OBDA_IL_BRAKE_UNKNOWN,        /* brake input wired (or required) but no fresh reading */
    OBDA_IL_BRAKE_PRESSED,        /* someone is on the brake pedal (start, or during a sequence) */
    OBDA_IL_RELAY_HW_LIMIT_MISSING, /* relay stage: the installer did not confirm the hardware runtime timer */
    OBDA_IL_REASON_COUNT
} obda_il_reason_t;

/* Upper-case reason name ("ALLOW", "SPEED_UNKNOWN", ...); "INVALID" outside the enum. */
const char *obda_il_reason_name(obda_il_reason_t reason);

typedef enum {
    OBDA_IL_CAT_ALLOW = 0,
    OBDA_IL_CAT_UNKNOWN,     /* SECURITY.md PRECONDITION_UNKNOWN: a condition could not be read */
    OBDA_IL_CAT_FAILED,      /* a condition was read and is not met */
    OBDA_IL_CAT_UNSUPPORTED, /* this car/device cannot do it */
    OBDA_IL_CAT_BUSY,        /* try again later (cooldown, limit) */
    OBDA_IL_CAT_DENIED,
    OBDA_IL_CAT_ERROR,
} obda_il_category_t;

obda_il_category_t obda_il_reason_category(obda_il_reason_t reason);

/* Reply status for the SMS channel: ALLOW -> OK, UNKNOWN/FAILED -> PRECOND, ... */
obda_sms_status_t obda_il_reason_sms_status(obda_il_reason_t reason);

/* Command classes for cooldowns. */
typedef enum {
    OBDA_IL_CLASS_QUERY = 0, /* STATUS, LOCATE */
    OBDA_IL_CLASS_BODY,      /* LOCK, UNLOCK, MIRROR_* */
    OBDA_IL_CLASS_ENGINE,    /* ENGINE_START, ENGINE_STOP */
    OBDA_IL_CLASS_COUNT
} obda_il_class_t;

/* Class of a command id; OBDA_IL_CLASS_COUNT for ids outside the enum. */
obda_il_class_t obda_il_cmd_class(obda_cmd_id_t id);

/* ---- Vehicle state snapshot ---- */

/* A yes/no condition and when it was read. value UNKNOWN = never read or read failed. */
typedef struct {
    obda_tristate_t value;
    uint64_t at_ms;
} obda_il_flag_t;

typedef struct {
    bool valid;       /* false = no reading (GNSS: no fix) */
    uint16_t kmh_x10; /* speed in 0.1 km/h */
    uint64_t at_ms;
} obda_il_speed_t;

typedef struct {
    /* Speed reported by the car (OBD PID 0D or a profile signal, listen-only or requested). */
    obda_il_speed_t vehicle_speed;
    /* Speed of a valid GNSS fix. Alone it confirms standstill only with the ignition off. */
    obda_il_speed_t gnss_speed;
    obda_il_flag_t ignition_on;    /* YES = ignition on */
    obda_il_flag_t engine_running; /* YES = engine running */
    /* Start of the current engine-off period (UNLOCK's 60 s rule). */
    bool engine_off_since_valid;
    uint64_t engine_off_since_ms;
    obda_il_flag_t gear_park;    /* YES = selector in P; read only when the profile has CAP_GEAR */
    obda_il_flag_t doors_closed; /* YES = every door closed */
    obda_il_flag_t hood_closed;  /* YES = hood closed; read only when the profile has CAP_HOOD */
    obda_il_flag_t handbrake_on; /* YES = parking brake on (wired input or verified signal) */
    /* Brake pedal switch (wired input). YES = pressed now. */
    obda_il_flag_t brake_pressed;
    /* Latest press seen, latched between samples (an edge interrupt on the device), so a short
     * press between two samples still counts. */
    bool brake_press_seen;
    uint64_t brake_press_ms;
    /* Remote-start module status output (wired). YES = the module runs the engine. NO says only
     * that the module does not (the key may). */
    obda_il_flag_t module_running;
    /* OBDA_IL_SRC_* the install can read at all, fresh or not (zero = none: ENGINE_START refused). */
    uint8_t sources;
    /* Manual transmission: the reservation (obda_mt_*) is held at this moment. */
    bool mt_reserved;
    bool battery_valid;
    uint32_t battery_mv;
    uint64_t battery_at_ms;
    obda_power_state_t power_state; /* from obda_power_state() */
} obda_il_vehicle_t;

typedef enum {
    OBDA_IL_SPEED_STATE_UNKNOWN = 0,
    OBDA_IL_SPEED_STATE_STILL,
    OBDA_IL_SPEED_STATE_MOVING,
} obda_il_speed_state_t;


/* ---- Device config ---- */

typedef enum {
    OBDA_IL_TRANS_UNKNOWN = 0, /* default: ENGINE_START refused until the install says */
    OBDA_IL_TRANS_AUTOMATIC,
    OBDA_IL_TRANS_MANUAL,
} obda_il_transmission_t;

typedef struct {
    /* A remote-start path is fitted and wired (P4-04). Without it ENGINE_START/STOP are
     * UNSUPPORTED. Default false. */
    bool remote_start_module_present;
    /* How ENGINE_START/STOP reach the engine: start_module.kind NONE = the profile's verified CAN
     * steps; any other kind = (-) pulses to that module (obda_startmod.h), no profile action
     * needed, so a car without OBD can be started. Default NONE. */
    obda_sm_spec_t start_module;
    /* Gearbox of the car, set at install. UNKNOWN refuses ENGINE_START. Default UNKNOWN. */
    obda_il_transmission_t transmission;
    /* Manual gearbox: the install opted in to remote start (installer confirmation, an app warning
     * the owner accepted, lawyer/insurer check: ANSI/CEA-885). Default false = MANUAL_UNSUPPORTED. */
    bool manual_start_opt_in;
    uint32_t speed_max_age_ms;
    uint32_t state_max_age_ms;
    uint32_t battery_max_age_ms;
    uint16_t gnss_still_kmh_x10;
    uint32_t start_min_battery_mv; /* >= OBDA_IL_SPEC_START_MIN_BATTERY_MV */
    uint32_t unlock_engine_off_ms; /* >= OBDA_IL_SPEC_UNLOCK_ENGINE_OFF_MS */
    uint32_t max_runtime_ms;       /* 1 .. OBDA_IL_SPEC_MAX_RUNTIME_MS */
    uint32_t start_cooldown_ms;    /* >= OBDA_IL_SPEC_START_COOLDOWN_MS */
    uint8_t start_streak;          /* 1 .. OBDA_IL_SPEC_START_STREAK */
    uint8_t scheduled_per_day;     /* 1 .. OBDA_IL_SPEC_SCHEDULED_PER_DAY */
    uint32_t cooldown_ms[OBDA_IL_CLASS_COUNT]; /* ENGINE entry applies to ENGINE_START only */
} obda_il_config_t;

void obda_il_config_default(obda_il_config_t *cfg);

/* OBDA_OK, or OBDA_ERR_INVALID_ARG when cfg is NULL or any value is looser than the spec or
 * outside the sanity caps (a max age of 0 is refused too). */
obda_err_t obda_il_config_check(const obda_il_config_t *cfg);

/*
 * Standstill decision. MOVING when any fresh source reports motion (car speed > 0, GNSS above
 * the still threshold). STILL when no source reports motion and either the car's own speed is a
 * fresh 0, or the ignition is a fresh "off" and GNSS is a fresh still. Everything else UNKNOWN.
 * The accelerometer is not used: engine idle vibration would block ENGINE_STOP.
 */
obda_il_speed_state_t obda_il_speed_state(const obda_il_vehicle_t *vehicle, const obda_il_config_t *cfg,
                                          uint64_t now_ms);

/*
 * Standstill for a sequence or session this device started itself (owner decision 2026-12-24):
 * obda_il_speed_state, and when that is UNKNOWN (ignition on, no car speed) also STILL when GNSS
 * is a fresh still AND the brake input is a fresh "not pressed" AND no press was seen at or after
 * since_ms. The reasoning: an automatic car cannot leave P without the brake. Used only to stop
 * our own remote-start session (ENGINE_STOP, the auto-stop) and to keep our own start sequence
 * going; ENGINE_START and UNLOCK themselves keep the strict obda_il_speed_state.
 */
obda_il_speed_state_t obda_il_own_still(const obda_il_vehicle_t *vehicle, const obda_il_config_t *cfg,
                                        uint64_t since_ms, uint64_t now_ms);

/* True when any brake press was seen at or after since_ms (latched press or a fresh YES). */
bool obda_il_brake_pressed_since(const obda_il_vehicle_t *vehicle, const obda_il_config_t *cfg, uint64_t since_ms,
                                 uint64_t now_ms);

/* ---- Command history (keep in RTC memory; plain data, no pointers) ---- */

typedef struct {
    uint8_t class_seen; /* bit per class */
    uint64_t class_last_ms[OBDA_IL_CLASS_COUNT];
    bool history_lost;  /* cold boot: start history unknown */
    uint64_t init_ms;
    uint8_t start_streak;
    bool has_last_start;
    uint64_t last_start_ms;
    uint8_t sched_count;
    uint64_t sched_ms[OBDA_IL_SPEC_SCHEDULED_PER_DAY]; /* newest first */
    bool remote_active;  /* an engine this device started is (believed to be) running */
    uint64_t remote_started_ms;
    bool remote_confirmed; /* the engine was read running since the start */
    /* A stop of this session was handed to the executor; the session stays open until the
     * engine reads off (ENDED_ENGINE_OFF), so the auto-stop and ENGINE_STOP keep working when
     * that stop did not take. */
    bool stop_attempted;
    uint64_t stop_attempt_ms;
} obda_il_history_t;

/*
 * history_lost = true after a cold boot or whenever the stored history cannot be trusted:
 * ENGINE_START is then refused (START_HISTORY_UNKNOWN) until one start cooldown has passed, and
 * no remote-start session exists, so ENGINE_STOP is refused too. OBDA_ERR_INVALID_ARG for NULL.
 */
obda_err_t obda_il_history_init(obda_il_history_t *history, bool history_lost, uint64_t now_ms);

/*
 * Records a command handed to the executor at now_ms, whatever its outcome (an attempted crank
 * counts as a start). ENGINE_START opens a remote-start session. ENGINE_STOP only marks the
 * session "stop attempted": it closes when the engine reads off (obda_il_remote_tick), so a stop
 * that did not take leaves the auto-stop and further ENGINE_STOP working.
 * Use the same config as obda_il_evaluate. OBDA_ERR_INVALID_ARG for NULL arguments, a bad config,
 * an unknown command, `scheduled` on anything but ENGINE_START, or a time before the last record.
 */
obda_err_t obda_il_history_record(obda_il_history_t *history, const obda_il_config_t *cfg, const obda_cmd_def_t *cmd,
                                  bool scheduled, uint64_t now_ms);

/* ---- Evaluation ---- */

typedef struct {
    const obda_cmd_def_t *cmd;  /* from the whitelist, after MAC/signature verification */
    obda_tristate_t garage_ack; /* ENGINE_START: the user confirmed the garage warning */
    bool scheduled;             /* ENGINE_START from a schedule; INVALID_ARG on any other command */
} obda_il_request_t;

typedef struct {
    const obda_il_request_t *request;
    const obda_il_vehicle_t *vehicle;
    const obda_il_config_t *config;
    const obda_profile_t *profile; /* NULL = no profile loaded */
    const obda_il_history_t *history;
    uint64_t now_ms;
} obda_il_input_t;

/*
 * Interlock decision. Order: arguments and config -> whitelist -> STATUS/LOCATE (class cooldown
 * only) -> verified profile action -> remote-start module -> power state -> conditions (speed,
 * remote-started, engine, gear, doors, hood, battery, garage acknowledgement) -> cooldowns and
 * start limits. The conditions checked are the command's minimum (obda_precond_required), plus
 * what the profile declares, plus for ENGINE_START gear/hood when the profile can read them.
 * Does not look at the action's steps: obda_cmd_plan_build does.
 *
 * Owner decisions 2026-12-24 (SECURITY.md §2 тодруулга):
 *   - ENGINE_START needs a way to confirm standstill once the engine runs (STANDSTILL_UNPROVABLE):
 *     sources has CAR_SPEED, or both GNSS and BRAKE. With a brake input it must read a fresh
 *     "not pressed" (BRAKE_*). A hood read open always refuses. Relay stage: the installer
 *     confirmed the hardware runtime timer (RELAY_HW_LIMIT_MISSING). Manual: manual_start_opt_in.
 *   - ENGINE_STOP of our own session: standstill by obda_il_own_still since the session start.
 *     A toggling module with a status input: the status input must read running (it wins over
 *     the voltage), and a second stop waits OBDA_IL_STOP_RETRY_MS after a stop attempt (COOLDOWN).
 *   - LOCK: with the ignition a fresh "off" and no fresh source reporting motion, no GNSS needed.
 *   - UNLOCK: allowed while our own remote-started engine runs (session open, engine confirmed),
 *     at a strict standstill.
 *
 * Module start path (config start_module.kind != NONE): ENGINE_START/STOP need no profile action
 * (profile may be NULL, e.g. a car without OBD) but keep every condition above. Added there:
 *   - ENGINE_START: the gearbox is known (TRANSMISSION_UNKNOWN). Automatic: P when readable, as
 *     above. Manual: the module has a reservation mode (MANUAL_UNSUPPORTED), the handbrake is a
 *     fresh "on" (HANDBRAKE_*) and the reservation is held (MT_NOT_RESERVED); no P check;
 *   - ENGINE_STOP with a toggling input: the engine is a fresh "running" (ENGINE_NOT_RUNNING /
 *     ENGINE_STATE_UNKNOWN), because the stop pulse would start a stopped engine.
 * The profile CAN path refuses a manual car (MANUAL_UNSUPPORTED): factory remote start is for
 * automatics, and nothing there checks the reservation.
 */
obda_il_reason_t obda_il_evaluate(const obda_il_input_t *in);

/*
 * Re-check between the steps of a long sequence (relay start attempts and waits, CAN plan steps;
 * finding C 2026-12-24). Only the physical conditions that may change while the sequence runs:
 *   - motion from any fresh source -> SPEED_NOT_ZERO; standstill as the gate needed it, except
 *     that engine commands use obda_il_own_still(since_ms) (our own ignition is on now);
 *   - ENGINE_START: brake (pressed now or since since_ms, or unknown with an input) -> BRAKE_*,
 *     doors, hood (when needed or read open), gear P when needed, manual handbrake + reservation;
 *   - body commands: the conditions the profile declared (doors, hood, gear).
 * Not re-checked: battery (cranking dips), engine state (it is meant to change), garage ack,
 * history and limits. ALLOW to go on; anything else = stop the sequence now.
 */
obda_il_reason_t obda_il_continue(const obda_cmd_def_t *cmd, const obda_il_vehicle_t *vehicle,
                                  const obda_il_config_t *cfg, const obda_profile_t *profile, uint64_t since_ms,
                                  uint64_t now_ms);

/*
 * Relay stage takeover (finding A): the standstill to accept a brake press as a driver takeover.
 * NO when any fresh source reports motion. YES at a strict standstill; also YES while our own
 * session is open (no motion seen since the start: the first press, before any motion, is the
 * driver shifting out of P), and YES with a fresh GNSS still (the car stopped on the brake after
 * a drive on the relays). Otherwise UNKNOWN.
 */
obda_tristate_t obda_il_takeover_still(const obda_il_history_t *history, const obda_il_vehicle_t *vehicle,
                                       const obda_il_config_t *cfg, uint64_t now_ms);

/* ---- Remote-start session ---- */

typedef enum {
    OBDA_IL_RS_IDLE = 0,       /* no session */
    OBDA_IL_RS_RUNNING,        /* session within its runtime */
    OBDA_IL_RS_STOP_NOW,       /* runtime over and standstill confirmed: run the ENGINE_STOP plan */
    OBDA_IL_RS_OVERDUE_UNSAFE, /* runtime over but standstill not confirmed: do not stop, alert, retry */
    OBDA_IL_RS_ENDED_DRIVEN,   /* car moved: a driver took over; session closed, never stopped */
    OBDA_IL_RS_ENDED_ENGINE_OFF, /* engine reads off: session closed */
    /* Module start path: the engine was never read running within start_module.confirm_ms.
     * Session closed; no automatic retry (the module's own crank attempts are over). */
    OBDA_IL_RS_START_FAILED,
    /* A stop was attempted less than OBDA_IL_STOP_RETRY_MS ago: waiting for the engine to read off. */
    OBDA_IL_RS_STOPPING,
} obda_il_rs_action_t;

/*
 * Call periodically (e.g. every second) while a session is active. Closes the session itself on
 * ENDED_* and START_FAILED; on STOP_NOW the caller builds the ENGINE_STOP plan, runs it and
 * records ENGINE_STOP (stop attempted; the session closes once the engine reads off, or the
 * module's status input reads "not running" after the attempt). Standstill = obda_il_own_still
 * since the start. After a stop attempt, STOP_NOW comes again only OBDA_IL_STOP_RETRY_MS later.
 * Module start path: an engine read off within start_module.confirm_ms of the start is still
 * cranking, not ended; never seen running by then = START_FAILED. A manual car whose reservation
 * is lost (door, hood, handbrake) while the engine runs remotely is stopped (STOP_NOW at
 * standstill): taking over a manual car means starting it again with the key.
 * A remote-start module must still enforce its own hardware runtime limit: this timer is lost
 * with the RTC memory on a power loss.
 */
obda_il_rs_action_t obda_il_remote_tick(obda_il_history_t *history, const obda_il_vehicle_t *vehicle,
                                        const obda_il_config_t *cfg, uint64_t now_ms);

#ifdef __cplusplus
}
#endif
