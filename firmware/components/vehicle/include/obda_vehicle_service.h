/*
 * ESP-IDF glue of the vehicle-state service (obda_vstate.h, obda_vread.h, obda_vident.h).
 * SECURITY-REVIEW. Built by idf.py only; the logic it wires is host-tested.
 *
 * Started by app_main with CONFIG_OBDA_CMD_PIPELINE (default off), after the command service:
 *   - runs the power state machine (obda_power.h) on the samples given to
 *     obda_vehicle_service_power_sample and feeds the vehicle state; GNSS RMC sentences go to
 *     obda_vehicle_service_gnss_rmc. The ADC and GNSS UART drivers that call these come with the
 *     PCB (P3-08): until then every value stays unknown (fail-safe) and STATUS/LOCATE answer
 *     UNSUPPORTED;
 *   - installs the command service's vehicle hooks (snapshot, STATUS/LOCATE report, profile poll);
 *   - with CONFIG_OBDA_CMD_CAN_EXECUTOR (default off), and only with the ignition on (power state
 *     DRIVING), reads the VIN/CALID once per ignition cycle (Mode 09, OBD address of
 *     CONFIG_OBDA_VEHICLE_OBD_TX/RX), selects the compiled profile (firmware/profiles) and reads its
 *     verified signals when a command needs them. Without the option nothing reaches the bus and
 *     no profile is selected (body/engine commands UNSUPPORTED).
 *   - the selection survives deep sleep (RTC memory: index + profile sha256), never a power loss,
 *     and is checked again on every ignition cycle: no match, a tie or no answer after 3 tries
 *     drops it (obda_vsel_after_ident), so a device moved to another car never keeps the old
 *     car's write actions past its first ignition cycle there. The VIN is never stored or logged
 *     (rule 6); the log names the profile id and the match rule only.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "obda_err.h"
#include "obda_power.h"

#ifdef __cplusplus
extern "C" {
#endif

/*
 * Starts the service and installs the command service's hooks. OBDA_ERR_NOT_IMPLEMENTED when a
 * lock or the bus could not be set up. Call after obda_cmd_service_start (OK or not: without a
 * started command service no hooks are installed, the feed still runs).
 */
obda_err_t obda_vehicle_service_start(void);

/* One power sample (call about once a second while awake, and on every wake). */
void obda_vehicle_service_power_sample(bool battery_valid, uint32_t battery_mv, obda_tristate_t can_active,
                                       obda_tristate_t motion);

/* One NMEA sentence from the GNSS receiver; anything but a valid RMC is ignored. */
void obda_vehicle_service_gnss_rmc(const char *sentence);

#ifdef __cplusplus
}
#endif
