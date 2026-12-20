/* SECURITY-REVIEW: vehicle identification and profile selection (see obda_vident.h). */
#include "obda_vident.h"

#include <string.h>

#define VIN_LEN 17u
#define RESP_MAX 160u /* 49 04 <count> + up to 9 CALIDs; a longer answer fails the read */

static void wipe(volatile uint8_t *p, size_t n)
{
    for (size_t i = 0u; i < n; i++) {
        p[i] = 0u;
    }
}

static char upper(char c)
{
    return (c >= 'a' && c <= 'z') ? (char)(c - 'a' + 'A') : c;
}

/* ISO 3779 VIN characters: digits and A-Z without I, O, Q. */
static bool vin_char_ok(char c)
{
    if (c >= '0' && c <= '9') {
        return true;
    }
    return c >= 'A' && c <= 'Z' && c != 'I' && c != 'O' && c != 'Q';
}

/* Trims NUL and space padding at both ends: [*start, *start + *len). */
static void trim(const uint8_t *d, size_t n, size_t *start, size_t *len)
{
    size_t a = 0u;
    size_t b = n;
    while (a < b && (d[a] == 0u || d[a] == (uint8_t)' ')) {
        a++;
    }
    while (b > a && (d[b - 1u] == 0u || d[b - 1u] == (uint8_t)' ')) {
        b--;
    }
    *start = a;
    *len = b - a;
}

