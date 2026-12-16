/*
 * Accelerometer (LIS2DH12) used to wake the device on movement or impact. The I2C driver and
 * interrupt setup come later; this part computes register values without hardware.
 */
#pragma once

#include <stdint.h>

#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/*
 * INT1_THS register value for a wake threshold of threshold_mg at full scale fs_g (2, 4, 8
 * or 16). One LSB is 16, 32, 62 or 186 mg (LIS2DH12 datasheet, to be confirmed on the bench).
 * The value is rounded to the nearest step, never below 1 (0 would fire constantly).
 * Returns OBDA_ERR_INVALID_ARG for another full scale or a threshold above 127 steps.
 */
obda_err_t obda_imu_wake_threshold(uint16_t threshold_mg, uint8_t fs_g, uint8_t *reg_value);

#ifdef __cplusplus
}
#endif
