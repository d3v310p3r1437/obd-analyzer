#include "obda_power.h"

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
