#include "obda_ota.h"

#include <stddef.h>

static bool parse_part(const char **p, uint16_t *out)
{
    const char *s = *p;
    uint32_t value = 0u;
    size_t digits = 0u;

    if (s[0] == '0' && s[1] >= '0' && s[1] <= '9') {
        return false; /* leading zero */
    }
    while (s[digits] >= '0' && s[digits] <= '9') {
        value = value * 10u + (uint32_t)(s[digits] - '0');
        digits++;
        if (digits > 5u || value > 65535u) {
            return false;
        }
    }
    if (digits == 0u) {
        return false;
    }
    *out = (uint16_t)value;
    *p = s + digits;
    return true;
}

obda_err_t obda_ota_version_parse(const char *text, obda_version_t *out)
{
    obda_version_t v;
    const char *p = text;

    if (text == NULL || out == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (!parse_part(&p, &v.major) || *p++ != '.') {
        return OBDA_ERR_PARSE;
    }
    if (!parse_part(&p, &v.minor) || *p++ != '.') {
        return OBDA_ERR_PARSE;
    }
    if (!parse_part(&p, &v.patch) || *p != '\0') {
        return OBDA_ERR_PARSE;
    }
    *out = v;
    return OBDA_OK;
}

static int cmp_u16(uint16_t a, uint16_t b)
{
    return (a > b) - (a < b);
}

int obda_ota_version_cmp(const obda_version_t *a, const obda_version_t *b)
{
    int c = cmp_u16(a->major, b->major);
    if (c == 0) {
        c = cmp_u16(a->minor, b->minor);
    }
    if (c == 0) {
        c = cmp_u16(a->patch, b->patch);
    }
    return c;
}

bool obda_ota_upgrade_allowed(const obda_version_t *running, const obda_version_t *candidate)
{
    if (running == NULL || candidate == NULL) {
        return false;
    }
    return obda_ota_version_cmp(candidate, running) > 0;
}
