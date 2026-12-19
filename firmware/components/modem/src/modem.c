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

/* ---- Field splitting for "+XXX: a,"b,c",,d" lines ---------------------------------------- */

typedef struct {
    const char *p;
    size_t len;
    bool quoted;
} field_t;

#define MAX_FIELDS 12u

/* Returns the text after `prefix` (and any spaces), or NULL when the line does not start with it. */
static const char *after_prefix(const char *line, const char *prefix)
{
    size_t n = strlen(prefix);
    if (strncmp(line, prefix, n) != 0) {
        return NULL;
    }
    line += n;
    while (*line == ' ') {
        line++;
    }
    return line;
}

/*
 * Splits comma-separated fields. A field is either "quoted" (may contain commas, no escapes, as
 * in 27.007) or bare (no quotes inside). Trailing CR/LF is ignored. Returns false on malformed
 * input or more than `max` fields.
 */
static bool split_fields(const char *s, field_t *fields, size_t max, size_t *count)
{
    size_t end = strlen(s);
    size_t i = 0u;
    size_t n = 0u;

    while (end > 0u && (s[end - 1u] == '\r' || s[end - 1u] == '\n')) {
        end--;
    }
    if (end == 0u) {
        *count = 0u;
        return true;
    }
    for (;;) {
        while (i < end && s[i] == ' ') {
            i++;
        }
        if (n == max) {
            return false;
        }
        if (i < end && s[i] == '"') {
            size_t start = i + 1u;
            size_t j = start;
            while (j < end && s[j] != '"') {
                j++;
            }
            if (j == end) {
                return false;
            }
            fields[n].p = s + start;
            fields[n].len = j - start;
            fields[n].quoted = true;
            i = j + 1u;
        } else {
            size_t start = i;
            while (i < end && s[i] != ',') {
                if (s[i] == '"') {
                    return false;
                }
                i++;
            }
            size_t len = i - start;
            while (len > 0u && s[start + len - 1u] == ' ') {
                len--;
            }
            fields[n].p = s + start;
            fields[n].len = len;
            fields[n].quoted = false;
        }
        n++;
        if (i == end) {
            break;
        }
        if (s[i] != ',') {
            return false;
        }
        i++;
        if (i == end) { /* trailing comma: one more empty field */
            if (n == max) {
                return false;
            }
            fields[n].p = s + i;
            fields[n].len = 0u;
            fields[n].quoted = false;
            n++;
            break;
        }
    }
    *count = n;
    return true;
}

/* A bare decimal field of 1..max_digits digits. */
static bool field_uint(const field_t *f, size_t max_digits, uint32_t *out)
{
    uint32_t value = 0u;
    if (f->quoted || f->len == 0u || f->len > max_digits) {
        return false;
    }
    for (size_t i = 0u; i < f->len; i++) {
        char c = f->p[i];
        if (c < '0' || c > '9') {
            return false;
        }
        value = value * 10u + (uint32_t)(c - '0');
    }
    *out = value;
    return true;
}

static bool field_is_empty(const field_t *f)
{
    return !f->quoted && f->len == 0u;
}

static bool field_equals(const field_t *f, const char *text)
{
    size_t n = strlen(text);
    return f->len == n && memcmp(f->p, text, n) == 0;
}

/* Quoted hex of 1..8 characters, or an empty field (location fields: shape check only). */
static bool field_is_hex_or_empty(const field_t *f)
{
    if (field_is_empty(f) || (f->quoted && f->len == 0u)) {
        return true;
    }
    if (!f->quoted || f->len > 8u) {
        return false;
    }
    for (size_t i = 0u; i < f->len; i++) {
        char c = f->p[i];
        bool hex = (c >= '0' && c <= '9') || (c >= 'A' && c <= 'F') || (c >= 'a' && c <= 'f');
        if (!hex) {
            return false;
        }
    }
    return true;
}

/* Copies a quoted, printable field into a NUL-terminated buffer of cap + 1 bytes. */
static bool field_copy(const field_t *f, char *out, size_t cap)
{
    if (!f->quoted || f->len > cap) {
        return false;
    }
    for (size_t i = 0u; i < f->len; i++) {
        unsigned char c = (unsigned char)f->p[i];
        if (c < 0x20u || c == 0x7Fu) {
            return false;
        }
        out[i] = (char)c;
    }
    out[f->len] = '\0';
    return true;
}

