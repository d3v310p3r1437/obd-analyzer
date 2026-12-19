#include "obda_modem_cmds.h"

#include <string.h>

char *obda_modem_u32_str(uint32_t v, char buf[11])
{
    char tmp[11];
    size_t n = 0u;
    do {
        tmp[n++] = (char)('0' + (char)(v % 10u));
        v /= 10u;
    } while (v > 0u);
    for (size_t i = 0u; i < n; i++) {
        buf[i] = tmp[n - 1u - i];
    }
    buf[n] = '\0';
    return buf;
}

static const char *lookup(const obda_modem_vars_t *v, const char *name, size_t len)
{
    static const struct {
        const char *name;
        size_t offset;
    } table[] = {
        {"apn", offsetof(obda_modem_vars_t, apn)},
        {"host", offsetof(obda_modem_vars_t, host)},
        {"port", offsetof(obda_modem_vars_t, port)},
        {"client_id", offsetof(obda_modem_vars_t, client_id)},
        {"ca", offsetof(obda_modem_vars_t, ca)},
        {"cert", offsetof(obda_modem_vars_t, cert)},
        {"key", offsetof(obda_modem_vars_t, key)},
        {"len", offsetof(obda_modem_vars_t, len)},
        {"qos", offsetof(obda_modem_vars_t, qos)},
        {"index", offsetof(obda_modem_vars_t, index)},
        {"keepalive", offsetof(obda_modem_vars_t, keepalive)},
        {"number", offsetof(obda_modem_vars_t, number)},
    };
    if (v == NULL) {
        return NULL;
    }
    for (size_t i = 0u; i < sizeof table / sizeof table[0]; i++) {
        if (strlen(table[i].name) == len && memcmp(table[i].name, name, len) == 0) {
            const char *value;
            memcpy(&value, (const char *)v + table[i].offset, sizeof value);
            return value;
        }
    }
    return NULL;
}

