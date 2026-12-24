/*
 * GNSS (modem-integrated or u-blox M10) NMEA 0183 parsing. Receiver setup and the UART reader
 * come later; this part is hardware-free. Positions are integers in 1e-7 degrees, so no
 * floating point is needed and the values match what the MQTT telemetry will carry.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    bool valid;     /* receiver reports a usable fix; lat/lon are 0 when false */
    int32_t lat_e7; /* +north, 1e-7 degrees */
    int32_t lon_e7; /* +east, 1e-7 degrees */
    /* Speed over ground of a valid fix (RMC field 7, knots -> 0.1 km/h, rounded, capped at
     * UINT16_MAX). speed_valid is false when the fix is not valid or the field is empty. */
    bool speed_valid;
    uint16_t speed_kmh_x10;
} obda_gnss_fix_t;

/*
 * True for "$<body>*HH" (optionally followed by "\r\n") where HH is the XOR of every body byte.
 * Hex digits may be upper or lower case.
 */
bool obda_nmea_checksum_ok(const char *sentence);

/*
 * Parses an RMC sentence from any talker ($GPRMC, $GNRMC, ...). The checksum must be correct.
 * Status "V" (or NMEA 4.1 mode "N") gives OBDA_OK with fix->valid = false. A malformed or
 * out-of-range sentence gives OBDA_ERR_PARSE and leaves *fix untouched. An empty speed field
 * leaves speed_valid false; a malformed one is OBDA_ERR_PARSE.
 */
obda_err_t obda_nmea_parse_rmc(const char *sentence, obda_gnss_fix_t *fix);

/*
 * UTC time of an RMC sentence as unix seconds, for the command clock (docs/specs/command-protocol.md
 * section 10). Only a real fix gives a time: correct checksum, status "A" and, when the NMEA 2.3+ mode
 * field (field 12) is present, mode "A" (autonomous) or "D" (differential). Field 1 is hhmmss with an
 * optional fraction (dropped), field 9 is ddmmyy (years 2000-2099).
 *   OBDA_OK             *unix_s set;
 *   OBDA_ERR_NOT_FOUND  well formed but no usable time: status "V", mode "E" (estimated / dead
 *                       reckoning), "M", "S", "N" or any other, or an empty time or date field;
 *   OBDA_ERR_PARSE      bad checksum, not RMC, or a malformed / out-of-range time or date.
 * *unix_s is left untouched unless OBDA_OK. No policy here (minimum year, floor): obda_cmd_clock.h.
 */
obda_err_t obda_nmea_rmc_time(const char *sentence, uint32_t *unix_s);

#ifdef __cplusplus
}
#endif
