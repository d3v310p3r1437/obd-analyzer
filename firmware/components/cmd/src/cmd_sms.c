/* SECURITY-REVIEW: SMS command channel, see obda_sms.h and command-protocol.md section 3. */
#include "obda_sms.h"

#include <string.h>

#include "cmd_validate.h"
#include "obda_b64url.h"
#include "obda_crypto.h"

static const char k_request_domain[] = "OBDA-SMS";
static const char k_reply_domain[] = "OBDA-SMS-R";
static const char k_salt[] = "OBDA-v1";

static const char *const k_status_words[OBDA_SMS_STATUS_COUNT] = {"OK", "DENIED", "PRECOND", "UNSUPPORTED",
                                                                   "BUSY", "ERROR"};

const char *obda_sms_result_name(obda_sms_result_t result)
{
    switch (result) {
    case OBDA_SMS_OK:
        return "OK";
    case OBDA_SMS_FORMAT:
        return "FORMAT";
    case OBDA_SMS_UNKNOWN_KID:
        return "UNKNOWN_KID";
    case OBDA_SMS_REVOKED:
        return "REVOKED";
    case OBDA_SMS_BAD_MAC:
        return "BAD_MAC";
    case OBDA_SMS_REPLAY:
        return "REPLAY";
    case OBDA_SMS_EXPIRED:
        return "EXPIRED";
    case OBDA_SMS_INTERNAL:
    default:
        return "INTERNAL";
    }
}

/* Appends n bytes at *pos in buf (cap). False on overflow. */
static bool append(char *buf, size_t cap, size_t *pos, const char *s, size_t n)
{
    if (n > cap - *pos) {
        return false;
    }
    memcpy(&buf[*pos], s, n);
    *pos += n;
    return true;
}

static size_t u32_to_dec(uint32_t v, char out[11])
{
    char tmp[10];
    size_t n = 0u;
    do {
        tmp[n++] = (char)('0' + (int)(v % 10u));
        v /= 10u;
    } while (v > 0u);
    for (size_t k = 0u; k < n; k++) {
        out[k] = tmp[n - 1u - k];
    }
    out[n] = '\0';
    return n;
}

/* tag = HMAC-SHA256(key, domain "|" device_id "|" body)[0:16]. */
static obda_err_t mac_tag(const char *domain, const uint8_t key[OBDA_SMS_KEY_LEN], const char *device_id,
                          const char *body, size_t body_len, uint8_t tag[OBDA_SMS_MAC_LEN])
{
    char msg[16u + OBDA_SMS_ID_MAX + OBDA_SMS_MAX_LEN];
    size_t pos = 0u;
    size_t device_len = strlen(device_id);
    if (!append(msg, sizeof msg, &pos, domain, strlen(domain)) || !append(msg, sizeof msg, &pos, "|", 1u) ||
        !append(msg, sizeof msg, &pos, device_id, device_len) || !append(msg, sizeof msg, &pos, "|", 1u) ||
        !append(msg, sizeof msg, &pos, body, body_len)) {
        return OBDA_ERR_INVALID_ARG;
    }
    uint8_t full[OBDA_CRYPTO_SHA256_LEN];
    obda_err_t err = obda_crypto_hmac_sha256(key, OBDA_SMS_KEY_LEN, (const uint8_t *)msg, pos, full);
    memcpy(tag, full, OBDA_SMS_MAC_LEN);
    memset(full, 0, sizeof full);
    return err;
}

static bool decode_mac(const char *text, size_t len, uint8_t mac[OBDA_SMS_MAC_LEN])
{
    size_t out_len = 0u;
    return len == OBDA_SMS_MAC_CHARS && obda_b64url_decode(text, len, mac, OBDA_SMS_MAC_LEN, &out_len) == OBDA_OK &&
           out_len == OBDA_SMS_MAC_LEN;
}

