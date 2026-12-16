#include "obda_modem.h"

#include <stdbool.h>
#include <stddef.h>
#include <string.h>

/* Reads 1..3 decimal digits; returns false if there are none or more than three. */
static bool read_small_uint(const char **p, unsigned *out)
{
    unsigned value = 0u;
    unsigned digits = 0u;
    while (**p >= '0' && **p <= '9') {
        if (++digits > 3u) {
            return false;
        }
        value = value * 10u + (unsigned)(**p - '0');
        (*p)++;
    }
    *out = value;
    return digits > 0u;
}

obda_err_t obda_modem_parse_csq(const char *line, int16_t *rssi_dbm)
{
    static const char prefix[] = "+CSQ:";
    unsigned rssi;
    unsigned ber;

    if (line == NULL || rssi_dbm == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (strncmp(line, prefix, sizeof prefix - 1u) != 0) {
        return OBDA_ERR_PARSE;
    }
    const char *p = line + sizeof prefix - 1u;
    while (*p == ' ') {
        p++;
    }
    if (!read_small_uint(&p, &rssi) || *p != ',') {
        return OBDA_ERR_PARSE;
    }
    p++;
    if (!read_small_uint(&p, &ber)) {
        return OBDA_ERR_PARSE;
    }
    if (*p == '\r') {
        p++;
    }
    if (*p == '\n') {
        p++;
    }
    if (*p != '\0' || (ber > 7u && ber != 99u)) {
        return OBDA_ERR_PARSE;
    }
    if (rssi == 99u) {
        return OBDA_ERR_NOT_FOUND;
    }
    if (rssi > 31u) {
        return OBDA_ERR_PARSE;
    }
    *rssi_dbm = (int16_t)(-113 + 2 * (int)rssi);
    return OBDA_OK;
}
