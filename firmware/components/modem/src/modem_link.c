#include "obda_modem_link.h"

#include <string.h>

/* What the running AT command is. */
enum {
    OP_NONE = 0,
    OP_STATE,      /* a step of the current state's script */
    OP_POLL,       /* registration / signal poll while online */
    OP_SMS_READ,
    OP_SMS_LIST,
    OP_SMS_DELETE,
    OP_SMS_SEND,
    OP_HANGUP,
};

typedef enum {
    DISPATCH_IDLE = 0, /* nothing to do now */
    DISPATCH_STARTED,  /* an AT command was started */
    DISPATCH_CHANGED,  /* state changed without a command: dispatch again */
} dispatch_t;

#define SWEEP_RETRY_MS 10000u
#define ESC_QUIET_MS 500u /* after cancelling a prompt: late answers settle before the next command */

static const uint8_t k_esc = 0x1Bu;

static bool reached(uint32_t now, uint32_t t)
{
    return (int32_t)(now - t) >= 0;
}

static bool starts_with(const char *s, const char *prefix)
{
    return prefix != NULL && strncmp(s, prefix, strlen(prefix)) == 0;
}

const char *obda_modem_state_name(obda_modem_state_t state)
{
    static const char *const names[] = {
        "OFF",        "POWERING_ON", "SYNC",     "CONFIGURE", "SIM",
        "SET_RAT",    "REGISTERING", "PDP",      "MQTT",      "ONLINE",
        "TEARDOWN",   "BACKOFF",     "POWER_CYCLE", "SIM_LOCKED", "STOPPING",
    };
    size_t i = (size_t)state;
    return i < sizeof names / sizeof names[0] ? names[i] : "?";
}

void obda_modem_link_config_defaults(obda_modem_link_config_t *cfg)
{
    if (cfg == NULL) {
        return;
    }
    memset(cfg, 0, sizeof *cfg);
    cfg->mqtt_port = 8883u;
    cfg->keepalive_s = 60u;
    cfg->allow_roaming = true;
    cfg->sync_interval_ms = 1000u;
    cfg->sync_tries = 10u;
    cfg->lte_register_ms = 90000u;
    cfg->gsm_register_ms = 120000u;
    cfg->reg_poll_ms = 2000u;
    cfg->reg_loss_grace_ms = 30000u;
    cfg->lte_retry_ms = 900000u;
    cfg->online_poll_ms = 60000u;
    cfg->cmd_timeout_ms = 5000u;
    cfg->slow_timeout_ms = 60000u;
    cfg->backoff_base_ms = 5000u;
    cfg->backoff_max_ms = 300000u;
    cfg->max_failures = 6u;
    cfg->sms_send_ttl_ms = 300000u;
}

/* ---- Config checks: every string that ends up inside an AT command is charset-limited -------- */

static bool valid_chars(const char *s, size_t max, const char *extra)
{
    if (s == NULL) {
        return false;
    }
    size_t n = strlen(s);
    if (n == 0u || n > max) {
        return false;
    }
    for (size_t i = 0u; i < n; i++) {
        char c = s[i];
        bool alnum = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
        if (!alnum && strchr(extra, c) == NULL) {
            return false;
        }
    }
    return true;
}

/* Exact topic: printable ASCII, no MQTT wildcards, no spaces. */
static bool valid_topic(const char *s, size_t *len_out)
{
    if (s == NULL) {
        return false;
    }
    size_t n = strlen(s);
    if (n == 0u || n > OBDA_MODEM_TOPIC_MAX) {
        return false;
    }
    for (size_t i = 0u; i < n; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c < 0x21u || c > 0x7Eu || c == '+' || c == '#') {
            return false;
        }
    }
    if (len_out != NULL) {
        *len_out = n;
    }
    return true;
}

static bool valid_config(const obda_modem_link_config_t *c)
{
    if (!valid_chars(c->apn, 63u, ".-_") || !valid_chars(c->mqtt_host, 128u, ".-") ||
        !valid_chars(c->client_id, 64u, "_-") || !valid_chars(c->ca_cert, 63u, "._-") ||
        !valid_chars(c->client_cert, 63u, "._-") || !valid_chars(c->client_key, 63u, "._-")) {
        return false;
    }
    if (c->mqtt_port == 0u || c->keepalive_s == 0u || c->topic_count > OBDA_MODEM_SUB_MAX) {
        return false;
    }
    for (size_t i = 0u; i < c->topic_count; i++) {
        if (!valid_topic(c->topics[i], NULL)) {
            return false;
        }
    }
    return c->sync_interval_ms > 0u && c->sync_tries > 0u && c->lte_register_ms > 0u &&
           c->gsm_register_ms > 0u && c->reg_poll_ms > 0u && c->online_poll_ms > 0u &&
           c->cmd_timeout_ms > 0u && c->slow_timeout_ms > 0u && c->backoff_base_ms > 0u &&
           c->backoff_max_ms >= c->backoff_base_ms && c->max_failures > 0u && c->sms_send_ttl_ms > 0u;
}

static bool valid_cmdset(const obda_modem_cmdset_t *m)
{
    return m != NULL && m->init != NULL && m->sim_query != NULL && m->rat_lte != NULL &&
           m->rat_gsm != NULL && m->reg_query_lte != NULL && m->reg_query_gsm != NULL && m->csq != NULL &&
           m->pdp_define != NULL && m->pdp_activate != NULL && m->tls_setup != NULL &&
           m->mqtt_start != NULL && m->mqtt_acquire != NULL && m->mqtt_tls_bind != NULL &&
           m->mqtt_connect != NULL && m->mqtt_sub_topic != NULL && m->mqtt_subscribe != NULL &&
           m->mqtt_pub_topic != NULL && m->mqtt_pub_payload != NULL && m->mqtt_publish != NULL &&
           m->mqtt_teardown != NULL && m->sms_read != NULL && m->sms_delete != NULL &&
           m->sms_list != NULL && m->sms_send != NULL && m->hangup != NULL && m->power_off != NULL && m->urcs != NULL &&
           m->async_ok != NULL && m->urc_mqtt_start != NULL && m->urc_mqtt_connect != NULL &&
           m->urc_mqtt_sub != NULL && m->urc_mqtt_pub != NULL && m->urc_mqtt_lost != NULL &&
           m->urc_mqtt_nonet != NULL && m->urc_rx_start != NULL && m->urc_rx_topic != NULL &&
           m->urc_rx_payload != NULL && m->urc_rx_end != NULL;
}

/* ---- Helpers --------------------------------------------------------------------------------- */

static void set_timer(obda_modem_link_t *l, uint32_t at)
{
    l->timer_ms = at;
    l->timer_set = true;
}

static bool timer_due(const obda_modem_link_t *l, uint32_t now)
{
    return !l->timer_set || reached(now, l->timer_ms);
}

