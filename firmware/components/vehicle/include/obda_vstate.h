/*
 * Vehicle-state service: the command pipeline's vehicle-state port (obda_pipe_platform_t.vehicle)
 * and the data of STATUS / LOCATE. SECURITY-REVIEW: the interlocks (obda_interlock.h) decide
 * on what this service reports.
 *
 * Pure C, no I/O and no clock of its own; the device glue (obda_vehicle_service.h) feeds it.
 * Times are the monotonic millisecond clock of obda_power / obda_interlock (RTC, never wraps).
 *
 * Sources and what each may prove (SECURITY.md section 2 and its proposals):
 *   - power samples (obda_power_input_t + the state of the power state machine):
 *       battery voltage; ignition YES while the power state is DRIVING; ignition NO only when
 *       the latest sample shows no charging voltage AND CAN was monitored and silent; engine
 *       YES when the voltage is in the charging band; engine NO only together with ignition NO
 *       (an engine cannot run with the ignition off). Anything else stays unknown.
 *   - GNSS fixes (obda_gnss_fix_t): position and speed over ground of a valid fix only.
 *   - verified profile signals (obda_profile_set.h, generator convention: FLAG_BIT 1 = named
 *     state, U8_KMH in km/h) read by request through a reader port: vehicle_speed, gear_park,
 *     hood_closed, doors_closed, ignition_on, locked. The profile has no notion of a broadcast
 *     (listen-only) signal yet, so every signal is a request.
 * Combination: ignition and engine are YES when any fresh source says YES, NO only when no
 * fresh source says YES and one says NO. A reading older than source_max_age_ms is ignored;
 * the snapshot keeps each reading's own time, so the interlocks apply their own max ages.
 *
 * Reads (obda_vs_refresh), CLAUDE.md rule 4 and SECURITY.md section 2:
 *   - only when a profile is selected and the latest fresh power sample is DRIVING (the power
 *     policy's obd_requests); never with the ignition off, so no profile wake is ever used here;
 *   - only when asked (the pipeline asks right before an interlock decision, and once a second
 *     during a remote-start session), and only signals older than refresh_age_ms;
 *   - a read service of the profile only (01, 02, 06, 09, 1A, 21, 22), re-checked here;
 *   - a non-OBD service (anything but 01-0A) only while no fresh source says the engine runs or
 *     the car moves ("idle or driving: only standard OBD requests");
 *   - the reader port spaces requests to at most 10 per second (obda_vread.h);
 *   - a failed read clears the value to unknown and is not retried for retry_ms.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_cmd.h"
#include "obda_cmd_pipeline.h"
#include "obda_err.h"
#include "obda_gnss.h"
#include "obda_interlock.h"
#include "obda_power.h"
#include "obda_profile.h"
#include "obda_profile_set.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OBDA_VS_RESP_MAX 64u /* longest signal response kept; a longer one fails the read */

/* Defaults (unverified: bench check, docs/OWNER-ACTIONS.md "P4-02 машины төлөвийн feed"). */
#define OBDA_VS_DEFAULT_REFRESH_AGE_MS 500u     /* re-read a signal older than this */
#define OBDA_VS_DEFAULT_RETRY_MS 1000u          /* after a failed read */
#define OBDA_VS_DEFAULT_SOURCE_MAX_AGE_MS 2000u /* older readings never combine */
#define OBDA_VS_DEFAULT_REPORT_MAX_AGE_MS 5000u /* STATUS omits older values */
#define OBDA_VS_DEFAULT_FIX_MAX_AGE_MS 10000u   /* LOCATE omits an older fix */

typedef struct {
    uint32_t refresh_age_ms;    /* 1 .. OBDA_IL_MAX_AGE_CAP_MS */
    uint32_t retry_ms;          /* 1 .. 60000 */
    uint32_t source_max_age_ms; /* 1 .. OBDA_IL_MAX_AGE_CAP_MS */
    uint32_t report_max_age_ms; /* 1 .. 60000 */
    uint32_t fix_max_age_ms;    /* 1 .. 60000 */
    /* The device reads the car over CAN (CONFIG_OBDA_CMD_CAN_EXECUTOR): a profile speed signal
     * is then a standstill source (snapshot `sources`). Default false. */
    bool can_reads;
} obda_vs_config_t;

void obda_vs_config_default(obda_vs_config_t *cfg);

/* One power sample as fed to obda_power_update, and the state the machine is in afterwards. */
typedef struct {
    uint64_t at_ms;
    bool battery_valid;
    uint32_t battery_mv;
    obda_tristate_t can_active; /* CAN frames since the previous sample; UNKNOWN = not monitored */
    obda_power_state_t state;   /* obda_power_state() after obda_power_update(this sample) */
} obda_vs_power_t;