obda_err_t obda_modem_fmt(char *out, size_t out_size, const char *tmpl, const obda_modem_vars_t *vars)
{
    size_t o = 0u;
    if (out == NULL || out_size == 0u || tmpl == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    out[0] = '\0';
    for (const char *p = tmpl; *p != '\0';) {
        if (*p != '{') {
            if (o + 1u >= out_size) {
                return OBDA_ERR_INVALID_ARG;
            }
            out[o++] = *p++;
            continue;
        }
        const char *close = strchr(p, '}');
        if (close == NULL) {
            return OBDA_ERR_INVALID_ARG;
        }
        const char *value = lookup(vars, p + 1, (size_t)(close - p - 1));
        if (value == NULL) {
            return OBDA_ERR_INVALID_ARG;
        }
        size_t n = strlen(value);
        if (o + n + 1u > out_size) {
            return OBDA_ERR_INVALID_ARG;
        }
        memcpy(out + o, value, n);
        o += n;
        p = close + 1;
    }
    out[o] = '\0';
    return OBDA_OK;
}

/* "+CMQTTCONNECT: 0,0" / "+CMQTTSTART: 0": success when the last field is exactly 0. */
static bool a7670_async_ok(const char *line)
{
    const char *colon = strchr(line, ':');
    if (colon == NULL) {
        return false;
    }
    const char *last = strrchr(colon, ',');
    const char *p = (last != NULL) ? last + 1 : colon + 1;
    while (*p == ' ') {
        p++;
    }
    return p[0] == '0' && (p[1] == '\0' || p[1] == '\r');
}

/* `unverified` (A76XX AT manual; no bench test yet). */
static const char *const a7670_init[] = {
    "ATE0",                       /* no echo */
    "AT+CMEE=1",                  /* numeric +CME ERROR codes */
    "AT+CMGF=1",                  /* SMS text mode */
    "AT+CSDH=1",                  /* +CMGR/+CMGL headers with dcs and length */
    "AT+CSCS=\"IRA\"",            /* plain ASCII character set */
    "AT+CSMP=17,167,0,0",         /* outgoing text-mode SMS: validity 24 h, dcs 0 = GSM-7 */
    "AT+CPMS=\"SM\",\"SM\",\"SM\"", /* SMS storage on the SIM */
    "AT+CNMI=2,1,0,0,0",          /* store new SMS, report +CMTI (RI pulses) */
    "AT+CREG=2",
    "AT+CGREG=2",
    "AT+CEREG=2",
    "AT+CTZU=1",                  /* network time (NITZ) for the TLS validity check */
    NULL,
};

static const char *const a7670_tls[] = {
    "AT+CSSLCFG=\"sslversion\",0,3",      /* TLS 1.2 */
    "AT+CSSLCFG=\"authmode\",0,2",        /* verify the server AND present the client cert */
    "AT+CSSLCFG=\"cacert\",0,\"{ca}\"",
    "AT+CSSLCFG=\"clientcert\",0,\"{cert}\"",
    "AT+CSSLCFG=\"clientkey\",0,\"{key}\"",
    "AT+CSSLCFG=\"enableSNI\",0,1",
    NULL,
};

static const char *const a7670_teardown[] = {
    "AT+CMQTTDISC=0,60",
    "AT+CMQTTREL=0",
    "AT+CMQTTSTOP",
    NULL,
};

static const char *const a7670_urcs[] = {
    "+CREG:", "+CGREG:", "+CEREG:", "+CMTI:", "RING", "+CLIP:", "NO CARRIER", "+CPIN:",
    "+CMQTTCONNLOST:", "+CMQTTNONET", "+CMQTTRXSTART:", "+CMQTTRXTOPIC:", "+CMQTTRXPAYLOAD:",
    "+CMQTTRXEND:", "+CMQTTSTART:", "+CMQTTSTOP:", "+CMQTTCONNECT:", "+CMQTTDISC:", "+CMQTTSUB:",
    "+CMQTTPUB:", "*ATREADY", "RDY", "SMS DONE", "PB DONE", "+CTZV:", "*PSUTTZ", "+CGEV:",
    NULL,
};

const obda_modem_cmdset_t obda_modem_cmdset_a7670 = {
    .name = "SIMCom A7670 (unverified)",
    .pwrkey_on_ms = 100u,   /* manual: >= 50 ms low */
    .pwrkey_off_ms = 2600u, /* manual: >= 2.5 s low */
    .boot_ms = 8000u,       /* "*ATREADY" after ~6-8 s */
    .off_wait_ms = 5000u,
    .init = a7670_init,
    .sim_query = "AT+CPIN?",
    .rat_lte = "AT+CNMP=38",
    .rat_gsm = "AT+CNMP=13",
    .reg_query_lte = "AT+CEREG?",
    .reg_query_gsm = "AT+CGREG?",
    .csq = "AT+CSQ",
    .pdp_define = "AT+CGDCONT=1,\"IP\",\"{apn}\"",
    .pdp_activate = "AT+CGACT=1,1",
    .tls_setup = a7670_tls,
    .mqtt_start = "AT+CMQTTSTART",
    .mqtt_acquire = "AT+CMQTTACCQ=0,\"{client_id}\",1",
    .mqtt_tls_bind = "AT+CMQTTSSLCFG=0,0",
    .mqtt_connect = "AT+CMQTTCONNECT=0,\"tcp://{host}:{port}\",{keepalive},1",
    .mqtt_sub_topic = "AT+CMQTTSUBTOPIC=0,{len},1",
    .mqtt_subscribe = "AT+CMQTTSUB=0",
    .mqtt_pub_topic = "AT+CMQTTTOPIC=0,{len}",
    .mqtt_pub_payload = "AT+CMQTTPAYLOAD=0,{len}",
    .mqtt_publish = "AT+CMQTTPUB=0,{qos},60",
    .mqtt_teardown = a7670_teardown,
    .sms_read = "AT+CMGR={index}",
    .sms_delete = "AT+CMGD={index}",
    .sms_list = "AT+CMGL=\"ALL\"",
    .sms_send = "AT+CMGS=\"{number}\"", /* `unverified`: text mode, CSCS "IRA" (init above) */
    .hangup = "AT+CHUP",
    .power_off = "AT+CPOF",
    .urc_mqtt_start = "+CMQTTSTART:",
    .urc_mqtt_connect = "+CMQTTCONNECT:",
    .urc_mqtt_sub = "+CMQTTSUB:",
    .urc_mqtt_pub = "+CMQTTPUB:",
    .urc_mqtt_lost = "+CMQTTCONNLOST:",
    .urc_mqtt_nonet = "+CMQTTNONET",
    .urc_rx_start = "+CMQTTRXSTART:",
    .urc_rx_topic = "+CMQTTRXTOPIC:",
    .urc_rx_payload = "+CMQTTRXPAYLOAD:",
    .urc_rx_end = "+CMQTTRXEND:",
    .urcs = a7670_urcs,
    .async_ok = a7670_async_ok,
};