obda_err_t obda_sms_derive_user_key_gen(const uint8_t k_dev[OBDA_SMS_KEY_LEN], const char *user_id, uint32_t epoch,
                                        uint32_t gen, uint8_t out[OBDA_SMS_KEY_LEN])
{
    if (out == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    memset(out, 0, OBDA_SMS_KEY_LEN);
    if (k_dev == NULL || user_id == NULL || !obda_v_is_id(user_id, strlen(user_id))) {
        return OBDA_ERR_INVALID_ARG;
    }
    /* "sms|" user_id "|" epoch, then "|" gen only when gen != 0 (gen 0 = the original derivation). */
    char info[4u + OBDA_SMS_ID_MAX + 1u + 10u + 1u + 10u];
    char dec[11];
    size_t pos = 0u;
    size_t dec_len = u32_to_dec(epoch, dec);
    if (!append(info, sizeof info, &pos, "sms|", 4u) || !append(info, sizeof info, &pos, user_id, strlen(user_id)) ||
        !append(info, sizeof info, &pos, "|", 1u) || !append(info, sizeof info, &pos, dec, dec_len)) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (gen != 0u) {
        dec_len = u32_to_dec(gen, dec);
        if (!append(info, sizeof info, &pos, "|", 1u) || !append(info, sizeof info, &pos, dec, dec_len)) {
            return OBDA_ERR_INVALID_ARG;
        }
    }
    return obda_crypto_hkdf_sha256(k_dev, OBDA_SMS_KEY_LEN, (const uint8_t *)k_salt, sizeof k_salt - 1u,
                                   (const uint8_t *)info, pos, out, OBDA_SMS_KEY_LEN);
}

obda_err_t obda_sms_derive_user_key(const uint8_t k_dev[OBDA_SMS_KEY_LEN], const char *user_id, uint32_t epoch,
                                    uint8_t out[OBDA_SMS_KEY_LEN])
{
    return obda_sms_derive_user_key_gen(k_dev, user_id, epoch, 0u, out);
}

/* Splits text on '.' into at most max fields. Returns the field count, or max + 1 if there are more. */
static size_t split_dots(const char *text, size_t len, const char **start, size_t *flen, size_t max)
{
    size_t count = 0u;
    size_t field_start = 0u;
    for (size_t k = 0u; k <= len; k++) {
        if (k == len || text[k] == '.') {
            if (count == max) {
                return max + 1u;
            }
            start[count] = &text[field_start];
            flen[count] = k - field_start;
            count++;
            field_start = k + 1u;
        }
    }
    return count;
}

obda_sms_result_t obda_sms_verify(const char *text, size_t len, const obda_sms_verify_ctx_t *ctx,
                                  obda_sms_request_t *out)
{
    if (out == NULL || ctx == NULL || ctx->k_dev == NULL || ctx->device_id == NULL || ctx->lookup == NULL ||
        !obda_v_is_id(ctx->device_id, strlen(ctx->device_id))) {
        return OBDA_SMS_INTERNAL;
    }
    memset(out, 0, sizeof *out);

    /* 1. Format. */
    if (text == NULL || len == 0u || len > OBDA_SMS_MAX_LEN) {
        return OBDA_SMS_FORMAT;
    }
    const char *f[6];
    size_t fl[6];
    if (split_dots(text, len, f, fl, 6u) != 6u) {
        return OBDA_SMS_FORMAT;
    }
    uint8_t mac[OBDA_SMS_MAC_LEN];
    const obda_cmd_def_t *cmd = obda_cmd_by_sms_code(f[1], fl[1]);
    uint32_t ctr;
    uint32_t ts;
    if (fl[0] != 1u || f[0][0] != '1' || cmd == NULL || !obda_v_is_kid(f[2], fl[2]) ||
        !obda_v_parse_u32(f[3], fl[3], &ctr) || !obda_v_parse_u32(f[4], fl[4], &ts) || !decode_mac(f[5], fl[5], mac)) {
        return OBDA_SMS_FORMAT;
    }
    memcpy(out->kid, f[2], fl[2]);
    out->kid[fl[2]] = '\0';
    out->ctr = ctr;
    out->ts = ts;
    size_t body_len = (size_t)(f[5] - text) - 1u;

    /* 2. kid registered and not revoked. */
    obda_sms_kid_record_t rec;
    memset(&rec, 0, sizeof rec);
    if (!ctx->lookup(ctx->lookup_user, f[2], fl[2], &rec)) {
        return OBDA_SMS_UNKNOWN_KID;
    }
    if (rec.revoked) {
        return OBDA_SMS_REVOKED;
    }
    out->role = rec.role;

    /* 3. MAC, constant time. */
    uint8_t k_user[OBDA_SMS_KEY_LEN];
    uint8_t expected[OBDA_SMS_MAC_LEN];
    rec.user_id[OBDA_SMS_ID_MAX] = '\0';
    obda_err_t err = obda_sms_derive_user_key_gen(ctx->k_dev, rec.user_id, rec.epoch, rec.gen, k_user);
    if (err == OBDA_OK) {
        err = mac_tag(k_request_domain, k_user, ctx->device_id, text, body_len, expected);
    }
    memset(k_user, 0, sizeof k_user);
    if (err != OBDA_OK) {
        return OBDA_SMS_INTERNAL;
    }
    if (!obda_crypto_mac_equal(expected, mac, OBDA_SMS_MAC_LEN)) {
        return OBDA_SMS_BAD_MAC;
    }

    /* 4. Counter strictly increasing; the caller commits it before going on. */
    if (ctr <= rec.last_ctr) {
        return OBDA_SMS_REPLAY;
    }
    out->commit_ctr = true;

    /* 5. Time (command-protocol.md section 10.6): a high-risk command (UNL, EST) must carry its ts;
     * the window applies only with a trusted clock and a known ts. Without a trusted clock the
     * pipeline refuses UNL / EST later (CLOCK_UNTRUSTED). */
    if (cmd->risk == OBDA_CMD_RISK_HIGH && ts == 0u) {
        return OBDA_SMS_EXPIRED;
    }
    if (ctx->clock_trusted && ts != 0u) {
        uint32_t diff = ctx->now > ts ? ctx->now - ts : ts - ctx->now;
        if (diff > OBDA_SMS_TS_WINDOW_S) {
            return OBDA_SMS_EXPIRED;
        }
    }
    out->cmd = cmd;
    return OBDA_SMS_OK;
}

static bool data_ok(const char *d, size_t n)
{
    if (n == 0u) {
        return false;
    }
    for (size_t k = 0u; k < n; k++) {
        char c = d[k];
        if (!((c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '.' || c == ',' ||
              c == ':' || c == '+' || c == '_' || c == '-')) {
            return false;
        }
    }
    return true;
}

obda_err_t obda_sms_build_reply(const uint8_t k_user[OBDA_SMS_KEY_LEN], const char *device_id,
                                const obda_cmd_def_t *cmd, uint32_t ctr, obda_sms_status_t status, const char *data,
                                char *out, size_t cap, size_t *out_len)
{
    if (k_user == NULL || device_id == NULL || !obda_v_is_id(device_id, strlen(device_id)) || cmd == NULL ||
        obda_cmd_get(cmd->id) != cmd || (unsigned)status >= (unsigned)OBDA_SMS_STATUS_COUNT || out == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (data == NULL || data[0] == '\0') {
        data = "-";
    }
    size_t data_len = strlen(data);
    if (!data_ok(data, data_len)) {
        return OBDA_ERR_INVALID_ARG;
    }
    char text[OBDA_SMS_MAX_LEN + 1u];
    char dec[11];
    size_t dec_len = u32_to_dec(ctr, dec);
    const char *word = k_status_words[status];
    size_t pos = 0u;
    if (!append(text, OBDA_SMS_MAX_LEN, &pos, "1.R.", 4u) ||
        !append(text, OBDA_SMS_MAX_LEN, &pos, cmd->sms_code, strlen(cmd->sms_code)) ||
        !append(text, OBDA_SMS_MAX_LEN, &pos, ".", 1u) || !append(text, OBDA_SMS_MAX_LEN, &pos, dec, dec_len) ||
        !append(text, OBDA_SMS_MAX_LEN, &pos, ".", 1u) || !append(text, OBDA_SMS_MAX_LEN, &pos, word, strlen(word)) ||
        !append(text, OBDA_SMS_MAX_LEN, &pos, ".", 1u) || !append(text, OBDA_SMS_MAX_LEN, &pos, data, data_len)) {
        return OBDA_ERR_INVALID_ARG;
    }
    size_t body_len = pos;
    uint8_t tag[OBDA_SMS_MAC_LEN];
    obda_err_t err = mac_tag(k_reply_domain, k_user, device_id, text, body_len, tag);
    if (err != OBDA_OK) {
        return err;
    }
    if (!append(text, OBDA_SMS_MAX_LEN, &pos, ".", 1u)) {
        return OBDA_ERR_INVALID_ARG;
    }
    size_t mac_len = 0u;
    if (pos + OBDA_SMS_MAC_CHARS > OBDA_SMS_MAX_LEN ||
        obda_b64url_encode(tag, sizeof tag, &text[pos], sizeof text - pos, &mac_len) != OBDA_OK) {
        return OBDA_ERR_INVALID_ARG;
    }
    pos += mac_len;
    if (pos + 1u > cap) {
        return OBDA_ERR_INVALID_ARG;
    }
    memcpy(out, text, pos);
    out[pos] = '\0';
    if (out_len != NULL) {
        *out_len = pos;
    }
    return OBDA_OK;
}

obda_sms_result_t obda_sms_verify_reply(const char *text, size_t len, const uint8_t k_user[OBDA_SMS_KEY_LEN],
                                        const char *device_id, obda_sms_reply_t *out)
{
    if (out == NULL || k_user == NULL || device_id == NULL || !obda_v_is_id(device_id, strlen(device_id))) {
        return OBDA_SMS_INTERNAL;
    }
    memset(out, 0, sizeof *out);
    if (text == NULL || len == 0u || len > OBDA_SMS_MAX_LEN) {
        return OBDA_SMS_FORMAT;
    }
    /* First five fields, then the last field is the MAC and everything between is data. */
    const char *f[5];
    size_t fl[5];
    size_t pos = 0u;
    for (size_t i = 0u; i < 5u; i++) {
        size_t start = pos;
        while (pos < len && text[pos] != '.') {
            pos++;
        }
        if (pos >= len) {
            return OBDA_SMS_FORMAT;
        }
        f[i] = &text[start];
        fl[i] = pos - start;
        pos++;
    }
    size_t last_dot = len;
    while (last_dot > pos && text[last_dot - 1u] != '.') {
        last_dot--;
    }
    if (last_dot <= pos) {
        return OBDA_SMS_FORMAT; /* no separate data and mac fields */
    }
    const char *data = &text[pos];
    size_t data_len = last_dot - 1u - pos;
    const char *mac_text = &text[last_dot];
    size_t mac_text_len = len - last_dot;

    const obda_cmd_def_t *cmd = obda_cmd_by_sms_code(f[2], fl[2]);
    uint32_t ctr;
    int status = -1;
    for (int s = 0; s < (int)OBDA_SMS_STATUS_COUNT; s++) {
        if (strlen(k_status_words[s]) == fl[4] && memcmp(k_status_words[s], f[4], fl[4]) == 0) {
            status = s;
        }
    }
    uint8_t mac[OBDA_SMS_MAC_LEN];
    if (fl[0] != 1u || f[0][0] != '1' || fl[1] != 1u || f[1][0] != 'R' || cmd == NULL || status < 0 ||
        !obda_v_parse_u32(f[3], fl[3], &ctr) || !data_ok(data, data_len) || !decode_mac(mac_text, mac_text_len, mac)) {
        return OBDA_SMS_FORMAT;
    }
    uint8_t expected[OBDA_SMS_MAC_LEN];
    if (mac_tag(k_reply_domain, k_user, device_id, text, last_dot - 1u, expected) != OBDA_OK) {
        return OBDA_SMS_INTERNAL;
    }
    if (!obda_crypto_mac_equal(expected, mac, OBDA_SMS_MAC_LEN)) {
        return OBDA_SMS_BAD_MAC;
    }
    out->cmd = cmd;
    out->ctr = ctr;
    out->status = (obda_sms_status_t)status;
    out->data = data;
    out->data_len = data_len;
    return OBDA_SMS_OK;
}
