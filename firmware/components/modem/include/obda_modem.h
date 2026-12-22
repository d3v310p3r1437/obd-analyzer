/*
 * Cellular modem (LTE Cat-1 + GSM fallback; SIMCom A7670SA by default, Quectel EG915U possible): hardware-free
 * helpers. Everything here is pure C with no I/O, so the host tests can run it.
 *
 *   obda_modem.h       response parsers, log redaction, RI wake decision, retry backoff (this file)
 *   obda_modem_at.h    sans-I/O AT command engine (lines, final codes, URCs, '>' prompts, raw data)
 *   obda_modem_cmds.h  per-model AT command table (SIMCom A7670 default; `unverified` on a bench)
 *   obda_modem_link.h  connection state machine: power-on -> SIM -> LTE/GSM -> PDP -> MQTT/TLS, SMS
 *   obda_modem_port.h  ESP-IDF glue (UART, PWRKEY, RI); built by idf.py only, not by the host tests
 *
 * Privacy (CLAUDE.md rule 6): ICCID, IMSI, IMEI, phone numbers, cell IDs and SMS text never go to
 * a log. Pass every AT line through obda_modem_redact() before logging it.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    OBDA_RAT_NONE = 0,
    OBDA_RAT_GSM,   /* GSM / GPRS / EDGE (AcT 0, 1, 3, 8) */
    OBDA_RAT_LTE,   /* E-UTRAN (AcT 7) */
    OBDA_RAT_OTHER, /* UTRAN, NB-IoT, NR, ...: treated as "not the RAT we asked for" */
} obda_modem_rat_t;

/*
 * Parses a "+CSQ: <rssi>,<ber>" line (3GPP TS 27.007) into dBm: 0 -> -113, n -> -113 + 2n,
 * 31 -> -51. rssi 99 ("not known") gives OBDA_ERR_NOT_FOUND; anything malformed gives
 * OBDA_ERR_PARSE. The output is written only on OBDA_OK.
 */
obda_err_t obda_modem_parse_csq(const char *line, int16_t *rssi_dbm);

/* ---- Network registration: +CREG (CS), +CGREG (GPRS), +CEREG (EPS) ------------------------- */

typedef enum {
    OBDA_REG_DOMAIN_CS = 0, /* +CREG */
    OBDA_REG_DOMAIN_GPRS,   /* +CGREG */
    OBDA_REG_DOMAIN_EPS,    /* +CEREG */
} obda_modem_reg_domain_t;

/* <stat> values of 27.007 (0..10). */
typedef enum {
    OBDA_REG_NOT_REGISTERED = 0,
    OBDA_REG_HOME = 1,
    OBDA_REG_SEARCHING = 2,
    OBDA_REG_DENIED = 3,
    OBDA_REG_UNKNOWN = 4,
    OBDA_REG_ROAMING = 5,
} obda_modem_reg_stat_t;

typedef struct {
    obda_modem_reg_domain_t domain;
    uint8_t stat;         /* 0..10, see obda_modem_reg_stat_t */
    obda_modem_rat_t rat; /* OBDA_RAT_NONE when the line carries no <AcT> */
} obda_modem_reg_t;

/*
 * Parses +CREG / +CGREG / +CEREG. `solicited` is true for the answer to "AT+CxREG?" (first field
 * is <n>) and false for the unsolicited form (first field is <stat>). Location fields (LAC/TAC,
 * cell ID) are checked for shape but never stored: they reveal where the car is.
 * The output is written only on OBDA_OK.
 */
obda_err_t obda_modem_parse_reg(const char *line, bool solicited, obda_modem_reg_t *out);

/* True when stat means "attached": home, or roaming if allowed. */
bool obda_modem_reg_is_registered(uint8_t stat, bool allow_roaming);

/* ---- SIM, operator --------------------------------------------------------------------------- */

typedef enum {
    OBDA_SIM_READY = 0,
    OBDA_SIM_PIN_REQUIRED, /* "SIM PIN" / "SIM PIN2" */
    OBDA_SIM_PUK_REQUIRED, /* "SIM PUK" / "SIM PUK2" */
    OBDA_SIM_OTHER,        /* any other code: not usable */
} obda_modem_sim_t;

/* Parses "+CPIN: <code>". */
obda_err_t obda_modem_parse_cpin(const char *line, obda_modem_sim_t *out);

#define OBDA_MODEM_OPER_MAX 24u

typedef struct {
    uint8_t mode; /* <mode> 0..4 */
    bool has_oper;
    char oper[OBDA_MODEM_OPER_MAX + 1u]; /* operator name/number as reported, NUL-terminated */
    obda_modem_rat_t rat;                /* OBDA_RAT_NONE if absent */
} obda_modem_cops_t;

/* Parses "+COPS: <mode>[,<format>,"<oper>"[,<AcT>]]". A longer operator name is OBDA_ERR_PARSE. */
obda_err_t obda_modem_parse_cops(const char *line, obda_modem_cops_t *out);

/* ---- SMS (text mode, AT+CMGF=1, AT+CSDH=1) ------------------------------------------------- */

#define OBDA_MODEM_SENDER_MAX 32u

typedef enum {
    OBDA_SMS_STAT_REC_UNREAD = 0,
    OBDA_SMS_STAT_REC_READ,
    OBDA_SMS_STAT_STO_UNSENT,
    OBDA_SMS_STAT_STO_SENT,
    OBDA_SMS_STAT_OTHER,
} obda_modem_sms_stat_t;