static obda_modem_rat_t rat_from_act(uint32_t act)
{
    switch (act) {
    case 0u: /* GSM */
    case 1u: /* GSM Compact */
    case 3u: /* GSM w/EGPRS */
    case 8u: /* EC-GSM-IoT */
        return OBDA_RAT_GSM;
    case 7u: /* E-UTRAN */
        return OBDA_RAT_LTE;
    default:
        return OBDA_RAT_OTHER;
    }
}

/* ---- Registration -------------------------------------------------------------------------- */

obda_err_t obda_modem_parse_reg(const char *line, bool solicited, obda_modem_reg_t *out)
{
    static const struct {
        const char *prefix;
        obda_modem_reg_domain_t domain;
    } kinds[] = {
        {"+CREG:", OBDA_REG_DOMAIN_CS},
        {"+CGREG:", OBDA_REG_DOMAIN_GPRS},
        {"+CEREG:", OBDA_REG_DOMAIN_EPS},
    };
    field_t f[MAX_FIELDS];
    size_t count = 0u;
    const char *rest = NULL;
    obda_modem_reg_domain_t domain = OBDA_REG_DOMAIN_CS;
    uint32_t value;

    if (line == NULL || out == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    for (size_t k = 0u; k < sizeof kinds / sizeof kinds[0]; k++) {
        rest = after_prefix(line, kinds[k].prefix);
        if (rest != NULL) {
            domain = kinds[k].domain;
            break;
        }
    }
    if (rest == NULL || !split_fields(rest, f, MAX_FIELDS, &count)) {
        return OBDA_ERR_PARSE;
    }
    size_t i = 0u;
    if (solicited) {
        if (count < 2u || !field_uint(&f[0], 1u, &value) || value > 5u) {
            return OBDA_ERR_PARSE;
        }
        i = 1u;
    }
    if (count <= i || !field_uint(&f[i], 2u, &value) || value > 10u) {
        return OBDA_ERR_PARSE;
    }
    uint8_t stat = (uint8_t)value;
    i++;
    obda_modem_rat_t rat = OBDA_RAT_NONE;
    size_t extra = count - i;
    if (extra == 1u) {
        return OBDA_ERR_PARSE; /* a location area without a cell ID */
    }
    if (extra >= 2u) {
        if (!field_is_hex_or_empty(&f[i]) || !field_is_hex_or_empty(&f[i + 1u])) {
            return OBDA_ERR_PARSE;
        }
        if (extra >= 3u && !field_is_empty(&f[i + 2u])) {
            if (!field_uint(&f[i + 2u], 2u, &value)) {
                return OBDA_ERR_PARSE;
            }
            rat = rat_from_act(value);
        }
        /* Later fields (RAC, cause type, reject cause, PSM timers) are not needed. */
    }
    out->domain = domain;
    out->stat = stat;
    out->rat = rat;
    return OBDA_OK;
}

bool obda_modem_reg_is_registered(uint8_t stat, bool allow_roaming)
{
    return stat == (uint8_t)OBDA_REG_HOME || (allow_roaming && stat == (uint8_t)OBDA_REG_ROAMING);
}

/* ---- SIM, operator ------------------------------------------------------------------------- */

obda_err_t obda_modem_parse_cpin(const char *line, obda_modem_sim_t *out)
{
    field_t f[2];
    size_t count = 0u;

    if (line == NULL || out == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    const char *rest = after_prefix(line, "+CPIN:");
    if (rest == NULL || !split_fields(rest, f, 1u, &count) || count != 1u || f[0].len == 0u) {
        return OBDA_ERR_PARSE;
    }
    if (field_equals(&f[0], "READY")) {
        *out = OBDA_SIM_READY;
    } else if (field_equals(&f[0], "SIM PIN") || field_equals(&f[0], "SIM PIN2")) {
        *out = OBDA_SIM_PIN_REQUIRED;
    } else if (field_equals(&f[0], "SIM PUK") || field_equals(&f[0], "SIM PUK2")) {
        *out = OBDA_SIM_PUK_REQUIRED;
    } else {
        *out = OBDA_SIM_OTHER;
    }
    return OBDA_OK;
}

obda_err_t obda_modem_parse_cops(const char *line, obda_modem_cops_t *out)
{
    field_t f[MAX_FIELDS];
    size_t count = 0u;
    uint32_t mode;
    uint32_t value;
    obda_modem_cops_t result;

    if (line == NULL || out == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    const char *rest = after_prefix(line, "+COPS:");
    if (rest == NULL || !split_fields(rest, f, MAX_FIELDS, &count) || count == 0u || count == 2u ||
        count > 4u || !field_uint(&f[0], 1u, &mode) || mode > 4u) {
        return OBDA_ERR_PARSE;
    }
    memset(&result, 0, sizeof result);
    result.mode = (uint8_t)mode;
    result.rat = OBDA_RAT_NONE;
    if (count >= 3u) {
        if (!field_uint(&f[1], 1u, &value) || value > 2u ||
            !field_copy(&f[2], result.oper, OBDA_MODEM_OPER_MAX)) {
            return OBDA_ERR_PARSE;
        }
        result.has_oper = true;
        if (count == 4u) {
            if (!field_uint(&f[3], 2u, &value)) {
                return OBDA_ERR_PARSE;
            }
            result.rat = rat_from_act(value);
        }
    }
    *out = result;
    return OBDA_OK;
}

/* ---- SMS ----------------------------------------------------------------------------------- */

static bool sms_stat(const field_t *f, obda_modem_sms_stat_t *out)
{
    if (!f->quoted) {
        return false;
    }
    if (field_equals(f, "REC UNREAD")) {
        *out = OBDA_SMS_STAT_REC_UNREAD;
    } else if (field_equals(f, "REC READ")) {
        *out = OBDA_SMS_STAT_REC_READ;
    } else if (field_equals(f, "STO UNSENT")) {
        *out = OBDA_SMS_STAT_STO_UNSENT;
    } else if (field_equals(f, "STO SENT")) {
        *out = OBDA_SMS_STAT_STO_SENT;
    } else {
        *out = OBDA_SMS_STAT_OTHER;
    }
    return true;
}

static bool quoted_or_empty(const field_t *f)
{
    return f->quoted || field_is_empty(f);
}

/* Optional small number: empty -> -1. */
static bool field_opt_i16(const field_t *f, int16_t *out)
{
    uint32_t value;
    if (field_is_empty(f)) {
        *out = -1;
        return true;
    }
    if (!field_uint(f, 3u, &value) || value > 999u) {
        return false;
    }
    *out = (int16_t)value;
    return true;
}

obda_err_t obda_modem_parse_cmgr(const char *line, obda_modem_sms_header_t *out)
{
    field_t f[MAX_FIELDS];
    size_t count = 0u;
    obda_modem_sms_header_t h;

    if (line == NULL || out == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    const char *rest = after_prefix(line, "+CMGR:");
    if (rest == NULL || !split_fields(rest, f, MAX_FIELDS, &count) || (count != 4u && count != 11u)) {
        return OBDA_ERR_PARSE;
    }
    memset(&h, 0, sizeof h);
    h.dcs = -1;
    h.length = -1;
    if (!sms_stat(&f[0], &h.stat) || !field_copy(&f[1], h.sender, OBDA_MODEM_SENDER_MAX) ||
        !quoted_or_empty(&f[2]) || !f[3].quoted) {
        return OBDA_ERR_PARSE;
    }
    if (count == 11u && (!field_opt_i16(&f[7], &h.dcs) || !field_opt_i16(&f[10], &h.length))) {
        return OBDA_ERR_PARSE;
    }
    *out = h;
    return OBDA_OK;
}

obda_err_t obda_modem_parse_cmgl(const char *line, obda_modem_sms_header_t *out)
{
    field_t f[MAX_FIELDS];
    size_t count = 0u;
    uint32_t index;
    obda_modem_sms_header_t h;

    if (line == NULL || out == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    const char *rest = after_prefix(line, "+CMGL:");
    if (rest == NULL || !split_fields(rest, f, MAX_FIELDS, &count) || (count != 5u && count != 7u)) {
        return OBDA_ERR_PARSE;
    }
    memset(&h, 0, sizeof h);
    h.dcs = -1;
    h.length = -1;
    if (!field_uint(&f[0], 3u, &index) || !sms_stat(&f[1], &h.stat) ||
        !field_copy(&f[2], h.sender, OBDA_MODEM_SENDER_MAX) || !quoted_or_empty(&f[3]) ||
        !quoted_or_empty(&f[4])) {
        return OBDA_ERR_PARSE;
    }
    if (count == 7u && !field_opt_i16(&f[6], &h.length)) {
        return OBDA_ERR_PARSE;
    }
    h.index = (uint16_t)index;
    *out = h;
    return OBDA_OK;
}

obda_err_t obda_modem_parse_cmti(const char *line, uint16_t *index)
{
    field_t f[3];
    size_t count = 0u;
    uint32_t value;

    if (line == NULL || index == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    const char *rest = after_prefix(line, "+CMTI:");
    if (rest == NULL || !split_fields(rest, f, 2u, &count) || count != 2u || !f[0].quoted ||
        f[0].len == 0u || f[0].len > 4u || !field_uint(&f[1], 3u, &value)) {
        return OBDA_ERR_PARSE;
    }
    *index = (uint16_t)value;
    return OBDA_OK;
}

/* ---- Redaction ----------------------------------------------------------------------------- */

static bool is_hex_char(char c)
{
    return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'F') || (c >= 'a' && c <= 'f');
}

void obda_modem_redact(const char *in, char *out, size_t out_size)
{
    size_t o = 0u;
    size_t i = 0u;

    if (in == NULL || out == NULL || out_size == 0u) {
        return;
    }
    while (in[i] != '\0' && o + 1u < out_size) {
        if (is_hex_char(in[i])) {
            size_t run = 0u;
            bool digit = false;
            while (is_hex_char(in[i + run])) {
                digit = digit || (in[i + run] >= '0' && in[i + run] <= '9');
                run++;
            }
            bool mask = digit && run >= 5u;
            for (size_t k = 0u; k < run && o + 1u < out_size; k++) {
                out[o++] = mask ? '*' : in[i + k];
            }
            i += run;
            continue;
        }
        unsigned char c = (unsigned char)in[i];
        out[o++] = (c < 0x20u || c >= 0x7Fu) ? '.' : (char)c;
        i++;
    }
    out[o] = '\0';
}

/* ---- SMS send checks ------------------------------------------------------------------------ */

bool obda_modem_sms_text_ok(const char *text, size_t len)
{
    if (text == NULL || len == 0u || len > OBDA_MODEM_SMS_SEND_MAX) {
        return false;
    }
    for (size_t i = 0u; i < len; i++) {
        unsigned char c = (unsigned char)text[i];
        if (c < 0x20u || c > 0x7Eu || strchr("[\\]^{|}~`@", (int)c) != NULL) {
            return false;
        }
    }
    return true;
}

bool obda_modem_phone_ok(const char *number)
{
    if (number == NULL) {
        return false;
    }
    const char *p = number[0] == '+' ? number + 1 : number;
    size_t digits = 0u;
    for (; *p != '\0'; p++) {
        if (*p < '0' || *p > '9' || ++digits > 15u) {
            return false;
        }
    }
    return digits >= 5u;
}

/* ---- RI wake ------------------------------------------------------------------------------- */

void obda_modem_ri_timing_defaults(obda_modem_ri_timing_t *timing)
{
    if (timing == NULL) {
        return;
    }
    /* SIMCom A7670 series (AT manual / hardware design): SMS ~120 ms, URC/data ~60 ms, a call
     * keeps RI toggling or low for seconds. `unverified`: measure on the bench (P3-01). */
    timing->sms_min_ms = 90u;
    timing->sms_max_ms = 200u;
    timing->data_min_ms = 30u;
    timing->data_max_ms = 89u;
    timing->call_min_ms = 1000u;
}

obda_modem_ri_action_t obda_modem_ri_decide(const obda_modem_ri_event_t *event,
                                            const obda_modem_ri_timing_t *timing)
{
    if (event == NULL || timing == NULL) {
        return OBDA_RI_WAKE_UNKNOWN;
    }
    if (event->cmti_seen) {
        return OBDA_RI_WAKE_SMS;
    }
    if (event->data_urc_seen) {
        return OBDA_RI_WAKE_DATA;
    }
    if (event->ring_seen) {
        return OBDA_RI_WAKE_CALL;
    }
    uint32_t w = event->pulse_ms;
    if (w >= timing->sms_min_ms && w <= timing->sms_max_ms) {
        return OBDA_RI_WAKE_SMS;
    }
    if (w >= timing->data_min_ms && w <= timing->data_max_ms) {
        /* A data pulse without its URC means the bytes were lost: resync instead. */
        return OBDA_RI_WAKE_UNKNOWN;
    }
    if (timing->call_min_ms > 0u && w >= timing->call_min_ms) {
        return OBDA_RI_WAKE_CALL;
    }
    return OBDA_RI_WAKE_UNKNOWN;
}

/* ---- Backoff ------------------------------------------------------------------------------- */

uint32_t obda_modem_backoff_ms(uint32_t attempt, uint32_t base_ms, uint32_t max_ms, uint32_t rnd)
{
    uint32_t d = base_ms;
    for (uint32_t i = 0u; i < attempt && d < max_ms; i++) {
        d = (d > UINT32_MAX / 2u) ? UINT32_MAX : d * 2u;
    }
    if (d > max_ms) {
        d = max_ms;
    }
    uint32_t half = d / 2u;
    uint32_t span = d - half; /* result in [half, d] */
    return half + (span == UINT32_MAX ? rnd : rnd % (span + 1u));
}