static bool registered_for(const obda_modem_link_t *l, obda_modem_rat_t rat)
{
    if (rat == OBDA_RAT_LTE) {
        return obda_modem_reg_is_registered(l->reg_eps.stat, l->cfg.allow_roaming) &&
               (l->reg_eps.rat == OBDA_RAT_LTE || l->reg_eps.rat == OBDA_RAT_NONE);
    }
    return obda_modem_reg_is_registered(l->reg_gprs.stat, l->cfg.allow_roaming) &&
           (l->reg_gprs.rat == OBDA_RAT_GSM || l->reg_gprs.rat == OBDA_RAT_NONE);
}

static void clear_reg(obda_modem_link_t *l)
{
    memset(&l->reg_eps, 0, sizeof l->reg_eps);
    memset(&l->reg_gprs, 0, sizeof l->reg_gprs);
    l->reg_eps.domain = OBDA_REG_DOMAIN_EPS;
    l->reg_gprs.domain = OBDA_REG_DOMAIN_GPRS;
    l->reg_lost = false;
}

static void publish_finish(obda_modem_link_t *l, bool ok)
{
    if (!l->pub_pending) {
        return;
    }
    l->pub_pending = false;
    l->pub_phase = 0u;
    if (l->cb.on_publish_done != NULL) {
        l->cb.on_publish_done(l->cb.ctx, ok);
    }
}

static void enter(obda_modem_link_t *l, obda_modem_state_t st, uint32_t now);

/* Reports the head of the SMS send queue and removes it. */
static void sms_out_finish(obda_modem_link_t *l, bool ok, int32_t cms_error)
{
    if (l->sms_out_n == 0u) {
        return;
    }
    memset(&l->sms_out[l->sms_out_head], 0, sizeof l->sms_out[0]); /* no text left in RAM */
    l->sms_out_head = (l->sms_out_head + 1u) % OBDA_MODEM_SMS_SEND_QUEUE;
    l->sms_out_n--;
    l->sms_out_busy = false;
    if (l->cb.on_sms_sent != NULL) {
        l->cb.on_sms_sent(l->cb.ctx, ok, cms_error);
    }
}

/* Drops queued messages that waited longer than sms_send_ttl_ms (never the running one). */
static void sms_out_expire(obda_modem_link_t *l, uint32_t now)
{
    while (l->sms_out_n > 0u && !l->sms_out_busy &&
           reached(now, l->sms_out[l->sms_out_head].queued_ms + l->cfg.sms_send_ttl_ms)) {
        sms_out_finish(l, false, -1);
    }
}

/* Forget everything that lives in the modem (after power loss / before power-on). */
static void reset_session(obda_modem_link_t *l)
{
    obda_at_reset(&l->at);
    l->op = OP_NONE;
    l->sim_ready = false;
    l->mqtt_started = false;
    l->wait = OBDA_LINK_WAIT_NONE;
    l->msg_active = false;
    l->rx_phase = 0u;
    l->rssi_dbm = 0;
    clear_reg(l);
    publish_finish(l, false);
    if (l->sms_out_busy) {
        sms_out_finish(l, false, -1); /* power loss / reset while it ran: unknown, no retry */
    }
    l->esc_pending = false;
    l->quiet = false;
}

static void enter(obda_modem_link_t *l, obda_modem_state_t st, uint32_t now)
{
    l->state = st;
    l->step = 0u;
    l->timer_set = false;
    l->wait = OBDA_LINK_WAIT_NONE;
    l->wait_armed = false;
    l->wait_result = 0;
    switch (st) {
    case OBDA_MODEM_POWERING_ON:
        reset_session(l);
        l->pending_pwrkey_ms = l->cmds->pwrkey_on_ms;
        set_timer(l, now + l->cmds->pwrkey_on_ms + l->cmds->boot_ms);
        break;
    case OBDA_MODEM_SYNC:
        l->sync_tries = 0u;
        break;
    case OBDA_MODEM_SET_RAT:
        clear_reg(l);
        break;
    case OBDA_MODEM_REGISTERING:
        l->reg_deadline =
            now + (l->target_rat == OBDA_RAT_LTE ? l->cfg.lte_register_ms : l->cfg.gsm_register_ms);
        break;
    case OBDA_MODEM_ONLINE:
        l->failures = 0u;
        l->power_cycles = 0u;
        l->reg_lost = false;
        l->gsm_since = now;
        l->poll_csq_next = false;
        set_timer(l, now + l->cfg.online_poll_ms);
        break;
    case OBDA_MODEM_BACKOFF:
        set_timer(l, now + l->backoff_delay);
        break;
    case OBDA_MODEM_POWER_CYCLE:
        l->sim_ready = false;
        l->mqtt_started = false;
        publish_finish(l, false);
        break;
    case OBDA_MODEM_OFF:
        reset_session(l);
        while (l->sms_out_n > 0u) {
            sms_out_finish(l, false, -1);
        }
        break;
    default:
        break;
    }
    if (l->cb.on_state != NULL) {
        l->cb.on_state(l->cb.ctx, st);
    }
}

static uint32_t rnd(obda_modem_link_t *l)
{
    return l->cb.random != NULL ? l->cb.random(l->cb.ctx) : 0u;
}

/* A step failed: back off and resume at `resume`, or power cycle after max_failures. */
static void fail(obda_modem_link_t *l, uint32_t now, obda_modem_state_t resume)
{
    publish_finish(l, false);
    l->failures++;
    if (l->failures >= l->cfg.max_failures) {
        l->failures = 0u;
        enter(l, OBDA_MODEM_POWER_CYCLE, now);
        return;
    }
    l->backoff_delay = obda_modem_backoff_ms(l->failures - 1u, l->cfg.backoff_base_ms, l->cfg.backoff_max_ms, rnd(l));
    l->resume = resume;
    if (l->mqtt_started) {
        l->after_teardown = OBDA_MODEM_BACKOFF;
        enter(l, OBDA_MODEM_TEARDOWN, now);
    } else {
        enter(l, OBDA_MODEM_BACKOFF, now);
    }
}

/* Change the RAT (not a failure): tear MQTT down first if it runs. */
static void switch_rat(obda_modem_link_t *l, uint32_t now, obda_modem_rat_t target)
{
    publish_finish(l, false);
    l->target_rat = target;
    if (l->mqtt_started) {
        l->after_teardown = OBDA_MODEM_SET_RAT;
        enter(l, OBDA_MODEM_TEARDOWN, now);
    } else {
        enter(l, OBDA_MODEM_SET_RAT, now);
    }
}

typedef struct {
    const char *len;
    const char *qos;
    const char *index;
    const char *number;
    const uint8_t *payload;
    size_t payload_len;
    const char *body_prefix;
} cmd_extra_t;

