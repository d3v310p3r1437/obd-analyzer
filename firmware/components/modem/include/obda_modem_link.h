/*
 * Modem connection state machine (sans-I/O): power-on -> AT sync -> configure -> SIM ready ->
 * LTE preferred, GSM fallback -> PDP context (APN) -> MQTT over mutual TLS -> online, with
 * exponential backoff and a power cycle after repeated failures. SMS intake and MQTT receive run
 * beside it. The caller owns the UART, the PWRKEY/RI pins and the clock (obda_modem_port.h on
 * ESP-IDF, plain arrays in the host tests):
 *
 *     obda_modem_link_feed(link, rx_bytes, n, now);   // whatever the UART received
 *     obda_modem_link_step(link, now, &io);           // at least every ~50 ms
 *     write io.tx (io.tx_len bytes); if io.pwrkey_pulse_ms, hold PWRKEY that long
 *
 * LTE <-> GSM (all times in the config):
 *   - registration tries LTE only first; no LTE within lte_register_ms (or LTE "denied") ->
 *     GSM only for gsm_register_ms; neither -> failure + backoff, then LTE again
 *   - online on LTE and the EPS registration is lost for reg_loss_grace_ms -> switch to GSM
 *   - online on GSM: every lte_retry_ms try LTE again (MQTT is torn down for the probe)
 *   The grace time and the retry interval are the hysteresis: short drops do not flap the RAT.
 *
 * SMS (SECURITY-REVIEW): every stored SMS is read, handed to on_sms as raw text and then
 * deleted, whether or not the text is a valid command. This layer never parses, verifies or
 * runs anything; the cmd component (P3-05) does. The sender number is spoofable and is passed
 * only for completeness; it must never be logged or trusted.
 *
 * SMS send (command replies): obda_modem_link_send_sms() queues one single-part GSM-7 text
 * (copied, OBDA_MODEM_SMS_SEND_QUEUE deep). It goes out as "AT+CMGS" with the '>' prompt, the
 * text and Ctrl-Z between the other AT commands (one at a time, so never inside an MQTT publish
 * or an SMS read), once the SIM is ready and the network registered. on_sms_sent reports each
 * queued message exactly once: true after "+CMGS: <mr>" / OK, false on +CMS ERROR, timeout
 * (the prompt is then cancelled with ESC), sms_send_ttl_ms spent waiting, the link going OFF,
 * or a modem reset while it runs.
 * There is no retry: a timed-out send may still have reached the network. The destination is
 * masked in traces (obda_modem_redact) and the text never reaches one.
 *
 * TLS (SECURITY-REVIEW): the table configures mutual TLS (server verified against the CA file,
 * client certificate + key). File names come from provisioning (P3-06/P4-01); there is no switch
 * to skip verification.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_err.h"
#include "obda_modem.h"
#include "obda_modem_at.h"
#include "obda_modem_cmds.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OBDA_MODEM_TOPIC_MAX 128u     /* MQTT topic length */
#define OBDA_MODEM_PAYLOAD_MAX 1024u  /* MQTT payload length, both directions */
#define OBDA_MODEM_SUB_MAX 4u         /* subscribed topics */
#define OBDA_MODEM_SMS_TEXT_MAX 320u  /* longer text is cut and flagged `truncated` */
#define OBDA_MODEM_SMS_READ_QUEUE 8u
#define OBDA_MODEM_SMS_DELETE_QUEUE 16u
#define OBDA_MODEM_SMS_SEND_QUEUE 2u

typedef enum {
    OBDA_MODEM_OFF = 0,
    OBDA_MODEM_POWERING_ON,
    OBDA_MODEM_SYNC,
    OBDA_MODEM_CONFIGURE,
    OBDA_MODEM_SIM,
    OBDA_MODEM_SET_RAT,
    OBDA_MODEM_REGISTERING,
    OBDA_MODEM_PDP,
    OBDA_MODEM_MQTT,
    OBDA_MODEM_ONLINE,
    OBDA_MODEM_TEARDOWN,
    OBDA_MODEM_BACKOFF,
    OBDA_MODEM_POWER_CYCLE,
    OBDA_MODEM_SIM_LOCKED, /* SIM wants a PIN/PUK: stays here (no PIN in firmware, owner decision) */
    OBDA_MODEM_STOPPING,
} obda_modem_state_t;

/* Short stable name for logs ("ONLINE", ...). Never NULL. */
const char *obda_modem_state_name(obda_modem_state_t state);

