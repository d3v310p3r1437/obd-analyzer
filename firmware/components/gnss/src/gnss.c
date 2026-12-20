#include "obda_gnss.h"

#include <stddef.h>
#include <string.h>

static int hex_value(char c)
{
    if (c >= '0' && c <= '9') {
        return c - '0';
    }
    if (c >= 'A' && c <= 'F') {
        return c - 'A' + 10;
    }
    if (c >= 'a' && c <= 'f') {
        return c - 'a' + 10;
    }
    return -1;
}

bool obda_nmea_checksum_ok(const char *sentence)
{
    if (sentence == NULL || sentence[0] != '$') {
        return false;
    }
    unsigned sum = 0u;
    const char *p = sentence + 1;
    while (*p != '\0' && *p != '*') {
        sum ^= (unsigned char)*p;
        p++;
    }
    if (*p != '*') {
        return false;
    }
    int hi = hex_value(p[1]);
    int lo = hi < 0 ? -1 : hex_value(p[2]);
    if (lo < 0) {
        return false;
    }
    p += 3;
    if (strcmp(p, "") != 0 && strcmp(p, "\r\n") != 0) {
        return false;
    }
    return (unsigned)(hi * 16 + lo) == sum;
}

/* Finds comma-separated field `index` of the body (field 0 is the address, e.g. "GPRMC"). */
static bool get_field(const char *sentence, unsigned index, const char **start, size_t *len)
{
    const char *p = sentence + 1; /* skip '$' */
    for (unsigned i = 0; i < index; i++) {
        while (*p != ',' && *p != '*' && *p != '\0') {
            p++;
        }
        if (*p != ',') {
            return false;
        }
        p++;
    }
    const char *end = p;
    while (*end != ',' && *end != '*' && *end != '\0') {
        end++;
    }
    *start = p;
    *len = (size_t)(end - p);
    return true;
}

/*
 * Parses "DDMM.mmmm" (deg_digits = 2) or "DDDMM.mmmm" (deg_digits = 3) into 1e-7 degrees.
 * Up to 9 fraction digits are read; digits beyond the 7th are dropped.
 */
static bool parse_coord(const char *s, size_t len, unsigned deg_digits, unsigned max_deg, uint32_t *out_e7)
{
    size_t int_digits = 0u;
    while (int_digits < len && s[int_digits] >= '0' && s[int_digits] <= '9') {
        int_digits++;
    }
    if (int_digits != deg_digits + 2u) {
        return false;
    }
    uint32_t deg = 0u;
    for (size_t i = 0; i < deg_digits; i++) {
        deg = deg * 10u + (uint32_t)(s[i] - '0');
    }
    uint32_t whole_min = (uint32_t)(s[deg_digits] - '0') * 10u + (uint32_t)(s[deg_digits + 1u] - '0');

    uint64_t frac_e7 = 0u; /* fraction of a minute, scaled by 1e7 */
    size_t pos = int_digits;
    if (pos < len) {
        if (s[pos] != '.') {
            return false;
        }
        pos++;
        size_t frac_digits = len - pos;
        if (frac_digits == 0u || frac_digits > 9u) {
            return false;
        }
        uint64_t scale = 1000000u;
        for (size_t i = 0; i < frac_digits; i++) {
            char c = s[pos + i];
            if (c < '0' || c > '9') {
                return false;
            }
            if (i < 7u) {
                frac_e7 += (uint64_t)(c - '0') * scale;
                scale /= 10u;
            }
        }
    }
    if (whole_min > 59u || deg > max_deg) {
        return false;
    }
    uint64_t minutes_e7 = (uint64_t)whole_min * 10000000u + frac_e7;
    if (deg == max_deg && minutes_e7 != 0u) {
        return false;
    }
    *out_e7 = (uint32_t)((uint64_t)deg * 10000000u + (minutes_e7 + 30u) / 60u);
    return true;
}

/*
 * Speed over ground "K[.f]" in knots (up to 3 fraction digits are used) -> 0.1 km/h, rounded
 * half up, capped at UINT16_MAX. 1 knot = 1.852 km/h exactly.
 */