static bool run(obda_modem_link_t *l, uint8_t op, const char *tmpl, uint32_t timeout_ms,
                const cmd_extra_t *x, uint32_t now)
{
    obda_modem_vars_t v = {
        .apn = l->cfg.apn,
        .host = l->cfg.mqtt_host,
        .port = l->port_str,
        .client_id = l->cfg.client_id,
        .ca = l->cfg.ca_cert,
        .cert = l->cfg.client_cert,
        .key = l->cfg.client_key,
        .keepalive = l->keepalive_str,
    };
    obda_at_request_t req;
    memset(&req, 0, sizeof req);
    if (x != NULL) {
        v.len = x->len;
        v.qos = x->qos;
        v.index = x->index;
        v.number = x->number;
        req.payload = x->payload;
        req.payload_len = x->payload_len;
        req.body_prefix = x->body_prefix;
    }
    if (obda_modem_fmt(l->cmdbuf, sizeof l->cmdbuf, tmpl, &v) != OBDA_OK) {
        return false;
    }
    req.cmd = l->cmdbuf;
    req.timeout_ms = timeout_ms;
    if (obda_at_begin(&l->at, &req, now) != OBDA_OK) {
        return false;
    }
    l->op = op;
    l->op_state = (uint8_t)l->state;
    return true;
}

static dispatch_t run_state(obda_modem_link_t *l, const char *tmpl, uint32_t timeout_ms,
                            const cmd_extra_t *x, uint32_t now, obda_modem_state_t on_error)
{
    if (run(l, OP_STATE, tmpl, timeout_ms, x, now)) {
        return DISPATCH_STARTED;
    }
    fail(l, now, on_error);
    return DISPATCH_CHANGED;
}

/* ---- SMS ------------------------------------------------------------------------------------- */

static void msg_begin(obda_modem_link_t *l, uint16_t index, bool valid, const obda_modem_sms_header_t *h)
{
    l->msg_active = true;
    l->msg_valid = valid;
    l->msg_index = index;
    l->msg_len = 0u;
    l->msg_text[0] = '\0';
    l->msg_truncated = false;
    if (valid) {
        l->msg_hdr = *h;
    } else {
        memset(&l->msg_hdr, 0, sizeof l->msg_hdr);
        l->msg_hdr.dcs = -1;
        l->msg_hdr.length = -1;
    }
}

static void msg_append(obda_modem_link_t *l, const char *line)
{
    if (!l->msg_active) {
        return;
    }
    if (l->msg_len > 0u) {
        if (l->msg_len < OBDA_MODEM_SMS_TEXT_MAX) {
            l->msg_text[l->msg_len++] = '\n';
        } else {
            l->msg_truncated = true;
        }
    }
    for (const char *p = line; *p != '\0'; p++) {
        if (l->msg_len >= OBDA_MODEM_SMS_TEXT_MAX) {
            l->msg_truncated = true;
            break;
        }
        l->msg_text[l->msg_len++] = *p;
    }
    l->msg_text[l->msg_len] = '\0';
}