typedef struct {
    /* Strings are not copied: they must outlive the link. */
    const char *apn;         /* required; no operator default (owner decision) */
    const char *mqtt_host;   /* required, [A-Za-z0-9.-] */
    uint16_t mqtt_port;      /* default 8883 */
    uint16_t keepalive_s;    /* default 60 */
    const char *client_id;   /* device_id, [A-Za-z0-9_-]{1,64} */
    const char *ca_cert;     /* file names in the modem's file system, [A-Za-z0-9._-]{1,63} */
    const char *client_cert;
    const char *client_key;
    const char *topics[OBDA_MODEM_SUB_MAX]; /* exact topics to subscribe (no wildcards) */
    size_t topic_count;
    bool allow_roaming;      /* default true (IoT SIMs often register as roaming) */

    uint32_t sync_interval_ms;   /* default 1 000 */
    uint8_t sync_tries;          /* default 10 */
    uint32_t lte_register_ms;    /* default 90 000 */
    uint32_t gsm_register_ms;    /* default 120 000 */
    uint32_t reg_poll_ms;        /* default 2 000 */
    uint32_t reg_loss_grace_ms;  /* default 30 000 */
    uint32_t lte_retry_ms;       /* default 900 000 (15 min) */
    uint32_t online_poll_ms;     /* default 60 000 */
    uint32_t cmd_timeout_ms;     /* default 5 000 */
    uint32_t slow_timeout_ms;    /* default 60 000 (PDP activation, MQTT steps) */
    uint32_t backoff_base_ms;    /* default 5 000 */
    uint32_t backoff_max_ms;     /* default 300 000 */
    uint8_t max_failures;        /* default 6 -> power cycle */
    uint32_t sms_send_ttl_ms;    /* default 300 000: a queued SMS not started by then is dropped */
} obda_modem_link_config_t;

/* Fills timings and defaults; apn, host, client_id, cert names and topics stay NULL/0. */
void obda_modem_link_config_defaults(obda_modem_link_config_t *cfg);

typedef struct {
    uint16_t index;
    const char *text;     /* raw text, leading/trailing whitespace trimmed, NUL-terminated */
    size_t text_len;
    bool truncated;       /* longer than OBDA_MODEM_SMS_TEXT_MAX */
    const char *sender;   /* untrusted, never log */
    int16_t dcs;          /* -1 unknown */
} obda_modem_sms_t;

typedef struct {
    void (*on_sms)(void *ctx, const obda_modem_sms_t *sms);
    void (*on_mqtt_message)(void *ctx, const char *topic, const uint8_t *payload, size_t len);
    void (*on_publish_done)(void *ctx, bool ok);
    void (*on_state)(void *ctx, obda_modem_state_t state);
    void (*on_trace)(void *ctx, bool tx, const char *redacted); /* optional AT trace */
    uint32_t (*random)(void *ctx);                              /* backoff jitter; optional */
    void *ctx;
    /* Result of one obda_modem_link_send_sms(): cms_error is the +CMS ERROR code, else -1. */
    void (*on_sms_sent)(void *ctx, bool ok, int32_t cms_error);
} obda_modem_link_callbacks_t;

typedef struct {
    const uint8_t *tx;        /* write these bytes to the UART; valid until the next call */
    size_t tx_len;
    uint32_t pwrkey_pulse_ms; /* > 0: hold PWRKEY active this long, then release */
} obda_modem_io_t;

typedef enum {
    OBDA_LINK_WAIT_NONE = 0,
    OBDA_LINK_WAIT_START,
    OBDA_LINK_WAIT_CONNECT,
    OBDA_LINK_WAIT_SUB,
    OBDA_LINK_WAIT_PUB,
} obda_modem_wait_t;

