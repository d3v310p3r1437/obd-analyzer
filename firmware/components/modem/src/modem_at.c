#include "obda_modem_at.h"

#include <string.h>

#include "obda_modem.h"

static bool starts_with(const char *s, const char *prefix)
{
    return prefix != NULL && prefix[0] != '\0' && strncmp(s, prefix, strlen(prefix)) == 0;
}

static void trace(obda_at_t *at, bool tx, const char *text)
{
    char buf[OBDA_AT_LINE_MAX];
    if (at->cb.on_trace == NULL) {
        return;
    }
    obda_modem_redact(text, buf, sizeof buf);
    at->cb.on_trace(at->cb.ctx, tx, buf);
}

static void trace_data(obda_at_t *at, size_t len)
{
    /* SMS text and MQTT payloads never reach a log, not even redacted. */
    static const char digits[] = "0123456789";
    char buf[32] = "<data ";
    size_t n = strlen(buf);
    char tmp[12];
    size_t t = 0u;
    if (at->cb.on_trace == NULL) {
        return;
    }
    do {
        tmp[t++] = digits[len % 10u];
        len /= 10u;
    } while (len > 0u && t < sizeof tmp);
    while (t > 0u && n + 2u < sizeof buf) {
        buf[n++] = tmp[--t];
    }
    buf[n++] = '>';
    buf[n] = '\0';
    at->cb.on_trace(at->cb.ctx, false, buf);
}

static void clear_command(obda_at_t *at)
{
    at->cmd[0] = '\0';
    at->cmd_len = 0u;
    at->resp_prefix[0] = '\0';
    at->body_prefix = NULL;
    at->expect_data = false;
    at->in_body = false;
    at->payload = NULL;
    at->payload_len = 0u;
    at->wait_prompt = false;
    at->tx_cmd_pending = false;
    at->tx_payload_pending = false;
}

void obda_at_init(obda_at_t *at, const obda_at_callbacks_t *cb, const char *const *urc_prefixes)
{
    if (at == NULL) {
        return;
    }
    memset(at, 0, sizeof *at);
    if (cb != NULL) {
        at->cb = *cb;
    }
    at->urc_prefixes = urc_prefixes;
    at->status = OBDA_AT_IDLE;
    at->err_code = -1;
}

void obda_at_reset(obda_at_t *at)
{
    if (at == NULL) {
        return;
    }
    clear_command(at);
    at->status = OBDA_AT_IDLE;
    at->err_code = -1;
    at->line_len = 0u;
    at->line_overflow = false;
    at->skip_prompt_space = false;
    at->raw_left = 0u;
    at->raw_len = 0u;
    at->raw_truncated = false;
    at->drain_late_body = false;
}

obda_err_t obda_at_begin(obda_at_t *at, const obda_at_request_t *req, uint32_t now_ms)
{
    if (at == NULL || req == NULL || req->cmd == NULL || req->timeout_ms == 0u ||
        (req->payload == NULL) != (req->payload_len == 0u)) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (at->status != OBDA_AT_IDLE) {
        return OBDA_ERR_RATE_LIMITED;
    }
    size_t len = strlen(req->cmd);
    if (len < 2u || len > OBDA_AT_CMD_MAX || req->cmd[0] != 'A' || req->cmd[1] != 'T') {
        return OBDA_ERR_INVALID_ARG;
    }
    for (size_t i = 0u; i < len; i++) {
        unsigned char c = (unsigned char)req->cmd[i];
        if (c < 0x20u || c > 0x7Eu) {
            return OBDA_ERR_INVALID_ARG; /* no CR/LF/Ctrl-Z smuggled into a command */
        }
    }
    clear_command(at);
    memcpy(at->cmd, req->cmd, len);
    at->cmd[len] = '\r';
    at->cmd[len + 1u] = '\0';
    at->cmd_len = len + 1u;

    /* "AT+CREG?" / "AT+CMGR=3" -> "+CREG:" / "+CMGR:" */
    if (len > 3u && (req->cmd[2] == '+' || req->cmd[2] == '*' || req->cmd[2] == '$')) {
        size_t n = 0u;
        for (size_t i = 2u; i < len && n + 2u < sizeof at->resp_prefix; i++) {
            char c = req->cmd[i];
            if (c == '=' || c == '?') {
                break;
            }
            at->resp_prefix[n++] = c;
        }
        at->resp_prefix[n++] = ':';
        at->resp_prefix[n] = '\0';
    }
    at->body_prefix = req->body_prefix;
    at->payload = req->payload;
    at->payload_len = req->payload_len;
    at->wait_prompt = req->payload != NULL;
    at->tx_cmd_pending = true;
    at->started_ms = now_ms;
    at->timeout_ms = req->timeout_ms;
    at->err_code = -1;
    at->status = OBDA_AT_BUSY;
    at->drain_late_body = false;
    return OBDA_OK;
}

