/*
 * ESP-IDF TWAI implementation of the CAN bus port (obda_can_bus.h). SECURITY-REVIEW.
 * Built by idf.py only; everything behind the port is host-tested with a fake bus.
 *
 *   - Outside begin/end the TWAI driver is not installed: the controller neither transmits nor
 *     acknowledges anything (CLAUDE.md rule 4: the device never wakes ECUs on its own).
 *   - begin takes the bus lock (shared with the coming OBD polling, P3-03, which must take it
 *     through obda_can_twai_lock as well), installs the driver in normal mode at the Kconfig bit
 *     rate and starts it; end stops and uninstalls it and releases the lock. Normal mode (and so
 *     the ability to transmit) therefore exists only while a command plan runs.
 *   - Pins and bit rate are Kconfig placeholders (menuconfig "OBDA CAN (TWAI)") until the PCB
 *     exists (P3-08).
 */
#pragma once

#include <stdint.h>

#include "obda_can_bus.h"
#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Creates the bus lock. Touches no pin and installs no driver. Safe to call more than once. */
obda_err_t obda_can_twai_init(void);

/* Fills the port. obda_can_twai_init() must have succeeded. */
void obda_can_twai_bus(obda_can_bus_t *out);

/* Bus lock for any other bus user. OBDA_ERR_RATE_LIMITED when not taken within timeout_ms. */
obda_err_t obda_can_twai_lock(uint32_t timeout_ms);
void obda_can_twai_unlock(void);

#ifdef __cplusplus
}
#endif