typedef struct {
    obda_modem_link_config_t cfg;
    const obda_modem_cmdset_t *cmds;
    obda_modem_link_callbacks_t cb;
    obda_at_t at;

    obda_modem_state_t state;
    obda_modem_state_t resume;   /* after BACKOFF */
    obda_modem_state_t after_teardown;
    uint32_t step;               /* script position inside a state */
    uint32_t timer_ms;
    bool timer_set;
    uint32_t pending_pwrkey_ms;

    uint8_t op;                  /* what the running AT command is (internal) */
    uint16_t op_index;
    obda_modem_wait_t wait;      /* async MQTT result the state waits for */
    bool wait_armed;
    int8_t wait_result;          /* 0 pending, 1 ok, -1 failed */
    uint32_t wait_deadline;

    uint8_t op_state;            /* state that started the running command (stale results ignored) */
    uint32_t now;                /* last tick seen by feed/step */
    uint32_t failures;
    uint32_t power_cycles;
    uint32_t backoff_delay;
    uint32_t sync_tries;
    bool sim_ready;
    obda_modem_sim_t sim;
    bool mqtt_started;

    obda_modem_rat_t target_rat;
    uint32_t reg_deadline;
    obda_modem_reg_t reg_eps;
    obda_modem_reg_t reg_gprs;
    bool reg_lost;
    uint32_t reg_lost_since;
    uint32_t gsm_since;
    bool poll_csq_next;
    int16_t rssi_dbm;            /* 0 = unknown */

    /* SMS */
    uint16_t read_q[OBDA_MODEM_SMS_READ_QUEUE];
    size_t read_n;
    uint16_t del_q[OBDA_MODEM_SMS_DELETE_QUEUE];
    size_t del_n;
    bool sweep_pending;
    uint32_t sweep_not_before;
    bool list_overflow;
    bool hangup_pending;
    bool last_was_service;
    bool msg_active;
    bool msg_valid;
    obda_modem_sms_header_t msg_hdr;
    uint16_t msg_index;
    char msg_text[OBDA_MODEM_SMS_TEXT_MAX + 1u];
    size_t msg_len;
    bool msg_truncated;

    /* MQTT receive (A7670: RXSTART, RXTOPIC + raw, RXPAYLOAD + raw, RXEND) */
    uint8_t rx_phase;            /* 0 none, 1 topic, 2 payload */
    bool rx_bad;
    size_t rx_topic_expect, rx_payload_expect;
    char rx_topic[OBDA_MODEM_TOPIC_MAX + 1u];
    size_t rx_topic_len;
    uint8_t rx_payload[OBDA_MODEM_PAYLOAD_MAX];
    size_t rx_payload_len;

    /* one outgoing publish */
    bool pub_pending;
    uint8_t pub_phase;
    uint8_t pub_qos;
    char pub_topic[OBDA_MODEM_TOPIC_MAX + 1u];
    size_t pub_topic_len;
    uint8_t pub_payload[OBDA_MODEM_PAYLOAD_MAX];
    size_t pub_payload_len;

    /* SMS send queue (ring); the head stays in place while its AT+CMGS runs */
    struct {
        char number[OBDA_MODEM_PHONE_MAX + 1u];
        uint8_t payload[OBDA_MODEM_SMS_SEND_MAX + 1u]; /* text + Ctrl-Z */
        size_t payload_len;
        uint32_t queued_ms;
    } sms_out[OBDA_MODEM_SMS_SEND_QUEUE];
    size_t sms_out_head;
    size_t sms_out_n;
    bool sms_out_busy;        /* the head's AT+CMGS is running */
    bool esc_pending;         /* cancel a prompt that never ended */
    bool quiet;               /* after ESC: no new command until quiet_until */
    uint32_t quiet_until;

    char port_str[11];
    char keepalive_str[11];
    char cmdbuf[OBDA_AT_CMD_MAX + 1u];
} obda_modem_link_t;

/*
 * Checks the config (required strings, charsets, lengths, topic count) and resets the link to
 * OFF. OBDA_ERR_INVALID_ARG on any problem; nothing is started.
 */
obda_err_t obda_modem_link_init(obda_modem_link_t *link, const obda_modem_link_config_t *cfg,
                                const obda_modem_cmdset_t *cmds, const obda_modem_link_callbacks_t *cb);

/* OFF / SIM_LOCKED -> power on. Ignored in any other state. */
void obda_modem_link_start(obda_modem_link_t *link, uint32_t now_ms);

/* Graceful stop: MQTT teardown (if started), power-off command, then OFF. */
void obda_modem_link_stop(obda_modem_link_t *link, uint32_t now_ms);

void obda_modem_link_feed(obda_modem_link_t *link, const uint8_t *data, size_t len, uint32_t now_ms);

void obda_modem_link_step(obda_modem_link_t *link, uint32_t now_ms, obda_modem_io_t *io);

/*
 * Queues one MQTT publish (copied). OBDA_ERR_INVALID_ARG for a bad topic (wildcards, control
 * characters, too long), payload > OBDA_MODEM_PAYLOAD_MAX or qos > 1; OBDA_ERR_RATE_LIMITED when
 * not ONLINE or the previous publish has not finished (on_publish_done). Retained messages and
 * QoS 2 are not offered.
 */
obda_err_t obda_modem_link_publish(obda_modem_link_t *link, const char *topic, const uint8_t *payload,
                                   size_t len, uint8_t qos);

/*
 * Queues one SMS to `number` (obda_modem_phone_ok) with text (obda_modem_sms_text_ok, len bytes).
 * OBDA_ERR_INVALID_ARG for a bad number or text; OBDA_ERR_RATE_LIMITED when the queue is full or
 * the link is OFF, STOPPING or SIM_LOCKED. On OBDA_OK, on_sms_sent follows exactly once.
 */
obda_err_t obda_modem_link_send_sms(obda_modem_link_t *link, const char *number, const char *text, size_t len,
                                    uint32_t now_ms);

/* Acts on obda_modem_ri_decide(): SMS/UNKNOWN list stored SMS (UNKNOWN also polls registration),
 * CALL hangs up, DATA needs nothing. */
void obda_modem_link_ri_wake(obda_modem_link_t *link, obda_modem_ri_action_t action, uint32_t now_ms);

obda_modem_state_t obda_modem_link_state(const obda_modem_link_t *link);

/* The RAT the link is registered on (OBDA_RAT_NONE before registration). */
obda_modem_rat_t obda_modem_link_rat(const obda_modem_link_t *link);

#ifdef __cplusplus
}
#endif