obda_err_t obda_vident_parse_vin(const uint8_t *resp, size_t len, obda_vident_t *id)
{
    if (resp == NULL || id == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (len < 3u || resp[0] != 0x49u || resp[1] != 0x02u) {
        return OBDA_ERR_PARSE;
    }
    id->has_wmi = false;
    memset(id->wmi, 0, sizeof id->wmi);
    size_t a;
    size_t n;
    trim(resp + 3, len - 3u, &a, &n);
    if (n != VIN_LEN) {
        return OBDA_OK; /* not a 17-character VIN (e.g. a JDM chassis number): no WMI */
    }
    const uint8_t *v = resp + 3 + a;
    for (size_t i = 0u; i < VIN_LEN; i++) {
        if (!vin_char_ok(upper((char)v[i]))) {
            return OBDA_OK;
        }
    }
    for (size_t i = 0u; i < 3u; i++) {
        id->wmi[i] = upper((char)v[i]);
    }
    id->wmi[3] = '\0';
    id->has_wmi = true;
    return OBDA_OK;
}

obda_err_t obda_vident_parse_calid(const uint8_t *resp, size_t len, obda_vident_t *id)
{
    if (resp == NULL || id == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (len < 3u || resp[0] != 0x49u || resp[1] != 0x04u || (len - 3u) % OBDA_VIDENT_CALID_LEN != 0u) {
        return OBDA_ERR_PARSE;
    }
    id->calid_count = 0u;
    memset(id->calid, 0, sizeof id->calid);
    for (size_t off = 3u; off < len && id->calid_count < OBDA_VIDENT_MAX_CALIDS; off += OBDA_VIDENT_CALID_LEN) {
        size_t a;
        size_t n;
        trim(resp + off, OBDA_VIDENT_CALID_LEN, &a, &n);
        if (n == 0u) {
            continue;
        }
        bool printable = true;
        for (size_t i = 0u; i < n; i++) {
            uint8_t c = resp[off + a + i];
            if (c < 0x20u || c >= 0x7Fu) {
                printable = false;
            }
        }
        if (!printable) {
            continue;
        }
        char *dst = id->calid[id->calid_count++];
        for (size_t i = 0u; i < n; i++) {
            dst[i] = upper((char)resp[off + a + i]);
        }
        dst[n] = '\0';
    }
    return OBDA_OK;
}

obda_err_t obda_vident_read(const obda_vs_reader_t *reader, const obda_profile_ecu_t *ecu, obda_vident_t *out)
{
    if (out != NULL) {
        memset(out, 0, sizeof *out);
    }
    if (reader == NULL || reader->begin == NULL || reader->end == NULL || reader->read == NULL || ecu == NULL ||
        out == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (reader->begin(reader->user) != OBDA_OK) {
        return OBDA_ERR_RATE_LIMITED;
    }
    static const uint8_t k_vin[] = {0x09u, 0x02u};
    static const uint8_t k_calid[] = {0x09u, 0x04u};
    uint8_t resp[RESP_MAX];
    size_t n = 0u;
    if (reader->read(reader->user, ecu, k_vin, sizeof k_vin, resp, sizeof resp, &n) == OBDA_OK && n <= sizeof resp) {
        (void)obda_vident_parse_vin(resp, n, out);
    }
    wipe(resp, sizeof resp); /* the full VIN never outlives this call */
    n = 0u;
    if (reader->read(reader->user, ecu, k_calid, sizeof k_calid, resp, sizeof resp, &n) == OBDA_OK &&
        n <= sizeof resp) {
        (void)obda_vident_parse_calid(resp, n, out);
    }
    wipe(resp, sizeof resp);
    reader->end(reader->user);
    return (out->has_wmi || out->calid_count > 0u) ? OBDA_OK : OBDA_ERR_NOT_FOUND;
}

const char *obda_vsel_status_name(obda_vsel_status_t status)
{
    switch (status) {
    case OBDA_VSEL_NONE:
        return "NONE";
    case OBDA_VSEL_SELECTED:
        return "SELECTED";
    case OBDA_VSEL_AMBIGUOUS:
        return "AMBIGUOUS";
    case OBDA_VSEL_NEEDS_CALID:
        return "NEEDS_CALID";
    default:
        return "?";
    }
}

static bool starts_with_ci(const char *s, const char *prefix)
{
    size_t i = 0u;
    for (; prefix[i] != '\0'; i++) {
        if (s[i] == '\0' || upper(s[i]) != upper(prefix[i])) {
            return false;
        }
    }
    return i > 0u;
}

/* Longest CALID prefix of the entry that starts any of the CALIDs; 0 = none. */
static size_t calid_match(const obda_profile_entry_t *e, const obda_vident_t *id)
{
    size_t best = 0u;
    if (e->calid_prefix == NULL) {
        return 0u;
    }
    for (uint8_t p = 0u; p < e->calid_prefix_count; p++) {
        const char *prefix = e->calid_prefix[p];
        if (prefix == NULL) {
            continue;
        }
        for (uint8_t c = 0u; c < id->calid_count && c < OBDA_VIDENT_MAX_CALIDS; c++) {
            size_t plen = strlen(prefix);
            if (plen > best && starts_with_ci(id->calid[c], prefix)) {
                best = plen;
            }
        }
    }
    return best;
}

static bool wmi_match(const obda_profile_entry_t *e, const obda_vident_t *id)
{
    if (!id->has_wmi || e->vin_wmi == NULL) {
        return false;
    }
    for (uint8_t i = 0u; i < e->vin_wmi_count; i++) {
        const char *w = e->vin_wmi[i];
        if (w != NULL && strlen(w) == 3u && upper(w[0]) == id->wmi[0] && upper(w[1]) == id->wmi[1] &&
            upper(w[2]) == id->wmi[2]) {
            return true;
        }
    }
    return false;
}

obda_vsel_t obda_vsel_select(const obda_profile_entry_t *set, const obda_vident_t *id, bool require_calid)
{
    obda_vsel_t out = {OBDA_VSEL_NONE, NULL, 0u, false, false};
    if (set == NULL || id == NULL) {
        return out;
    }
    unsigned best_score = 0u;
    size_t best_prefix = 0u;
    bool tie = false;
    for (size_t i = 0u; i < OBDA_VSEL_MAX_ENTRIES && set[i].profile != NULL; i++) {
        const obda_profile_entry_t *e = &set[i];
        if (!obda_vs_entry_ok(e)) {
            continue;
        }
        size_t prefix = calid_match(e, id);
        bool wmi = wmi_match(e, id);
        unsigned score = (prefix > 0u ? 2u : 0u) + (wmi ? 1u : 0u);
        if (score == 0u) {
            continue;
        }
        if (score > best_score || (score == best_score && prefix > best_prefix)) {
            best_score = score;
            best_prefix = prefix;
            tie = false;
            out.entry = e;
            out.index = i;
            out.by_calid = prefix > 0u;
            out.by_wmi = wmi;
        } else if (score == best_score && prefix == best_prefix) {
            tie = true;
        }
    }
    if (out.entry == NULL) {
        return out;
    }
    if (tie) {
        return (obda_vsel_t){OBDA_VSEL_AMBIGUOUS, NULL, 0u, out.by_calid, out.by_wmi};
    }
    if (require_calid && !out.by_calid) {
        return (obda_vsel_t){OBDA_VSEL_NEEDS_CALID, NULL, 0u, false, true};
    }
    out.status = OBDA_VSEL_SELECTED;
    return out;
}

const obda_profile_entry_t *obda_vsel_after_ident(const obda_profile_entry_t *current, obda_err_t read_err,
                                                  const obda_vsel_t *sel, bool last_attempt)
{
    if (read_err == OBDA_OK) {
        return (sel != NULL && sel->status == OBDA_VSEL_SELECTED) ? sel->entry : NULL;
    }
    return last_attempt ? NULL : current;
}

const obda_profile_entry_t *obda_vsel_find(const obda_profile_entry_t *set, size_t index, const char *sha256)
{
    if (set == NULL || sha256 == NULL || index >= OBDA_VSEL_MAX_ENTRIES) {
        return NULL;
    }
    for (size_t i = 0u; i <= index; i++) {
        if (set[i].profile == NULL) {
            return NULL;
        }
    }
    const obda_profile_entry_t *e = &set[index];
    if (e->content_sha256 == NULL || strcmp(e->content_sha256, sha256) != 0 || !obda_vs_entry_ok(e)) {
        return NULL;
    }
    return e;
}