/* The header line of +CMGR / +CMGL. The text itself is the next line (see obda_modem_at.h). */
typedef struct {
    uint16_t index; /* +CMGL only (0 for +CMGR) */
    obda_modem_sms_stat_t stat;
    char sender[OBDA_MODEM_SENDER_MAX + 1u]; /* untrusted (spoofable); never log it */
    int16_t dcs;                             /* data coding scheme, -1 when not reported */
    int16_t length;                          /* text length, -1 when not reported */
} obda_modem_sms_header_t;

/*
 * "+CMGR: <stat>,<oa>,[<alpha>],<scts>[,<tooa>,<fo>,<pid>,<dcs>,<sca>,<tosca>,<length>]"
 * Quoted fields may contain commas (the timestamp always does). A sender longer than
 * OBDA_MODEM_SENDER_MAX is OBDA_ERR_PARSE.
 */
obda_err_t obda_modem_parse_cmgr(const char *line, obda_modem_sms_header_t *out);

/* "+CMGL: <index>,<stat>,<oa>,[<alpha>],[<scts>][,<tooa>,<length>]" */
obda_err_t obda_modem_parse_cmgl(const char *line, obda_modem_sms_header_t *out);

/* "+CMTI: <mem>,<index>" (new SMS stored). Index 0..999. */
obda_err_t obda_modem_parse_cmti(const char *line, uint16_t *index);

/* ---- SMS send (text mode, AT+CSCS="IRA") -------------------------------------------------- */

#define OBDA_MODEM_SMS_SEND_MAX 160u /* one single-part GSM-7 message */
#define OBDA_MODEM_PHONE_MAX 16u     /* "+" and up to 15 digits (E.164) */

/*
 * True when text (len bytes, no NUL needed) can go out as one GSM-7 message in text mode:
 * 1..OBDA_MODEM_SMS_SEND_MAX characters from the GSM 03.38 default alphabet that IRA (ASCII)
 * maps one to one: printable ASCII 0x20..0x7E without the extension-table characters
 * [ \ ] ^ { | } ~ (two septets each), without ` (not in GSM-7) and without @ (GSM-7 0x00, cut by
 * some IRA conversions). No CR, LF, Ctrl-Z or ESC, so the text cannot end or cancel the prompt.
 * Command replies (docs/specs/command-protocol.md section 3) use [0-9A-Za-z.,:+_-] only.
 */
bool obda_modem_sms_text_ok(const char *text, size_t len);

/*
 * True for a destination number: an optional '+' then 5..15 digits, nothing else. At least five
 * digits so obda_modem_redact() always masks it in a trace (rule 6), and no quote or comma can
 * reach the AT command.
 */
bool obda_modem_phone_ok(const char *number);

/* ---- Log redaction (CLAUDE.md rule 6) ------------------------------------------------------- */

/*
 * Copies `in` to `out` (always NUL-terminated, truncated to out_size - 1) with every run of five
 * or more hex characters that contains a digit replaced by '*' of the same length. That covers
 * ICCID (19-20 digits, may end in F), IMSI/IMEI (15), phone numbers (+976 + 8 digits), cell IDs
 * and hex keys, while AT verbs and short numbers ("+CSQ: 23,99") stay readable. Control
 * characters become '.'. out_size == 0 or NULL pointers do nothing.
 * This is a safety net for traces only: SMS text and MQTT payloads must not be logged at all.
 */
void obda_modem_redact(const char *in, char *out, size_t out_size);

/* ---- RI (ring indicator) wake ---------------------------------------------------------------- */

typedef enum {
    OBDA_RI_WAKE_UNKNOWN = 0, /* resync: list stored SMS, poll registration */
    OBDA_RI_WAKE_SMS,         /* read stored SMS */
    OBDA_RI_WAKE_DATA,        /* MQTT/other URC: the bytes are already in the UART buffer */
    OBDA_RI_WAKE_CALL,        /* voice call: hang up, the device never answers calls */
} obda_modem_ri_action_t;

typedef struct {
    uint32_t pulse_ms;  /* how long RI was held active; 0 if not measured */
    bool cmti_seen;     /* a +CMTI URC arrived after the wake */
    bool data_urc_seen; /* an MQTT (or other data) URC arrived after the wake */
    bool ring_seen;     /* RING / +CLIP arrived after the wake */
} obda_modem_ri_event_t;

/* RI pulse widths. SIMCom A7670 defaults are `unverified` (manual values, no bench test). */
typedef struct {
    uint16_t sms_min_ms, sms_max_ms;
    uint16_t data_min_ms, data_max_ms;
    uint16_t call_min_ms; /* held at least this long -> incoming call */
} obda_modem_ri_timing_t;

void obda_modem_ri_timing_defaults(obda_modem_ri_timing_t *timing);

/*
 * Decides what to do after an RI wake; call it after the UART bytes that came with the wake were
 * fed. URCs that arrived win over the pulse width (SMS first, then data, then a call). Without
 * URCs: an SMS-width pulse -> SMS, a call-length one -> CALL, and anything else -> UNKNOWN,
 * including a data-width pulse (its URC was lost, e.g. while the UART slept). UNKNOWN means
 * "check everything": an SMS must never be lost to a misread pulse.
 */
obda_modem_ri_action_t obda_modem_ri_decide(const obda_modem_ri_event_t *event,
                                            const obda_modem_ri_timing_t *timing);

/* ---- Retry backoff --------------------------------------------------------------------------- */

/*
 * Exponential backoff with "equal jitter": d = min(max_ms, base_ms * 2^attempt), result in
 * [d/2, d] picked by `rnd` (any 32-bit random value; 0 gives d/2). Jitter keeps a fleet from
 * reconnecting in lockstep after a broker outage.
 */
uint32_t obda_modem_backoff_ms(uint32_t attempt, uint32_t base_ms, uint32_t max_ms, uint32_t rnd);

#ifdef __cplusplus
}
#endif