const uint8_t *obda_at_tx(obda_at_t *at, size_t *len)
{
    if (at == NULL || len == NULL) {
        return NULL;
    }
    *len = 0u;
    if (at->status != OBDA_AT_BUSY) {
        return NULL;
    }
    if (at->tx_cmd_pending) {
        at->tx_cmd_pending = false;
        at->cmd[at->cmd_len - 1u] = '\0';
        trace(at, true, at->cmd);
        at->cmd[at->cmd_len - 1u] = '\r';
        *len = at->cmd_len;
        return (const uint8_t *)at->cmd;
    }
    if (at->tx_payload_pending) {
        at->tx_payload_pending = false;
        if (at->cb.on_trace != NULL) {
            at->cb.on_trace(at->cb.ctx, true, "<payload>");
        }
        *len = at->payload_len;
        return at->payload;
    }
    return NULL;
}

/* Returns true (and sets status) when the line is a final result code. */
static bool final_code(obda_at_t *at, const char *line)
{
    obda_at_status_t status;
    const char *num = NULL;
    if (strcmp(line, "OK") == 0) {
        status = OBDA_AT_OK;
    } else if (strcmp(line, "ERROR") == 0) {
        status = OBDA_AT_ERROR;
    } else if (strncmp(line, "+CME ERROR:", 11u) == 0) {
        status = OBDA_AT_CME_ERROR;
        num = line + 11;
    } else if (strncmp(line, "+CMS ERROR:", 11u) == 0) {
        status = OBDA_AT_CMS_ERROR;
        num = line + 11;
    } else {
        return false;
    }
    int32_t code = -1;
    if (num != NULL) {
        while (*num == ' ') {
            num++;
        }
        int32_t v = 0;
        size_t digits = 0u;
        while (*num >= '0' && *num <= '9' && digits < 6u) {
            v = v * 10 + (int32_t)(*num - '0');
            num++;
            digits++;
        }
        if (digits > 0u && *num == '\0') {
            code = v; /* verbose text (+CMEE=2) keeps -1 */
        }
    }
    at->status = status;
    at->err_code = code;
    return true;
}

static bool is_final_text(const char *line)
{
    return strcmp(line, "OK") == 0 || strcmp(line, "ERROR") == 0 ||
           strncmp(line, "+CME ERROR:", 11u) == 0 || strncmp(line, "+CMS ERROR:", 11u) == 0;
}

static bool is_urc(const obda_at_t *at, const char *line)
{
    if (at->urc_prefixes == NULL) {
        return false;
    }
    for (const char *const *p = at->urc_prefixes; *p != NULL; p++) {
        if (starts_with(line, *p)) {
            return true;
        }
    }
    return false;
}

static void deliver_urc(obda_at_t *at, const char *line)
{
    trace(at, false, line);
    if (at->cb.on_urc == NULL) {
        return;
    }
    size_t raw = at->cb.on_urc(at->cb.ctx, line);
    if (raw > 0u) {
        at->raw_left = raw;
        at->raw_len = 0u;
        at->raw_truncated = false;
    }
}

static void deliver_line(obda_at_t *at, const char *line, bool data)
{
    if (data) {
        trace_data(at, strlen(line));
    } else {
        trace(at, false, line);
    }
    if (at->cb.on_line != NULL) {
        at->cb.on_line(at->cb.ctx, line, data);
    }
}