static bool is_space(char c)
{
    return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

/* Hands the message over (raw, trimmed) and queues its deletion. */
static void msg_finish(obda_modem_link_t *l)
{
    if (!l->msg_active) {
        return;
    }
    l->msg_active = false;
    if (l->del_n >= OBDA_MODEM_SMS_DELETE_QUEUE) {
        /* Cannot promise the delete: leave it stored and pick it up in a later sweep. */
        l->list_overflow = true;
        return;
    }
    size_t start = 0u;
    size_t end = l->msg_len;
    while (start < end && is_space(l->msg_text[start])) {
        start++;
    }
    while (end > start && is_space(l->msg_text[end - 1u])) {
        end--;
    }
    memmove(l->msg_text, l->msg_text + start, end - start);
    l->msg_len = end - start;
    l->msg_text[l->msg_len] = '\0';
    if (l->msg_valid && l->cb.on_sms != NULL) {
        obda_modem_sms_t sms = {
            .index = l->msg_index,
            .text = l->msg_text,
            .text_len = l->msg_len,
            .truncated = l->msg_truncated,
            .sender = l->msg_hdr.sender,
            .dcs = l->msg_hdr.dcs,
        };
        l->cb.on_sms(l->cb.ctx, &sms);
    }
    /* Deleted whether or not it was a valid command: junk must not fill the SIM. */
    l->del_q[l->del_n++] = l->msg_index;
}

static bool queue_has(const uint16_t *q, size_t n, uint16_t v)
{
    for (size_t i = 0u; i < n; i++) {
        if (q[i] == v) {
            return true;
        }
    }
    return false;
}

static uint16_t queue_pop(uint16_t *q, size_t *n)
{
    uint16_t v = q[0];
    memmove(q, q + 1, (*n - 1u) * sizeof q[0]);
    (*n)--;
    return v;
}

static bool service_allowed(const obda_modem_link_t *l)
{
    switch (l->state) {
    case OBDA_MODEM_SET_RAT:
    case OBDA_MODEM_REGISTERING:
    case OBDA_MODEM_PDP:
    case OBDA_MODEM_MQTT:
    case OBDA_MODEM_ONLINE:
    case OBDA_MODEM_TEARDOWN:
    case OBDA_MODEM_BACKOFF:
        return l->sim_ready;
    default:
        return false;
    }
}

/* Hang-up, SMS delete / read / sweep. Returns true when a command was started. */
static bool start_service(obda_modem_link_t *l, uint32_t now)
{
    char idx[11];
    cmd_extra_t x;
    memset(&x, 0, sizeof x);

    if (l->hangup_pending) {
        l->hangup_pending = false;
        return run(l, OP_HANGUP, l->cmds->hangup, l->cfg.cmd_timeout_ms, NULL, now);
    }
    if (l->del_n > 0u) {
        uint16_t i = queue_pop(l->del_q, &l->del_n);
        x.index = obda_modem_u32_str(i, idx);
        return run(l, OP_SMS_DELETE, l->cmds->sms_delete, l->cfg.cmd_timeout_ms, &x, now);
    }
    if (l->read_n > 0u) {
        uint16_t i = queue_pop(l->read_q, &l->read_n);
        l->op_index = i;
        l->msg_active = false;
        x.index = obda_modem_u32_str(i, idx);
        x.body_prefix = "+CMGR:";
        return run(l, OP_SMS_READ, l->cmds->sms_read, l->cfg.cmd_timeout_ms, &x, now);
    }
    if (l->sms_out_n > 0u && !l->sms_out_busy && registered_for(l, l->target_rat)) {
        x.number = l->sms_out[l->sms_out_head].number;
        x.payload = l->sms_out[l->sms_out_head].payload;
        x.payload_len = l->sms_out[l->sms_out_head].payload_len;
        if (run(l, OP_SMS_SEND, l->cmds->sms_send, l->cfg.slow_timeout_ms, &x, now)) {
            l->sms_out_busy = true;
            return true;
        }
        sms_out_finish(l, false, -1); /* cannot even be formatted: never retried */
        return false;
    }
    if (l->sweep_pending && reached(now, l->sweep_not_before)) {
        l->sweep_pending = false;
        l->list_overflow = false;
        l->msg_active = false;
        x.body_prefix = "+CMGL:";
        return run(l, OP_SMS_LIST, l->cmds->sms_list, l->cfg.slow_timeout_ms, &x, now);
    }
    return false;
}

static void service_result(obda_modem_link_t *l, uint8_t op, obda_at_status_t st, int32_t code, uint32_t now)
{
    bool ok = st == OBDA_AT_OK;
    switch (op) {
    case OP_SMS_SEND:
        if (st == OBDA_AT_TIMEOUT) {
            l->esc_pending = true; /* the modem may still sit at the '>' prompt */
        }
        sms_out_finish(l, ok, st == OBDA_AT_CMS_ERROR ? code : -1);
        break;
    case OP_SMS_READ:
        if (ok) {
            msg_finish(l);
        }
        l->msg_active = false;
        break;
    case OP_SMS_LIST:
        if (ok) {
            msg_finish(l);
            if (l->list_overflow) {
                l->sweep_pending = true; /* the rest after the deletes */
                l->sweep_not_before = now;
            }
        } else {
            l->sweep_pending = true;
            l->sweep_not_before = now + SWEEP_RETRY_MS;
        }
        l->msg_active = false;
        break;
    default: /* delete / hang-up: nothing to do on failure (a re-read SMS is a REPLAY for P3-05) */
        break;
    }
}

/* ---- Lines and URCs from the AT engine ---------------------------------------------------- */

static void handle_async(obda_modem_link_t *l, const char *line)
{
    obda_modem_wait_t kind = OBDA_LINK_WAIT_NONE;
    if (starts_with(line, l->cmds->urc_mqtt_start)) {
        kind = OBDA_LINK_WAIT_START;
    } else if (starts_with(line, l->cmds->urc_mqtt_connect)) {
        kind = OBDA_LINK_WAIT_CONNECT;
    } else if (starts_with(line, l->cmds->urc_mqtt_sub)) {
        kind = OBDA_LINK_WAIT_SUB;
    } else if (starts_with(line, l->cmds->urc_mqtt_pub)) {
        kind = OBDA_LINK_WAIT_PUB;
    }
    if (kind != OBDA_LINK_WAIT_NONE && kind == l->wait && l->wait_result == 0) {
        l->wait_result = l->cmds->async_ok(line) ? 1 : -1;
    }
}

/* Lines that carry state, solicited or not. */
static void info_line(obda_modem_link_t *l, const char *line, bool solicited)
{
    obda_modem_reg_t reg;
    int16_t dbm;
    obda_modem_sim_t sim;

    if (obda_modem_parse_reg(line, solicited, &reg) == OBDA_OK) {
        if (reg.domain == OBDA_REG_DOMAIN_EPS) {
            l->reg_eps = reg;
        } else if (reg.domain == OBDA_REG_DOMAIN_GPRS) {
            l->reg_gprs = reg;
        }
        return;
    }
    if (obda_modem_parse_cpin(line, &sim) == OBDA_OK) {
        l->sim = sim;
        return;
    }
    if (starts_with(line, "+CSQ:")) {
        l->rssi_dbm = obda_modem_parse_csq(line, &dbm) == OBDA_OK ? dbm : 0;
        return;
    }
    handle_async(l, line);
}

static void at_line(void *ctx, const char *line, bool data)
{
    obda_modem_link_t *l = ctx;
    obda_modem_sms_header_t h;

    if (data) {
        msg_append(l, line);
        return;
    }
    if (l->op == OP_SMS_READ && starts_with(line, "+CMGR:")) {
        bool valid = obda_modem_parse_cmgr(line, &h) == OBDA_OK;
        msg_begin(l, l->op_index, valid, &h);
        return;
    }
    if (l->op == OP_SMS_LIST && starts_with(line, "+CMGL:")) {
        msg_finish(l);
        if (obda_modem_parse_cmgl(line, &h) == OBDA_OK) {
            msg_begin(l, h.index, true, &h);
        } else {
            l->msg_active = false; /* no index we can trust: skip its text */
        }
        return;
    }
    info_line(l, line, true);
}

/* Reads up to `max` comma-separated decimal numbers after the ':' of a URC. */
static size_t urc_numbers(const char *line, uint32_t *out, size_t max)
{
    const char *p = strchr(line, ':');
    size_t n = 0u;
    if (p == NULL) {
        return 0u;
    }
    p++;
    while (n < max) {
        while (*p == ' ') {
            p++;
        }
        if (*p < '0' || *p > '9') {
            return 0u;
        }
        uint32_t v = 0u;
        size_t digits = 0u;
        while (*p >= '0' && *p <= '9') {
            if (++digits > 6u) {
                return 0u;
            }
            v = v * 10u + (uint32_t)(*p - '0');
            p++;
        }
        out[n++] = v;
        if (*p == '\0') {
            return n;
        }
        if (*p != ',') {
            return 0u;
        }
        p++;
    }
    return 0u; /* more fields than expected */
}

static void rx_reset(obda_modem_link_t *l)
{
    l->rx_phase = 0u;
    l->rx_bad = false;
    l->rx_topic_len = 0u;
    l->rx_payload_len = 0u;
    l->rx_topic_expect = 0u;
    l->rx_payload_expect = 0u;
}

static bool connection_state(const obda_modem_link_t *l)
{
    return l->state == OBDA_MODEM_MQTT || l->state == OBDA_MODEM_ONLINE;
}

static size_t at_urc(void *ctx, const char *line)
{
    obda_modem_link_t *l = ctx;
    const obda_modem_cmdset_t *c = l->cmds;
    uint32_t nums[3];
    uint16_t index;
    obda_modem_sim_t sim;

    if (starts_with(line, "+CMTI:")) {
        if (obda_modem_parse_cmti(line, &index) == OBDA_OK) {
            if (queue_has(l->read_q, l->read_n, index)) {
                return 0u;
            }
            if (l->read_n < OBDA_MODEM_SMS_READ_QUEUE) {
                l->read_q[l->read_n++] = index;
                return 0u;
            }
        }
        l->sweep_pending = true; /* queue full or odd line: list everything later */
        return 0u;
    }
    if (strcmp(line, "RING") == 0 || starts_with(line, "+CLIP:")) {
        l->hangup_pending = true;
        return 0u;
    }
    if (starts_with(line, "SMS DONE")) {
        l->sweep_pending = true;
        return 0u;
    }
    if (obda_modem_parse_cpin(line, &sim) == OBDA_OK) {
        l->sim = sim;
        if (sim != OBDA_SIM_READY && l->sim_ready) {
            l->sim_ready = false; /* SIM removed or reset */
            fail(l, l->now, OBDA_MODEM_SIM);
        }
        return 0u;
    }
    if (starts_with(line, c->urc_mqtt_lost) || starts_with(line, c->urc_mqtt_nonet)) {
        if (connection_state(l)) {
            fail(l, l->now, starts_with(line, c->urc_mqtt_lost) ? OBDA_MODEM_MQTT : OBDA_MODEM_SET_RAT);
        }
        return 0u;
    }
    if (starts_with(line, c->urc_rx_start)) {
        rx_reset(l);
        if (urc_numbers(line, nums, 3u) != 3u || nums[1] == 0u || nums[1] > OBDA_MODEM_TOPIC_MAX ||
            nums[2] > OBDA_MODEM_PAYLOAD_MAX) {
            l->rx_bad = true;
        } else {
            l->rx_topic_expect = nums[1];
            l->rx_payload_expect = nums[2];
        }
        return 0u;
    }
    if (starts_with(line, c->urc_rx_topic) || starts_with(line, c->urc_rx_payload)) {
        if (urc_numbers(line, nums, 2u) != 2u || nums[1] == 0u) {
            l->rx_bad = true;
            return 0u;
        }
        l->rx_phase = starts_with(line, c->urc_rx_topic) ? 1u : 2u;
        return nums[1];
    }
    if (starts_with(line, c->urc_rx_end)) {
        bool complete = !l->rx_bad && l->rx_topic_len > 0u && l->rx_topic_len == l->rx_topic_expect &&
                        l->rx_payload_len == l->rx_payload_expect;
        if (complete && l->cb.on_mqtt_message != NULL) {
            l->rx_topic[l->rx_topic_len] = '\0';
            l->cb.on_mqtt_message(l->cb.ctx, l->rx_topic, l->rx_payload, l->rx_payload_len);
        }
        rx_reset(l);
        return 0u;
    }
    info_line(l, line, false);
    return 0u;
}

static void at_raw(void *ctx, const uint8_t *data, size_t len, bool truncated)
{
    obda_modem_link_t *l = ctx;
    if (truncated) {
        l->rx_bad = true;
        return;
    }
    if (l->rx_phase == 1u) {
        if (l->rx_topic_len + len > OBDA_MODEM_TOPIC_MAX) {
            l->rx_bad = true;
            return;
        }
        for (size_t i = 0u; i < len; i++) {
            if (data[i] < 0x21u || data[i] > 0x7Eu) {
                l->rx_bad = true;
                return;
            }
        }
        memcpy(l->rx_topic + l->rx_topic_len, data, len);
        l->rx_topic_len += len;
    } else if (l->rx_phase == 2u) {
        if (l->rx_payload_len + len > OBDA_MODEM_PAYLOAD_MAX) {
            l->rx_bad = true;
            return;
        }
        memcpy(l->rx_payload + l->rx_payload_len, data, len);
        l->rx_payload_len += len;
    } else {
        l->rx_bad = true;
    }
}

static void at_trace(void *ctx, bool tx, const char *redacted)
{
    obda_modem_link_t *l = ctx;
    if (l->cb.on_trace != NULL) {
        l->cb.on_trace(l->cb.ctx, tx, redacted);
    }
}

/* ---- State scripts ----------------------------------------------------------------------- */

static size_t list_len(const char *const *list)
{
    size_t n = 0u;
    while (list[n] != NULL) {
        n++;
    }
    return n;
}

/* Registration lost while connecting/online: after the grace time switch to the other RAT. */
static bool check_reg_loss(obda_modem_link_t *l, uint32_t now)
{
    if (registered_for(l, l->target_rat)) {
        l->reg_lost = false;
        return false;
    }
    if (!l->reg_lost) {
        l->reg_lost = true;
        l->reg_lost_since = now;
        return false;
    }
    if (!reached(now, l->reg_lost_since + l->cfg.reg_loss_grace_ms)) {
        return false;
    }
    switch_rat(l, now, l->target_rat == OBDA_RAT_LTE ? OBDA_RAT_GSM : OBDA_RAT_LTE);
    return true;
}

static dispatch_t dispatch_mqtt(obda_modem_link_t *l, uint32_t now)
{
    const obda_modem_cmdset_t *c = l->cmds;
    size_t n_tls = list_len(c->tls_setup);
    size_t i = l->step;
    cmd_extra_t x;
    char len[11];
    memset(&x, 0, sizeof x);

    if (i < n_tls) {
        return run_state(l, c->tls_setup[i], l->cfg.cmd_timeout_ms, NULL, now, OBDA_MODEM_MQTT);
    }
    i -= n_tls;
    switch (i) {
    case 0u:
        l->mqtt_started = true;
        l->wait = OBDA_LINK_WAIT_START;
        return run_state(l, c->mqtt_start, l->cfg.slow_timeout_ms, NULL, now, OBDA_MODEM_MQTT);
    case 1u:
        return run_state(l, c->mqtt_acquire, l->cfg.cmd_timeout_ms, NULL, now, OBDA_MODEM_MQTT);
    case 2u:
        return run_state(l, c->mqtt_tls_bind, l->cfg.cmd_timeout_ms, NULL, now, OBDA_MODEM_MQTT);
    case 3u:
        l->wait = OBDA_LINK_WAIT_CONNECT;
        return run_state(l, c->mqtt_connect, l->cfg.slow_timeout_ms, NULL, now, OBDA_MODEM_MQTT);
    default:
        break;
    }
    i -= 4u;
    size_t topic = i / 2u;
    if (topic >= l->cfg.topic_count) {
        enter(l, OBDA_MODEM_ONLINE, now);
        return DISPATCH_CHANGED;
    }
    if (i % 2u == 0u) {
        const char *t = l->cfg.topics[topic];
        x.len = obda_modem_u32_str((uint32_t)strlen(t), len);
        x.payload = (const uint8_t *)t;
        x.payload_len = strlen(t);
        return run_state(l, c->mqtt_sub_topic, l->cfg.cmd_timeout_ms, &x, now, OBDA_MODEM_MQTT);
    }
    l->wait = OBDA_LINK_WAIT_SUB;
    return run_state(l, c->mqtt_subscribe, l->cfg.slow_timeout_ms, NULL, now, OBDA_MODEM_MQTT);
}

static dispatch_t dispatch_online(obda_modem_link_t *l, uint32_t now)
{
    const obda_modem_cmdset_t *c = l->cmds;
    cmd_extra_t x;
    char num[11];
    memset(&x, 0, sizeof x);

    if (check_reg_loss(l, now)) {
        return DISPATCH_CHANGED;
    }
    if (l->pub_pending) {
        switch (l->pub_phase) {
        case 0u:
            x.len = obda_modem_u32_str((uint32_t)l->pub_topic_len, num);
            x.payload = (const uint8_t *)l->pub_topic;
            x.payload_len = l->pub_topic_len;
            return run_state(l, c->mqtt_pub_topic, l->cfg.cmd_timeout_ms, &x, now, OBDA_MODEM_MQTT);
        case 1u:
            if (l->pub_payload_len == 0u) {
                l->pub_phase = 2u;
                return DISPATCH_CHANGED;
            }
            x.len = obda_modem_u32_str((uint32_t)l->pub_payload_len, num);
            x.payload = l->pub_payload;
            x.payload_len = l->pub_payload_len;
            return run_state(l, c->mqtt_pub_payload, l->cfg.cmd_timeout_ms, &x, now, OBDA_MODEM_MQTT);
        default:
            x.qos = obda_modem_u32_str(l->pub_qos, num);
            l->wait = OBDA_LINK_WAIT_PUB;
            return run_state(l, c->mqtt_publish, l->cfg.slow_timeout_ms, &x, now, OBDA_MODEM_MQTT);
        }
    }
    if (l->target_rat == OBDA_RAT_GSM && reached(now, l->gsm_since + l->cfg.lte_retry_ms)) {
        switch_rat(l, now, OBDA_RAT_LTE); /* probe LTE; falls back to GSM if it is still absent */
        return DISPATCH_CHANGED;
    }
    if (l->poll_csq_next) {
        l->poll_csq_next = false;
        return run(l, OP_POLL, c->csq, l->cfg.cmd_timeout_ms, NULL, now) ? DISPATCH_STARTED : DISPATCH_IDLE;
    }
    if (timer_due(l, now)) {
        set_timer(l, now + l->cfg.online_poll_ms);
        l->poll_csq_next = true;
        const char *q = l->target_rat == OBDA_RAT_LTE ? c->reg_query_lte : c->reg_query_gsm;
        return run(l, OP_POLL, q, l->cfg.cmd_timeout_ms, NULL, now) ? DISPATCH_STARTED : DISPATCH_IDLE;
    }
    return DISPATCH_IDLE;
}

static dispatch_t dispatch(obda_modem_link_t *l, uint32_t now)
{
    const obda_modem_cmdset_t *c = l->cmds;
    cmd_extra_t x;
    memset(&x, 0, sizeof x);

    if (l->wait != OBDA_LINK_WAIT_NONE) {
        return DISPATCH_IDLE; /* the async MQTT result decides */
    }
    switch (l->state) {
    case OBDA_MODEM_POWERING_ON:
        if (!timer_due(l, now)) {
            return DISPATCH_IDLE;
        }
        enter(l, OBDA_MODEM_SYNC, now);
        return DISPATCH_CHANGED;
    case OBDA_MODEM_SYNC:
        if (!timer_due(l, now)) {
            return DISPATCH_IDLE;
        }
        return run_state(l, "AT", l->cfg.sync_interval_ms, NULL, now, OBDA_MODEM_SYNC);
    case OBDA_MODEM_CONFIGURE:
        if (c->init[l->step] == NULL) {
            enter(l, OBDA_MODEM_SIM, now);
            return DISPATCH_CHANGED;
        }
        return run_state(l, c->init[l->step], l->cfg.cmd_timeout_ms, NULL, now, OBDA_MODEM_SYNC);
    case OBDA_MODEM_SIM:
        if (!timer_due(l, now)) {
            return DISPATCH_IDLE;
        }
        l->sim = OBDA_SIM_OTHER;
        return run_state(l, c->sim_query, l->cfg.cmd_timeout_ms, NULL, now, OBDA_MODEM_SIM);
    case OBDA_MODEM_SET_RAT:
        return run_state(l, l->target_rat == OBDA_RAT_LTE ? c->rat_lte : c->rat_gsm, l->cfg.cmd_timeout_ms,
                         NULL, now, OBDA_MODEM_SET_RAT);
    case OBDA_MODEM_REGISTERING:
        if (registered_for(l, l->target_rat)) {
            enter(l, OBDA_MODEM_PDP, now);
            return DISPATCH_CHANGED;
        }
        if (l->target_rat == OBDA_RAT_LTE &&
            (l->reg_eps.stat == (uint8_t)OBDA_REG_DENIED || reached(now, l->reg_deadline))) {
            l->target_rat = OBDA_RAT_GSM;
            enter(l, OBDA_MODEM_SET_RAT, now);
            return DISPATCH_CHANGED;
        }
        if (l->target_rat != OBDA_RAT_LTE && reached(now, l->reg_deadline)) {
            l->target_rat = OBDA_RAT_LTE;
            fail(l, now, OBDA_MODEM_SET_RAT);
            return DISPATCH_CHANGED;
        }
        if (!timer_due(l, now)) {
            return DISPATCH_IDLE;
        }
        set_timer(l, now + l->cfg.reg_poll_ms);
        return run_state(l, l->target_rat == OBDA_RAT_LTE ? c->reg_query_lte : c->reg_query_gsm,
                         l->cfg.cmd_timeout_ms, NULL, now, OBDA_MODEM_SET_RAT);
    case OBDA_MODEM_PDP:
        if (check_reg_loss(l, now)) {
            return DISPATCH_CHANGED;
        }
        if (l->step == 0u) {
            return run_state(l, c->pdp_define, l->cfg.cmd_timeout_ms, NULL, now, OBDA_MODEM_PDP);
        }
        if (l->step == 1u) {
            return run_state(l, c->pdp_activate, l->cfg.slow_timeout_ms, NULL, now, OBDA_MODEM_PDP);
        }
        enter(l, OBDA_MODEM_MQTT, now);
        return DISPATCH_CHANGED;
    case OBDA_MODEM_MQTT:
        if (check_reg_loss(l, now)) {
            return DISPATCH_CHANGED;
        }
        return dispatch_mqtt(l, now);
    case OBDA_MODEM_ONLINE:
        return dispatch_online(l, now);
    case OBDA_MODEM_TEARDOWN:
        if (c->mqtt_teardown[l->step] == NULL) {
            l->mqtt_started = false;
            enter(l, l->after_teardown, now);
            return DISPATCH_CHANGED;
        }
        return run(l, OP_STATE, c->mqtt_teardown[l->step], l->cfg.cmd_timeout_ms, NULL, now)
                   ? DISPATCH_STARTED
                   : DISPATCH_IDLE;
    case OBDA_MODEM_BACKOFF:
        if (!timer_due(l, now)) {
            return DISPATCH_IDLE;
        }
        enter(l, l->resume, now);
        return DISPATCH_CHANGED;
    case OBDA_MODEM_POWER_CYCLE:
        if (l->step == 0u) {
            return run(l, OP_STATE, c->power_off, l->cfg.cmd_timeout_ms, NULL, now) ? DISPATCH_STARTED
                                                                                    : DISPATCH_IDLE;
        }
        if (!timer_due(l, now)) {
            return DISPATCH_IDLE;
        }
        enter(l, OBDA_MODEM_POWERING_ON, now);
        return DISPATCH_CHANGED;
    case OBDA_MODEM_STOPPING:
        return run(l, OP_STATE, c->power_off, l->cfg.cmd_timeout_ms, NULL, now) ? DISPATCH_STARTED
                                                                                : DISPATCH_IDLE;
    case OBDA_MODEM_OFF:
    case OBDA_MODEM_SIM_LOCKED:
    default:
        return DISPATCH_IDLE;
    }
}

static void state_result(obda_modem_link_t *l, obda_at_status_t st, uint32_t now)
{
    bool ok = st == OBDA_AT_OK;
    const obda_modem_cmdset_t *c = l->cmds;

    if (!ok && l->wait != OBDA_LINK_WAIT_NONE) {
        l->wait = OBDA_LINK_WAIT_NONE;
    }
    switch (l->state) {
    case OBDA_MODEM_SYNC:
        if (ok) {
            enter(l, OBDA_MODEM_CONFIGURE, now);
        } else if (++l->sync_tries >= l->cfg.sync_tries) {
            enter(l, OBDA_MODEM_POWER_CYCLE, now);
        } else {
            set_timer(l, now + l->cfg.sync_interval_ms);
        }
        break;
    case OBDA_MODEM_CONFIGURE:
        if (ok) {
            l->step++;
        } else {
            fail(l, now, OBDA_MODEM_SYNC);
        }
        break;
    case OBDA_MODEM_SIM:
        if (ok && l->sim == OBDA_SIM_READY) {
            l->sim_ready = true;
            l->sweep_pending = true; /* SMS that arrived while the modem was off */
            l->sweep_not_before = now;
            l->target_rat = OBDA_RAT_LTE;
            enter(l, OBDA_MODEM_SET_RAT, now);
        } else if (ok && (l->sim == OBDA_SIM_PIN_REQUIRED || l->sim == OBDA_SIM_PUK_REQUIRED)) {
            enter(l, OBDA_MODEM_SIM_LOCKED, now);
        } else {
            fail(l, now, OBDA_MODEM_SIM);
        }
        break;
    case OBDA_MODEM_SET_RAT:
        if (ok) {
            enter(l, OBDA_MODEM_REGISTERING, now);
        } else {
            fail(l, now, OBDA_MODEM_SET_RAT);
        }
        break;
    case OBDA_MODEM_REGISTERING:
        break; /* the +CxREG line already updated the state; errors just wait for the next poll */
    case OBDA_MODEM_PDP:
        if (ok) {
            l->step++;
        } else {
            fail(l, now, OBDA_MODEM_PDP);
        }
        break;
    case OBDA_MODEM_MQTT:
        if (!ok) {
            fail(l, now, OBDA_MODEM_MQTT);
        } else if (l->wait != OBDA_LINK_WAIT_NONE) {
            l->wait_armed = true;
            l->wait_deadline = now + l->cfg.slow_timeout_ms;
        } else {
            l->step++;
        }
        break;
    case OBDA_MODEM_ONLINE:
        if (!ok) {
            fail(l, now, OBDA_MODEM_MQTT);
        } else if (l->wait != OBDA_LINK_WAIT_NONE) {
            l->wait_armed = true;
            l->wait_deadline = now + l->cfg.slow_timeout_ms;
        } else {
            l->pub_phase++;
        }
        break;
    case OBDA_MODEM_TEARDOWN:
        l->step++; /* errors ignored: the session may already be gone */
        break;
    case OBDA_MODEM_POWER_CYCLE:
        l->power_cycles++;
        l->step = 1u;
        set_timer(l, now + (ok ? c->off_wait_ms : 0u) +
                         obda_modem_backoff_ms(l->power_cycles - 1u, l->cfg.backoff_base_ms,
                                               l->cfg.backoff_max_ms, rnd(l)));
        break;
    case OBDA_MODEM_STOPPING:
        enter(l, OBDA_MODEM_OFF, now);
        break;
    default:
        break;
    }
}

static void wait_done(obda_modem_link_t *l, bool ok, uint32_t now)
{
    obda_modem_wait_t kind = l->wait;
    l->wait = OBDA_LINK_WAIT_NONE;
    l->wait_armed = false;
    l->wait_result = 0;
    if (kind == OBDA_LINK_WAIT_PUB) {
        publish_finish(l, ok);
        if (!ok) {
            fail(l, now, OBDA_MODEM_MQTT);
        }
        return;
    }
    if (!ok) {
        fail(l, now, OBDA_MODEM_MQTT);
        return;
    }
    l->step++;
}

/* ---- Public API ------------------------------------------------------------------------------ */

obda_err_t obda_modem_link_init(obda_modem_link_t *link, const obda_modem_link_config_t *cfg,
                                const obda_modem_cmdset_t *cmds, const obda_modem_link_callbacks_t *cb)
{
    if (link == NULL || cfg == NULL || !valid_cmdset(cmds) || !valid_config(cfg)) {
        return OBDA_ERR_INVALID_ARG;
    }
    memset(link, 0, sizeof *link);
    link->cfg = *cfg;
    link->cmds = cmds;
    if (cb != NULL) {
        link->cb = *cb;
    }
    obda_modem_u32_str(cfg->mqtt_port, link->port_str);
    obda_modem_u32_str(cfg->keepalive_s, link->keepalive_str);
    obda_at_callbacks_t at_cb = {
        .on_line = at_line,
        .on_urc = at_urc,
        .on_raw = at_raw,
        .on_trace = at_trace,
        .ctx = link,
    };
    obda_at_init(&link->at, &at_cb, cmds->urcs);
    link->state = OBDA_MODEM_OFF;
    link->target_rat = OBDA_RAT_LTE;
    clear_reg(link);
    return OBDA_OK;
}

void obda_modem_link_start(obda_modem_link_t *link, uint32_t now_ms)
{
    if (link == NULL || (link->state != OBDA_MODEM_OFF && link->state != OBDA_MODEM_SIM_LOCKED)) {
        return;
    }
    link->now = now_ms;
    link->failures = 0u;
    link->power_cycles = 0u;
    enter(link, OBDA_MODEM_POWERING_ON, now_ms);
}

void obda_modem_link_stop(obda_modem_link_t *link, uint32_t now_ms)
{
    if (link == NULL || link->state == OBDA_MODEM_OFF || link->state == OBDA_MODEM_STOPPING) {
        return;
    }
    link->now = now_ms;
    publish_finish(link, false);
    if (link->state == OBDA_MODEM_POWERING_ON || link->state == OBDA_MODEM_SIM_LOCKED) {
        enter(link, OBDA_MODEM_OFF, now_ms); /* nothing to tear down yet */
        return;
    }
    if (link->mqtt_started) {
        link->after_teardown = OBDA_MODEM_STOPPING;
        enter(link, OBDA_MODEM_TEARDOWN, now_ms);
    } else {
        enter(link, OBDA_MODEM_STOPPING, now_ms);
    }
}

void obda_modem_link_feed(obda_modem_link_t *link, const uint8_t *data, size_t len, uint32_t now_ms)
{
    if (link == NULL) {
        return;
    }
    link->now = now_ms;
    obda_at_feed(&link->at, data, len, now_ms);
}

void obda_modem_link_step(obda_modem_link_t *link, uint32_t now_ms, obda_modem_io_t *io)
{
    if (link == NULL || io == NULL) {
        return;
    }
    memset(io, 0, sizeof *io);
    link->now = now_ms;

    int32_t code;
    obda_at_status_t st = obda_at_poll(&link->at, now_ms, &code);
    if (st != OBDA_AT_IDLE && st != OBDA_AT_BUSY) {
        uint8_t op = link->op;
        uint8_t op_state = link->op_state;
        link->op = OP_NONE;
        if (op == OP_STATE) {
            if (op_state == (uint8_t)link->state) {
                state_result(link, st, now_ms);
            }
        } else if (op != OP_NONE && op != OP_POLL) {
            service_result(link, op, st, code, now_ms);
        }
    }
    if (link->wait != OBDA_LINK_WAIT_NONE && link->wait_armed) {
        if (link->wait_result != 0) {
            wait_done(link, link->wait_result > 0, now_ms);
        } else if (reached(now_ms, link->wait_deadline)) {
            wait_done(link, false, now_ms);
        }
    }
    sms_out_expire(link, now_ms);
    bool send_esc = false;
    if (link->at.status == OBDA_AT_IDLE && link->esc_pending) {
        /* Cancel a '>' prompt left open by a timed-out AT+CMGS: nothing is sent to anyone. */
        link->esc_pending = false;
        link->quiet = true;
        link->quiet_until = now_ms + ESC_QUIET_MS;
        send_esc = true;
    }
    if (link->quiet && reached(now_ms, link->quiet_until)) {
        link->quiet = false;
    }
    if (link->at.status == OBDA_AT_IDLE && !link->quiet) {
        bool svc = service_allowed(link);
        bool started = false;
        if (svc && !link->last_was_service) {
            started = start_service(link, now_ms);
        }
        if (started) {
            link->last_was_service = true;
        } else {
            dispatch_t d = DISPATCH_CHANGED;
            for (int i = 0; i < 4 && d == DISPATCH_CHANGED; i++) {
                d = dispatch(link, now_ms);
            }
            link->last_was_service = false;
            if (d != DISPATCH_STARTED && service_allowed(link) && start_service(link, now_ms)) {
                link->last_was_service = true;
            }
        }
    }
    io->pwrkey_pulse_ms = link->pending_pwrkey_ms;
    link->pending_pwrkey_ms = 0u;
    if (send_esc) {
        io->tx = &k_esc;
        io->tx_len = 1u;
    } else {
        io->tx = obda_at_tx(&link->at, &io->tx_len);
    }
}

obda_err_t obda_modem_link_publish(obda_modem_link_t *link, const char *topic, const uint8_t *payload,
                                   size_t len, uint8_t qos)
{
    size_t topic_len = 0u;
    if (link == NULL || !valid_topic(topic, &topic_len) || (payload == NULL && len > 0u) ||
        len > OBDA_MODEM_PAYLOAD_MAX || qos > 1u) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (link->state != OBDA_MODEM_ONLINE || link->pub_pending) {
        return OBDA_ERR_RATE_LIMITED;
    }
    memcpy(link->pub_topic, topic, topic_len + 1u);
    link->pub_topic_len = topic_len;
    if (len > 0u) {
        memcpy(link->pub_payload, payload, len);
    }
    link->pub_payload_len = len;
    link->pub_qos = qos;
    link->pub_phase = 0u;
    link->pub_pending = true;
    return OBDA_OK;
}

obda_err_t obda_modem_link_send_sms(obda_modem_link_t *link, const char *number, const char *text, size_t len,
                                    uint32_t now_ms)
{
    if (link == NULL || !obda_modem_phone_ok(number) || !obda_modem_sms_text_ok(text, len)) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (link->state == OBDA_MODEM_OFF || link->state == OBDA_MODEM_STOPPING ||
        link->state == OBDA_MODEM_SIM_LOCKED || link->sms_out_n >= OBDA_MODEM_SMS_SEND_QUEUE) {
        return OBDA_ERR_RATE_LIMITED;
    }
    size_t slot = (link->sms_out_head + link->sms_out_n) % OBDA_MODEM_SMS_SEND_QUEUE;
    memset(&link->sms_out[slot], 0, sizeof link->sms_out[0]);
    memcpy(link->sms_out[slot].number, number, strlen(number) + 1u);
    memcpy(link->sms_out[slot].payload, text, len);
    link->sms_out[slot].payload[len] = 0x1Au; /* Ctrl-Z ends the text and sends it */
    link->sms_out[slot].payload_len = len + 1u;
    link->sms_out[slot].queued_ms = now_ms;
    link->sms_out_n++;
    return OBDA_OK;
}

void obda_modem_link_ri_wake(obda_modem_link_t *link, obda_modem_ri_action_t action, uint32_t now_ms)
{
    if (link == NULL) {
        return;
    }
    link->now = now_ms;
    switch (action) {
    case OBDA_RI_WAKE_SMS:
        link->sweep_pending = true;
        link->sweep_not_before = now_ms;
        break;
    case OBDA_RI_WAKE_CALL:
        link->hangup_pending = true;
        break;
    case OBDA_RI_WAKE_DATA:
        break;
    case OBDA_RI_WAKE_UNKNOWN:
    default:
        link->sweep_pending = true;
        link->sweep_not_before = now_ms;
        if (link->state == OBDA_MODEM_ONLINE) {
            set_timer(link, now_ms); /* poll registration now */
        }
        break;
    }
}

obda_modem_state_t obda_modem_link_state(const obda_modem_link_t *link)
{
    return link != NULL ? link->state : OBDA_MODEM_OFF;
}

obda_modem_rat_t obda_modem_link_rat(const obda_modem_link_t *link)
{
    if (link == NULL || !registered_for(link, link->target_rat)) {
        return OBDA_RAT_NONE;
    }
    return link->target_rat;
}
