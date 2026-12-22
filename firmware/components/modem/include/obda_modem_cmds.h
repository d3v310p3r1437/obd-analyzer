/*
 * Per-model AT command table. The connection state machine (obda_modem_link.h) only uses the
 * strings and URC prefixes here, so another modem (Quectel EG915U: AT+QMTOPEN / AT+QMTCONN /
 * +QMTRECV, AT+QCFG="nwscanmode", ...) is a second table plus, for MQTT receive, its own
 * single-line +QMTRECV path.
 *
 * `unverified`: the SIMCom A7670 strings follow the A76XX AT command manual but have NOT run on
 * a bench (P3-01). Every value needs a bench check before the field test (docs/OWNER-ACTIONS.md).
 *
 * Templates use named placeholders that obda_modem_fmt() fills in:
 *   {apn} {host} {port} {client_id} {ca} {cert} {key} {len} {qos} {index} {keepalive} {number}
 * Values are checked by the link (charset, length) before they get here, so a config string can
 * never close a quote or add a second command.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    const char *apn;
    const char *host;
    const char *port;
    const char *client_id;
    const char *ca;
    const char *cert;
    const char *key;
    const char *len;
    const char *qos;
    const char *index;
    const char *keepalive;
    const char *number; /* SMS destination, checked by obda_modem_phone_ok() */
} obda_modem_vars_t;

/*
 * Expands `tmpl` into `out` (NUL-terminated). OBDA_ERR_INVALID_ARG on an unknown placeholder, an
 * unset (NULL) value, an unclosed '{' or when the result does not fit.
 */
obda_err_t obda_modem_fmt(char *out, size_t out_size, const char *tmpl, const obda_modem_vars_t *vars);

/* Writes the decimal form of v (NUL-terminated); buf must hold 11 bytes. Returns buf. */
char *obda_modem_u32_str(uint32_t v, char buf[11]);

typedef struct {
    const char *name;

    /* power (PWRKEY active time; the port drives the pin, the polarity is a Kconfig choice) */
    uint16_t pwrkey_on_ms;
    uint16_t pwrkey_off_ms;
    uint32_t boot_ms;     /* wait after the power-on pulse before "AT" */
    uint32_t off_wait_ms; /* wait after a power-off before powering on again */

    const char *const *init; /* NULL-terminated, run once after AT sync */
    const char *sim_query;
    const char *rat_lte;     /* LTE only */
    const char *rat_gsm;     /* GSM only */
    const char *reg_query_lte;
    const char *reg_query_gsm;
    const char *csq;
    const char *pdp_define;   /* {apn} */
    const char *pdp_activate;

    /* TLS profile for MQTT: mutual TLS only; there is deliberately no "no verification" entry. */
    const char *const *tls_setup; /* NULL-terminated, {ca} {cert} {key} */

    const char *mqtt_start;       /* async: urc_mqtt_start */
    const char *mqtt_acquire;     /* {client_id} */
    const char *mqtt_tls_bind;
    const char *mqtt_connect;     /* {host} {port} {keepalive}; async: urc_mqtt_connect */
    const char *mqtt_sub_topic;   /* {len}, '>' then topic */
    const char *mqtt_subscribe;   /* async: urc_mqtt_sub */
    const char *mqtt_pub_topic;   /* {len}, '>' then topic */
    const char *mqtt_pub_payload; /* {len}, '>' then payload */
    const char *mqtt_publish;     /* {qos}; async: urc_mqtt_pub */
    const char *const *mqtt_teardown; /* NULL-terminated; errors ignored */

    const char *sms_read;   /* {index} */
    const char *sms_delete; /* {index} */
    const char *sms_list;   /* all stored messages */
    /* {number}; '>' prompt, then the text and Ctrl-Z (0x1A); "+CMGS: <mr>" and OK, or
     * +CMS ERROR. A prompt that never ends is cancelled with ESC (0x1B). */
    const char *sms_send;
    const char *hangup;
    const char *power_off;

    /* URC prefixes */
    const char *urc_mqtt_start;
    const char *urc_mqtt_connect;
    const char *urc_mqtt_sub;
    const char *urc_mqtt_pub;
    const char *urc_mqtt_lost;
    const char *urc_mqtt_nonet;
    const char *urc_rx_start;
    const char *urc_rx_topic;
    const char *urc_rx_payload;
    const char *urc_rx_end;
    const char *const *urcs; /* NULL-terminated: everything the AT engine treats as unsolicited */

    /* true when an async result line (one of the urc_mqtt_* above) reports success */
    bool (*async_ok)(const char *line);
} obda_modem_cmdset_t;

/* SIMCom A7670 series. The device uses the A7670SA (LTE B3 and B28 for Mongolian networks; the A7670E has no
 * B28). The E/SA/G variants share the A76XX AT command manual, so this table is the same for them. `unverified`. */
extern const obda_modem_cmdset_t obda_modem_cmdset_a7670;

#ifdef __cplusplus
}
#endif
