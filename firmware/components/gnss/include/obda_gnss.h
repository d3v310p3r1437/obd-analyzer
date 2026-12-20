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

#ifdef __cplusplus
}
#endif
