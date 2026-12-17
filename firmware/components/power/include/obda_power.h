/*
 * Power states, battery thresholds and the power state machine (PLAN.md section 5.2, P3-03).
 *
 * Everything here is pure C with no ESP-IDF dependency: the caller samples the battery voltage,
 * CAN activity and motion, passes them in with a monotonic timestamp, and applies the returned
 * policy (modem, MQTT, OBD polling, deep sleep and its wake sources). The ADC, TWAI and deep
 * sleep glue is hardware-specific and lands with the PCB pin-out (P3-08).
 *
 * Fail-safe rules (CLAUDE.md rules 3 and 4):
 *  - OBD requests are allowed only in DRIVING, which needs positive ignition evidence held for a
 *    debounce time. A missing or invalid reading never counts as evidence.
 *  - After a cold boot the device starts parked (STANDBY), never DRIVING.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    OBDA_POWER_DRIVING = 0, /* ignition on (charging voltage or CAN traffic): full operation */
    OBDA_POWER_STANDBY,     /* parked < 10 min: MQTT connected */
    OBDA_POWER_SLEEP,       /* parked >= 10 min: deep sleep, wake on RI/IMU/CAN/timer */
    OBDA_POWER_LOW_BATT,    /* V < 12.2 V: no periodic telemetry, SMS/RI wake only */
    OBDA_POWER_CUTOFF,      /* V < 11.8 V: modem off, wake on ignition only */
} obda_power_state_t;

/* Battery thresholds in millivolts, from PLAN.md section 5.2. To be tuned on the bench (P3-08). */
#define OBDA_POWER_CHARGING_MV 13200u
#define OBDA_POWER_LOW_BATT_MV 12200u
#define OBDA_POWER_CUTOFF_MV 11800u
/* Time parked before STANDBY becomes SLEEP. */
#define OBDA_POWER_STANDBY_MS (10u * 60u * 1000u)
/* Supply input range of the buck converter (PLAN.md section 5.2: 6-36 V). */
#define OBDA_POWER_SUPPLY_MIN_MV 6000u
#define OBDA_POWER_SUPPLY_MAX_MV 36000u

typedef enum {
    OBDA_VBAND_CUTOFF = 0, /* mv < 11800 */
    OBDA_VBAND_LOW,        /* 11800 <= mv < 12200 */
    OBDA_VBAND_NORMAL,     /* 12200 <= mv <= 13200 */
    OBDA_VBAND_CHARGING,   /* mv > 13200: alternator running */
} obda_vband_t;

/* Classifies one battery reading. No hysteresis: the state machine debounces readings. */
obda_vband_t obda_power_voltage_band(uint32_t battery_mv);

/* Upper-case state name for logs ("DRIVING", ...); "INVALID" for out-of-range values. */
const char *obda_power_state_name(obda_power_state_t state);

/*
 * Tunable timings and hysteresis. obda_power_config_default() gives the values below; all of
 * them are estimates to confirm on the bench (docs/OWNER-ACTIONS.md, P3-08).
 */
typedef struct {
    /* Ignition evidence (charging voltage or CAN traffic) must hold this long to enter DRIVING. */
    uint32_t ignition_on_ms; /* default 5 s */
    /* All hold evidence (charging, CAN, motion) must be absent this long to leave DRIVING. */
    uint32_t ignition_off_ms; /* default 30 s */
    /* Once ignition is on, the voltage still counts as charging down to CHARGING - this. */
    uint32_t charge_hold_hysteresis_mv; /* default 300 mV */
    /* Whether CAN traffic alone may switch the ignition on (PLAN: "V > 13.2 V or CAN active"). */
    bool can_counts_as_ignition; /* default true */
    /* A battery band must hold this long (across samples) before a parked state changes.
     * Longer than an engine crank dip. */
    uint32_t battery_debounce_ms; /* default 60 s */
    /* LOW_BATT ends only at LOW_BATT_MV + this. */
    uint32_t battery_recover_hysteresis_mv; /* default 100 mV */
    /* Parked time before STANDBY becomes SLEEP. */
    uint32_t standby_ms; /* default OBDA_POWER_STANDBY_MS */
    /* Timer wake interval in SLEEP (battery check and periodic telemetry). */
    uint32_t sleep_timer_ms; /* default 30 min */
    /* Timer wake interval in LOW_BATT (battery check only, so CUTOFF is reached). */
    uint32_t low_batt_timer_ms; /* default 2 h */
} obda_power_config_t;

void obda_power_config_default(obda_power_config_t *cfg);

