/*
 * Power states and battery thresholds (PLAN.md section 5.2). The state machine itself
 * (timers, hysteresis, wake sources, ignition detection) is P3-03; this header fixes the
 * vocabulary and the voltage bands it will use.
 */
#pragma once

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    OBDA_POWER_DRIVING = 0, /* V > 13.2 V or CAN active: full operation */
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

typedef enum {
    OBDA_VBAND_CUTOFF = 0, /* mv < 11800 */
    OBDA_VBAND_LOW,        /* 11800 <= mv < 12200 */
    OBDA_VBAND_NORMAL,     /* 12200 <= mv <= 13200 */
    OBDA_VBAND_CHARGING,   /* mv > 13200: alternator running */
} obda_vband_t;

/* Classifies one battery reading. No hysteresis: P3-03 debounces readings before using this. */
obda_vband_t obda_power_voltage_band(uint32_t battery_mv);

/* Upper-case state name for logs ("DRIVING", ...); "INVALID" for out-of-range values. */
const char *obda_power_state_name(obda_power_state_t state);

#ifdef __cplusplus
}
#endif
