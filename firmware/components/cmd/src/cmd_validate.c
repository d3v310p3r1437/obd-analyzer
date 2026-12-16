#include "cmd_validate.h"

#include <string.h>

static bool is_lower_alnum(char c)
{
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z');
}

static bool is_hex(char c)
{
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

bool obda_v_is_id(const char *s, size_t n)
{
    if (s == NULL || n == 0u || n > 64u) {
        return false;
    }
    for (size_t k = 0u; k < n; k++) {
        char c = s[k];
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-')) {
            return false;
        }
    }
    return true;
}

bool obda_v_is_kid(const char *s, size_t n)
{
    if (s == NULL || n == 0u || n > 8u) {
        return false;
    }
    for (size_t k = 0u; k < n; k++) {
        if (!is_lower_alnum(s[k])) {
            return false;
        }
    }
    return true;
}

bool obda_v_parse_u32(const char *s, size_t n, uint32_t *out)
{
    if (s == NULL || out == NULL || n == 0u || n > 10u || (n > 1u && s[0] == '0')) {
        return false;
    }
    uint64_t v = 0u;
    for (size_t k = 0u; k < n; k++) {
        if (s[k] < '0' || s[k] > '9') {
            return false;
        }
        v = v * 10u + (uint64_t)(s[k] - '0');
    }
    if (v > UINT32_MAX) {
        return false;
    }
    *out = (uint32_t)v;
    return true;
}

bool obda_v_is_uuid(const char *s, size_t n)
{
    if (s == NULL || n != 36u) {
        return false;
    }
    if ((memcmp(s, "00000000-0000-0000-0000-000000000000", 36u) == 0) ||
        (memcmp(s, "ffffffff-ffff-ffff-ffff-ffffffffffff", 36u) == 0)) {
        return true;
    }
    for (size_t k = 0u; k < 36u; k++) {
        bool dash = k == 8u || k == 13u || k == 18u || k == 23u;
        if (dash ? s[k] != '-' : !is_hex(s[k])) {
            return false;
        }
    }
    /* version nibble 1..8, variant nibble 8, 9, a, b (either case) */
    char version = s[14];
    char variant = s[19];
    return version >= '1' && version <= '8' &&
           (variant == '8' || variant == '9' || variant == 'a' || variant == 'b' || variant == 'A' ||
            variant == 'B');
}