static bool parse_speed(const char *s, size_t len, uint16_t *kmh_x10)
{
    uint64_t knots_e3 = 0u;
    size_t i = 0u;
    size_t int_digits = 0u;
    while (i < len && s[i] >= '0' && s[i] <= '9') {
        if (int_digits >= 6u) {
            return false;
        }
        knots_e3 = knots_e3 * 10u + (uint64_t)(s[i] - '0');
        int_digits++;
        i++;
    }
    if (int_digits == 0u) {
        return false;
    }
    knots_e3 *= 1000u;
    if (i < len) {
        if (s[i] != '.') {
            return false;
        }
        i++;
        if (i == len) {
            return false;
        }
        uint64_t scale = 100u;
        size_t frac = 0u;
        while (i < len) {
            char c = s[i];
            if (c < '0' || c > '9' || frac >= 9u) {
                return false;
            }
            knots_e3 += (uint64_t)(c - '0') * scale;
            scale /= 10u;
            frac++;
            i++;
        }
    }
    /* knots * 1.852 km/h * 10 = knots_e3 * 1852 / 100000 */
    uint64_t v = (knots_e3 * 1852u + 50000u) / 100000u;
    *kmh_x10 = v > UINT16_MAX ? (uint16_t)UINT16_MAX : (uint16_t)v;
    return true;
}

static bool field_is(const char *start, size_t len, char expected)
{
    return len == 1u && start[0] == expected;
}

obda_err_t obda_nmea_parse_rmc(const char *sentence, obda_gnss_fix_t *fix)
{
    const char *f;
    size_t len;

    if (sentence == NULL || fix == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (!obda_nmea_checksum_ok(sentence)) {
        return OBDA_ERR_PARSE;
    }
    if (!get_field(sentence, 0u, &f, &len) || len != 5u || memcmp(f + 2, "RMC", 3) != 0) {
        return OBDA_ERR_PARSE;
    }
    if (!get_field(sentence, 2u, &f, &len)) {
        return OBDA_ERR_PARSE;
    }
    bool active = field_is(f, len, 'A');
    if (!active && !field_is(f, len, 'V')) {
        return OBDA_ERR_PARSE;
    }
    /* NMEA 2.3+ adds a mode indicator (field 12); 'N' means the data is not valid. */
    const char *mode;
    size_t mode_len;
    if (active && get_field(sentence, 12u, &mode, &mode_len) && field_is(mode, mode_len, 'N')) {
        active = false;
    }
    if (!active) {
        fix->valid = false;
        fix->lat_e7 = 0;
        fix->lon_e7 = 0;
        fix->speed_valid = false;
        fix->speed_kmh_x10 = 0u;
        return OBDA_OK;
    }

    uint32_t lat;
    uint32_t lon;
    const char *hemi;
    size_t hemi_len;
    if (!get_field(sentence, 3u, &f, &len) || !parse_coord(f, len, 2u, 90u, &lat)) {
        return OBDA_ERR_PARSE;
    }
    if (!get_field(sentence, 4u, &hemi, &hemi_len) ||
        !(field_is(hemi, hemi_len, 'N') || field_is(hemi, hemi_len, 'S'))) {
        return OBDA_ERR_PARSE;
    }
    bool south = hemi[0] == 'S';
    if (!get_field(sentence, 5u, &f, &len) || !parse_coord(f, len, 3u, 180u, &lon)) {
        return OBDA_ERR_PARSE;
    }
    if (!get_field(sentence, 6u, &hemi, &hemi_len) ||
        !(field_is(hemi, hemi_len, 'E') || field_is(hemi, hemi_len, 'W'))) {
        return OBDA_ERR_PARSE;
    }
    bool west = hemi[0] == 'W';

    bool speed_valid = false;
    uint16_t speed = 0u;
    if (get_field(sentence, 7u, &f, &len) && len > 0u) {
        if (!parse_speed(f, len, &speed)) {
            return OBDA_ERR_PARSE;
        }
        speed_valid = true;
    }

    fix->valid = true;
    fix->speed_valid = speed_valid;
    fix->speed_kmh_x10 = speed;
    fix->lat_e7 = south ? -(int32_t)lat : (int32_t)lat;
    fix->lon_e7 = west ? -(int32_t)lon : (int32_t)lon;
    return OBDA_OK;
}