/*
 * Reader port: one read request to one ECU of the selected profile, and its positive or
 * negative response (ISO-TP reassembled, response SID first). The CAN implementation is
 * obda_vread.h; host tests use a fake. begin/end bracket one refresh (bus lock, TWAI normal
 * mode); read is only called between a successful begin and end.
 */
typedef struct {
    void *user;
    obda_err_t (*begin)(void *user);
    void (*end)(void *user);
    /* OBDA_OK with *resp_len set (a negative response is OBDA_OK too), or an error (timeout,
     * transport, rate). */
    obda_err_t (*read)(void *user, const obda_profile_ecu_t *ecu, const uint8_t *request, size_t request_len,
                       uint8_t *resp, size_t cap, size_t *resp_len);
    /* Monotonic milliseconds (the obda_power clock): each reading is stamped with the time its
     * request was sent, never later. */
    uint64_t (*mono_ms)(void *user);
} obda_vs_reader_t;

typedef struct {
    obda_tristate_t value;
    uint64_t at_ms;
} obda_vs_reading_t;

/*
 * Wired inputs of an install with a remote-start module (docs/specs/remote-start-module.md),
 * sampled by the device glue. They let a car without OBD (or without the signal in its profile)
 * be judged, and they only ever add caution:
 *   IGNITION       12 V on the ignition wire. Joins the ignition reading (YES wins). With a fresh
 *                  NO here, no other source saying YES and a fresh non-charging voltage, the
 *                  engine reads NO (the voltage alone never says NO: smart alternators).
 *   MODULE_RUNNING the module's status output (tach / voltage sensing of the module). YES =
 *                  engine running; NO says nothing (Directed and Compustar drive it only while
 *                  they run the engine, not when the key does).
 *   HANDBRAKE      parking-brake switch; the only handbrake source (YES = on).
 *   DOORS_CLOSED   door trigger (YES = all closed). Joined with the profile signal: open wins.
 *   HOOD_CLOSED    hood pin (YES = closed). Joined with the profile signal: open wins.
 *   BRAKE          brake pedal switch (YES = pressed). Every YES is also latched as "a press was
 *                  seen at" (brake_press_ms), so a press between two samples still counts (the
 *                  device feeds an edge interrupt as a YES). Required for the relay stage.
 * The snapshot's `sources` says which standstill sources the install has at all: CAR_SPEED when
 * CAN reads are on and the selected profile has a vehicle_speed signal, GNSS once the receiver
 * sent anything since boot, BRAKE once the brake input was sampled.
 */
typedef enum {
    OBDA_VS_WIRED_IGNITION = 0,
    OBDA_VS_WIRED_MODULE_RUNNING,
    OBDA_VS_WIRED_HANDBRAKE,
    OBDA_VS_WIRED_DOORS_CLOSED,
    OBDA_VS_WIRED_HOOD_CLOSED,
    OBDA_VS_WIRED_BRAKE,
    OBDA_VS_WIRED_COUNT
} obda_vs_wired_t;

typedef struct {
    obda_vs_config_t cfg;
    const obda_profile_entry_t *entry; /* selected profile, NULL = none */

    bool power_seen;
    obda_vs_power_t power;
    obda_vs_reading_t ign_power;    /* ignition from the latest power sample */
    obda_vs_reading_t engine_power; /* engine from the latest power sample */

    bool gnss_seen;
    obda_gnss_fix_t fix;
    uint64_t fix_at_ms;

    obda_vs_reading_t sig[OBDA_SIGNAL_KIND_COUNT]; /* flag signals (YES/NO/UNKNOWN) */
    bool speed_valid;                              /* OBDA_SIGNAL_VEHICLE_SPEED */
    uint16_t speed_kmh_x10;
    uint64_t speed_at_ms;
    bool tried[OBDA_SIGNAL_KIND_COUNT];
    uint64_t failed_at_ms[OBDA_SIGNAL_KIND_COUNT];
    bool failed[OBDA_SIGNAL_KIND_COUNT];

    /* Start of the current run of "engine off" evidence without a gap (UNLOCK's 60 s rule). */
    bool engine_off_since_valid;
    uint64_t engine_off_since_ms;
    uint64_t engine_last_ms; /* time of the last engine evidence that extended the run */

    uint16_t requests; /* read requests sent by the last refresh, for logs and tests */

    obda_vs_reading_t charge_power;              /* YES = charging voltage in the latest sample */
    obda_vs_reading_t wired[OBDA_VS_WIRED_COUNT]; /* UNKNOWN until fed */
    uint8_t wired_seen;                           /* bit per input: sampled YES/NO at least once */
    bool brake_press_seen;                        /* latched brake press (BRAKE YES) */
    uint64_t brake_press_ms;
} obda_vs_t;

