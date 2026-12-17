/*
 * Sans-I/O AT command engine (V.250 / 3GPP TS 27.007 framing). It never touches a UART or a
 * clock: the caller writes the bytes it hands out, feeds back what the modem sent, and passes
 * a millisecond tick (any free-running counter; wrap-around is handled).
 *
 *   obda_at_begin()  queue one command ("AT+CPIN?" without "\r"), optional payload for a '>' prompt
 *   obda_at_tx()     bytes to write now (the command, or the payload once the prompt arrived)
 *   obda_at_feed()   received bytes -> lines -> intermediate lines / final code / URCs / raw data
 *   obda_at_poll()   the final status once (OK, ERROR, +CME/+CMS ERROR, TIMEOUT), then idle again
 *
 * Line classification while a command runs:
 *   1. final codes: OK, ERROR, +CME ERROR: <n>, +CMS ERROR: <n>
 *   2. a line starting with the command's own prefix ("AT+CREG?" -> "+CREG:") is intermediate,
 *      so a solicited "+CREG: 2,1" is never taken for a URC
 *   3. a line that matches the URC prefix table is a URC, else it is intermediate
 * With nothing running every line goes to on_urc (unknown ones too; the caller ignores them).
 *
 * SMS text (SECURITY-REVIEW): a request may name a body prefix ("+CMGR:", "+CMGL:"). The line
 * right after such a header is delivered as `data` even when it looks like "OK", "RING" or a URC,
 * so an SMS whose text imitates a modem message cannot end a command early or fake a URC. Later
 * lines up to the final code are data too (multi-line text).
 *
 * Raw data (MQTT topic/payload): on_urc returns how many raw bytes follow the URC line; they are
 * read by count, not by line, and handed to on_raw (truncated when larger than OBDA_AT_RAW_MAX).
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OBDA_AT_LINE_MAX 384u /* longest line kept (an SMS in UCS2 hex is 280 chars) */
#define OBDA_AT_CMD_MAX 200u  /* longest command, without "\r" */
#define OBDA_AT_RAW_MAX 1024u /* longest raw block (MQTT payload chunk) */

typedef enum {
    OBDA_AT_IDLE = 0,   /* nothing running, no result waiting */
    OBDA_AT_BUSY,       /* running */
    OBDA_AT_OK,         /* "OK" */
    OBDA_AT_ERROR,      /* "ERROR" */
    OBDA_AT_CME_ERROR,  /* "+CME ERROR: <n>" (code in *err_code) */
    OBDA_AT_CMS_ERROR,  /* "+CMS ERROR: <n>" (code in *err_code) */
    OBDA_AT_TIMEOUT,    /* no final code in time */
} obda_at_status_t;

typedef struct {
    /* Intermediate line of the running command (no final code). `data` = raw SMS text line. */
    void (*on_line)(void *ctx, const char *line, bool data);
    /* Unsolicited line. Returns how many raw bytes follow it (0 for none). */
    size_t (*on_urc)(void *ctx, const char *line);
    /* Raw block requested by on_urc. `truncated`: longer than OBDA_AT_RAW_MAX, tail dropped. */
    void (*on_raw)(void *ctx, const uint8_t *data, size_t len, bool truncated);
    /* Optional trace of every line, already redacted; data lines show only their length. */
    void (*on_trace)(void *ctx, bool tx, const char *redacted);
    void *ctx;
} obda_at_callbacks_t;

typedef struct {
    const char *cmd;         /* e.g. "AT+CPIN?" (no "\r"); printable ASCII, < OBDA_AT_CMD_MAX */
    uint32_t timeout_ms;     /* > 0 */
    const uint8_t *payload;  /* sent after '>' (MQTT topic/payload); must stay valid until done */
    size_t payload_len;
    const char *body_prefix; /* e.g. "+CMGR:": the following line(s) are data, see above */
} obda_at_request_t;

typedef struct {
    obda_at_callbacks_t cb;
    const char *const *urc_prefixes; /* NULL-terminated */

    /* receive side */
    char line[OBDA_AT_LINE_MAX];
    size_t line_len;
    bool line_overflow;
    bool skip_prompt_space;
    size_t raw_left;
    size_t raw_len;
    bool raw_truncated;
    uint8_t raw[OBDA_AT_RAW_MAX];

    /* running command */
    obda_at_status_t status;
    int32_t err_code;
    char cmd[OBDA_AT_CMD_MAX + 2u]; /* command + "\r" + NUL */
    size_t cmd_len;
    char resp_prefix[24];           /* "+CPIN:" derived from the command */
    const char *body_prefix;
    bool expect_data;               /* next line is SMS text */
    bool in_body;                   /* more data lines until the final code */
    const uint8_t *payload;
    size_t payload_len;
    bool wait_prompt;
    bool tx_cmd_pending;
    bool tx_payload_pending;
    uint32_t started_ms;
    uint32_t timeout_ms;

    /* After a command with a body prefix timed out, its late lines (maybe SMS text) are dropped
     * up to the next final code instead of being read as URCs. */
    bool drain_late_body;

    /* counters for diagnostics */
    uint32_t dropped_lines; /* overlong or drained lines */
} obda_at_t;

/* `urc_prefixes` is a NULL-terminated list such as obda_modem_cmdset_t.urcs; it must outlive `at`. */
void obda_at_init(obda_at_t *at, const obda_at_callbacks_t *cb, const char *const *urc_prefixes);

/*
 * Starts a command. OBDA_ERR_RATE_LIMITED while another one runs or its result was not polled,
 * OBDA_ERR_INVALID_ARG for a bad request (non-printable characters, too long, zero timeout).
 */
obda_err_t obda_at_begin(obda_at_t *at, const obda_at_request_t *req, uint32_t now_ms);

/* Bytes to write now, or NULL. Each block is handed out once. */
const uint8_t *obda_at_tx(obda_at_t *at, size_t *len);

void obda_at_feed(obda_at_t *at, const uint8_t *data, size_t len, uint32_t now_ms);

/*
 * IDLE / BUSY, or the final status exactly once (then the engine is idle). err_code (may be NULL)
 * gets the +CME/+CMS number, else -1.
 */
obda_at_status_t obda_at_poll(obda_at_t *at, uint32_t now_ms, int32_t *err_code);

/* Drops the running command and any half-read input (after a modem reset). */
void obda_at_reset(obda_at_t *at);

#ifdef __cplusplus
}
#endif