static void handle_line(obda_at_t *at)
{
    bool overflow = at->line_overflow;
    while (at->line_len > 0u && at->line[at->line_len - 1u] == '\r') {
        at->line_len--;
    }
    at->line[at->line_len] = '\0';
    at->line_len = 0u;
    at->line_overflow = false;
    const char *line = at->line;

    if (at->status == OBDA_AT_BUSY && at->expect_data) {
        /* The SMS text line: data whatever it says (a truncated prefix if it was overlong). */
        at->expect_data = false;
        at->in_body = true;
        deliver_line(at, line, true);
        return;
    }
    if (overflow) {
        at->dropped_lines++;
        return;
    }
    if (line[0] == '\0') {
        return;
    }
    if (at->status != OBDA_AT_BUSY) {
        if (at->drain_late_body) {
            at->dropped_lines++;
            if (is_final_text(line)) {
                at->drain_late_body = false;
            }
            return;
        }
        if (!is_final_text(line)) {
            deliver_urc(at, line);
        }
        return;
    }
    if (final_code(at, line)) {
        trace(at, false, line);
        clear_command(at);
        return;
    }
    if (at->in_body) {
        if (starts_with(line, at->body_prefix)) {
            at->in_body = false;
            at->expect_data = true;
            deliver_line(at, line, false);
        } else {
            deliver_line(at, line, true);
        }
        return;
    }
    if (at->cmd_len > 1u && strlen(line) == at->cmd_len - 1u &&
        memcmp(line, at->cmd, at->cmd_len - 1u) == 0) {
        return; /* command echo (before ATE0) */
    }
    if (starts_with(line, at->resp_prefix) || !is_urc(at, line)) {
        if (starts_with(line, at->body_prefix)) {
            at->expect_data = true;
        }
        deliver_line(at, line, false);
        return;
    }
    deliver_urc(at, line);
}

void obda_at_feed(obda_at_t *at, const uint8_t *data, size_t len, uint32_t now_ms)
{
    (void)now_ms;
    if (at == NULL || data == NULL) {
        return;
    }
    for (size_t i = 0u; i < len; i++) {
        uint8_t b = data[i];
        if (at->raw_left > 0u) {
            if (at->raw_len < OBDA_AT_RAW_MAX) {
                at->raw[at->raw_len++] = b;
            } else {
                at->raw_truncated = true;
            }
            if (--at->raw_left == 0u) {
                trace_data(at, at->raw_len);
                if (at->cb.on_raw != NULL) {
                    at->cb.on_raw(at->cb.ctx, at->raw, at->raw_len, at->raw_truncated);
                }
            }
            continue;
        }
        if (at->skip_prompt_space) {
            at->skip_prompt_space = false;
            if (b == ' ') {
                continue;
            }
        }
        if (at->status == OBDA_AT_BUSY && at->wait_prompt && b == '>' && at->line_len == 0u) {
            at->wait_prompt = false;
            at->tx_payload_pending = true;
            at->skip_prompt_space = true;
            continue;
        }
        if (b == '\n') {
            handle_line(at);
            continue;
        }
        if (at->line_len + 1u < OBDA_AT_LINE_MAX) {
            at->line[at->line_len++] = (char)b;
        } else {
            at->line_overflow = true;
        }
    }
}

obda_at_status_t obda_at_poll(obda_at_t *at, uint32_t now_ms, int32_t *err_code)
{
    if (err_code != NULL) {
        *err_code = -1;
    }
    if (at == NULL) {
        return OBDA_AT_IDLE;
    }
    if (at->status == OBDA_AT_BUSY) {
        if ((uint32_t)(now_ms - at->started_ms) < at->timeout_ms) {
            return OBDA_AT_BUSY;
        }
        if (at->body_prefix != NULL) {
            at->drain_late_body = true;
        }
        if (at->cb.on_trace != NULL) {
            at->cb.on_trace(at->cb.ctx, false, "<timeout>");
        }
        clear_command(at);
        at->status = OBDA_AT_TIMEOUT;
        at->err_code = -1;
    }
    obda_at_status_t status = at->status;
    if (status != OBDA_AT_IDLE) {
        if (err_code != NULL) {
            *err_code = at->err_code;
        }
        at->status = OBDA_AT_IDLE;
        at->err_code = -1;
    }
    return status;
}