/* OBDA_ERR_INVALID_ARG for NULL or a config outside the ranges above. cfg NULL = defaults. */
obda_err_t obda_vs_init(obda_vs_t *vs, const obda_vs_config_t *cfg);

/*
 * Selects the profile whose signals are read (NULL = none). Clears every signal reading. An
 * entry that fails obda_vs_entry_ok is refused with OBDA_ERR_INVALID_ARG (and none is kept).
 */
obda_err_t obda_vs_set_profile(obda_vs_t *vs, const obda_profile_entry_t *entry);

/*
 * True when every signal of the entry is usable: the signal and its ECU verified (the generator
 * emits only verified signals; this re-check keeps a hand-edited table out), a known kind and
 * decode, at most one signal per kind, the ECU index in range, a read service with a request of
 * 1..OBDA_PROFILE_MAX_REQUEST bytes, bit <= 7, offset < OBDA_VS_RESP_MAX. The generator only
 * emits such signals; this re-check keeps a hand-edited table from reaching the bus.
 */
bool obda_vs_entry_ok(const obda_profile_entry_t *entry);

/* True for the read services a signal may use: 01, 02, 06, 09, 1A, 21, 22 (vehicle-profile.md). */
bool obda_vs_read_service_ok(const uint8_t *request, size_t len);

/* Feeds one power sample. OBDA_ERR_INVALID_ARG for NULL or a time before the previous sample. */
obda_err_t obda_vs_on_power(obda_vs_t *vs, const obda_vs_power_t *sample);

/* Feeds one wired input sample (YES/NO; UNKNOWN clears it). INVALID_ARG for NULL or a bad input. */
obda_err_t obda_vs_on_wired(obda_vs_t *vs, obda_vs_wired_t input, obda_tristate_t value, uint64_t at_ms);

/* Feeds one parsed GNSS fix (valid or not) received at at_ms. OBDA_ERR_INVALID_ARG for NULL. */
obda_err_t obda_vs_on_gnss(obda_vs_t *vs, const obda_gnss_fix_t *fix, uint64_t at_ms);

/*
 * Rule 4: true when the latest power sample is DRIVING (the power policy's obd_requests) and at
 * most source_max_age_ms old at now_ms. Also gates the Mode 09 VIN/CALID read (obda_vident.h).
 */
bool obda_vs_power_allows_reads(const obda_vs_t *vs, uint64_t now_ms);

/* obda_vs_power_allows_reads and a profile is selected. */
bool obda_vs_reads_allowed(const obda_vs_t *vs, uint64_t now_ms);

/*
 * Reads the selected profile's signals that are due (see above), vehicle_speed and
 * ignition_on first. Does nothing when reads are not allowed. Returns the number of requests
 * sent (also in vs->requests).
 */
uint16_t obda_vs_refresh(obda_vs_t *vs, const obda_vs_reader_t *reader, uint64_t now_ms);

/*
 * Builds the interlock snapshot at now_ms. A value never read, read too long ago (combination
 * rules above) or from a failed read stays unknown/invalid; power_state is CUTOFF until a power
 * sample was seen. Values in the snapshot keep their own reading times.
 */
void obda_vs_snapshot(const obda_vs_t *vs, uint64_t now_ms, obda_il_vehicle_t *out);

/*
 * STATUS / LOCATE data for the pipeline's executor port (command-protocol.md section 8.2,
 * golden docs/specs/test-vectors/command-reply-v1.json). out is zeroed first.
 * STATUS: vbat_mv (battery, 0..60000), locked (signal), engine, ignition: each only when fresh
 *   (report_max_age_ms); SMS data "v12.6,L1,E0" with the same omissions (no ignition: the SMS
 *   format has no field for it).
 * LOCATE: lat_e7 and lon_e7 of a valid fix at most fix_max_age_ms old; SMS "47.9184,106.9177"
 *   (4 decimals, rounded half away from zero).
 * Status: OK with whatever is known; BUSY when the source was seen but nothing is fresh (no
 * fix, old samples); UNSUPPORTED when the source never reported since boot, for any other
 * command and for NULL arguments. Unknown values are left out, never guessed.
 */
void obda_vs_report(const obda_vs_t *vs, obda_cmd_id_t cmd, uint64_t now_ms, obda_pipe_exec_result_t *out);

#ifdef __cplusplus
}
#endif
