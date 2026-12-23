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

/* n decimal digits at s (all must be digits). */
static bool digits(const char *s, size_t n, uint32_t *out)
{
    uint32_t v = 0u;
    for (size_t i = 0u; i < n; i++) {
        if (s[i] < '0' || s[i] > '9') {
            return false;
        }
        v = v * 10u + (uint32_t)(s[i] - '0');
    }
    *out = v;
    return true;
}

/* Days since 1970-01-01 of a proleptic Gregorian date (H. Hinnant's days_from_civil), year >= 1970. */
static uint32_t days_from_civil(uint32_t y, uint32_t m, uint32_t d)
{
    y -= m <= 2u ? 1u : 0u;
    uint32_t era = y / 400u;
    uint32_t yoe = y - era * 400u;
    uint32_t doy = (153u * (m > 2u ? m - 3u : m + 9u) + 2u) / 5u + d - 1u;
    uint32_t doe = yoe * 365u + yoe / 4u - yoe / 100u + doy;
    return era * 146097u + doe - 719468u;
}

static uint32_t days_in_month(uint32_t y, uint32_t m)
{
    static const uint8_t k_days[12] = {31u, 28u, 31u, 30u, 31u, 30u, 31u, 31u, 30u, 31u, 30u, 31u};
    if (m == 2u && ((y % 4u == 0u && y % 100u != 0u) || y % 400u == 0u)) {
        return 29u;
    }
    return k_days[m - 1u];
}

obda_err_t obda_nmea_rmc_time(const char *sentence, uint32_t *unix_s)
{
    const char *f;
    size_t len;

    if (sentence == NULL || unix_s == NULL) {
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
    if (field_is(f, len, 'V')) {
        return OBDA_ERR_NOT_FOUND;
    }
    if (!field_is(f, len, 'A')) {
        return OBDA_ERR_PARSE;
    }
    /* NMEA 2.3+ mode: only an autonomous or differential fix carries a time we trust. */
    const char *mode;
    size_t mode_len;
    if (get_field(sentence, 12u, &mode, &mode_len) && !field_is(mode, mode_len, 'A') &&
        !field_is(mode, mode_len, 'D')) {
        return OBDA_ERR_NOT_FOUND;
    }

    const char *t;
    size_t tlen;
    const char *d;
    size_t dlen;
    if (!get_field(sentence, 1u, &t, &tlen) || !get_field(sentence, 9u, &d, &dlen)) {
        return OBDA_ERR_PARSE;
    }
    if (tlen == 0u || dlen == 0u) {
        return OBDA_ERR_NOT_FOUND; /* fix without time or date yet */
    }
    /* hhmmss[.f+] */
    uint32_t hh;
    uint32_t mi;
    uint32_t ss;
    if (tlen < 6u || !digits(t, 2u, &hh) || !digits(t + 2, 2u, &mi) || !digits(t + 4, 2u, &ss)) {
        return OBDA_ERR_PARSE;
    }
    if (tlen > 6u) {
        uint32_t frac;
        if (t[6] != '.' || tlen == 7u || tlen > 16u || !digits(t + 7, tlen - 7u, &frac)) {
            return OBDA_ERR_PARSE;
        }
    }
    if (hh > 23u || mi > 59u || ss > 59u) {
        return OBDA_ERR_PARSE; /* a leap second (60) is skipped: the next sentence sets the time */
    }
    /* ddmmyy, years 2000-2099 */
    uint32_t dd;
    uint32_t mo;
    uint32_t yy;
    if (dlen != 6u || !digits(d, 2u, &dd) || !digits(d + 2, 2u, &mo) || !digits(d + 4, 2u, &yy)) {
        return OBDA_ERR_PARSE;
    }
    uint32_t year = 2000u + yy;
    if (mo < 1u || mo > 12u || dd < 1u || dd > days_in_month(year, mo)) {
        return OBDA_ERR_PARSE;
    }
    uint64_t t_s = (uint64_t)days_from_civil(year, mo, dd) * 86400u + hh * 3600u + mi * 60u + ss;
    *unix_s = (uint32_t)t_s; /* <= 2099-12-31T23:59:59Z = 4102444799 < 2^32 */
    return OBDA_OK;
}
