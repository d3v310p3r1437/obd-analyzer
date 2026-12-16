#include "obda_imu.h"

#include <stddef.h>

obda_err_t obda_imu_wake_threshold(uint16_t threshold_mg, uint8_t fs_g, uint8_t *reg_value)
{
    uint32_t lsb_mg;

    if (reg_value == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    switch (fs_g) {
    case 2:
        lsb_mg = 16u;
        break;
    case 4:
        lsb_mg = 32u;
        break;
    case 8:
        lsb_mg = 62u;
        break;
    case 16:
        lsb_mg = 186u;
        break;
    default:
        return OBDA_ERR_INVALID_ARG;
    }
    uint32_t steps = ((uint32_t)threshold_mg + lsb_mg / 2u) / lsb_mg;
    if (steps == 0u) {
        steps = 1u;
    }
    if (steps > 127u) {
        return OBDA_ERR_INVALID_ARG;
    }
    *reg_value = (uint8_t)steps;
    return OBDA_OK;
}