/* One sample. Pass a fresh sample on every wake and periodically while awake (e.g. every 1 s). */
typedef struct {
    /* Monotonic milliseconds that keep counting across deep sleep (RTC clock), never wrapping. */
    uint64_t now_ms;
    /* false when the ADC read failed; battery_mv is then ignored. */
    bool battery_valid;
    uint32_t battery_mv;
    /* CAN frames seen (listen-only) since the previous sample. UNKNOWN = CAN not monitored. */
    obda_tristate_t can_active;
    /* Accelerometer reports movement since the previous sample. Only keeps DRIVING alive (a
     * smart alternator may idle below 13.2 V); it never switches the ignition on by itself,
     * because a parked car can be shaken. */
    obda_tristate_t motion;
} obda_power_input_t;

typedef enum {
    OBDA_POWER_REASON_NONE = 0,
    OBDA_POWER_REASON_IGNITION_ON,
    OBDA_POWER_REASON_IGNITION_OFF,
    OBDA_POWER_REASON_PARK_TIMEOUT,
    OBDA_POWER_REASON_BATTERY_LOW,
    OBDA_POWER_REASON_BATTERY_CUTOFF,
    OBDA_POWER_REASON_BATTERY_RECOVERED,
} obda_power_reason_t;

/* Upper-case reason name for logs ("IGNITION_ON", ...); "INVALID" for out-of-range values. */
const char *obda_power_reason_name(obda_power_reason_t reason);

typedef struct {
    bool changed;
    obda_power_state_t from;
    obda_power_state_t to;
    obda_power_reason_t reason;
    /* Set once when the supply drops below SUPPLY_MIN_MV (battery disconnected or dead): the
     * caller sends the "last gasp" SMS/MQTT message on the supercapacitor. Re-armed when a
     * reading is back in range, so it fires again on the next loss. */
    bool supply_lost;
} obda_power_transition_t;

/*
 * State machine context. Plain data with no pointers, so the caller can keep it in RTC memory
 * (RTC_DATA_ATTR) across deep sleep. Fields are private: use the functions below.
 */
typedef struct {
    obda_power_config_t cfg;
    obda_power_state_t state;
    uint64_t last_ms;
    uint64_t parked_since_ms;
    uint64_t ignition_evidence_since_ms;
    uint64_t ignition_hold_lost_since_ms;
    uint64_t battery_low_since_ms;
    uint64_t battery_cutoff_since_ms;
    uint64_t battery_recover_since_ms;
    uint8_t flags;
} obda_power_sm_t;

/*
 * Cold-boot initialisation: STANDBY, parked since now_ms. cfg NULL = defaults.
 * Returns OBDA_ERR_INVALID_ARG for a NULL sm or an inconsistent config (a zero time, or a
 * hysteresis of 1000 mV or more, which would overlap the battery bands).
 */
obda_err_t obda_power_init(obda_power_sm_t *sm, const obda_power_config_t *cfg, uint64_t now_ms);

/*
 * Feeds one sample. out (may be NULL) reports whether the state changed and why. At most one
 * transition happens per sample. Returns OBDA_ERR_INVALID_ARG for NULL arguments or a
 * timestamp earlier than the previous one; the state is then unchanged.
 */
obda_err_t obda_power_update(obda_power_sm_t *sm, const obda_power_input_t *in, obda_power_transition_t *out);

/* Current state; CUTOFF for a NULL sm (the most restrictive state). */
obda_power_state_t obda_power_state(const obda_power_sm_t *sm);

/* Wake sources for deep sleep (bit mask). IGNITION is the hardware ignition-sense input
 * (charging-voltage comparator or ULP ADC, chosen with the PCB in P3-08). */
#define OBDA_POWER_WAKE_RI (1u << 0)       /* modem ring indicator: SMS or data */
#define OBDA_POWER_WAKE_IMU (1u << 1)      /* LIS2DH12 movement/impact interrupt */
#define OBDA_POWER_WAKE_CAN (1u << 2)      /* CAN transceiver wake on bus activity */
#define OBDA_POWER_WAKE_TIMER (1u << 3)    /* RTC timer, see timer_wake_ms */
#define OBDA_POWER_WAKE_IGNITION (1u << 4) /* ignition sense input */

/* What the rest of the firmware may do in the current state. */
typedef struct {
    bool modem_on;           /* modem powered (DRX allowed when the MCU sleeps) */
    bool mqtt_connected;     /* keep the MQTT session up */
    bool periodic_telemetry; /* send periodic telemetry */
    bool obd_requests;       /* OBD/UDS requests allowed (CLAUDE.md rule 4: ignition on only) */
    bool deep_sleep;         /* MCU should enter deep sleep when idle */
    uint32_t wake_sources;   /* OBDA_POWER_WAKE_* mask; 0 when the MCU stays awake */
    uint32_t timer_wake_ms;  /* RTC timer interval when WAKE_TIMER is set, else 0 */
} obda_power_policy_t;

/* Policy for the current state. Returns an all-off policy (CUTOFF-like) for a NULL sm. */
obda_power_policy_t obda_power_policy(const obda_power_sm_t *sm);

#ifdef __cplusplus
}
#endif
