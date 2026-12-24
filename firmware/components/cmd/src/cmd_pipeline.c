/* SECURITY-REVIEW: remote command pipeline (intake -> verify -> replay -> limits -> interlocks -> plan -> reply). */
#include "obda_cmd_pipeline.h"

#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#if defined(__GNUC__)
#define OBDA_PRINTF_LIKE(f, a) __attribute__((format(printf, f, a)))
#else
#define OBDA_PRINTF_LIKE(f, a)
#endif

#include "cmd_validate.h"
#include "obda_cmd_clock.h"

_Static_assert(OBDA_ADMIN_MAX_KIDS == OBDA_PIPE_MAX_KIDS, "admin table rows = kid table slots");
_Static_assert(OBDA_ADMIN_PHONE_MAX == OBDA_PIPE_PHONE_MAX, "sms_to fits the kid table");
_Static_assert(OBDA_ADMIN_ROLE_VIEWER == OBDA_ROLE_VIEWER && OBDA_ADMIN_ROLE_DRIVER == OBDA_ROLE_DRIVER &&
                   OBDA_ADMIN_ROLE_OWNER == OBDA_ROLE_OWNER,
               "admin roles are the pipeline roles");
_Static_assert(OBDA_ADMIN_ACK_MAX <= OBDA_PIPE_JSON_MAX, "the ack fits the reply buffer");

/* ---- small helpers ---- */

static void wipe(void *p, size_t n)
{
    volatile uint8_t *v = p;
    while (n-- > 0u) {
        *v++ = 0u;
    }
}

static bool cstr_ok(const char *s, size_t cap, size_t *len)
{
    const char *nul = memchr(s, '\0', cap);
    if (nul == NULL) {
        return false;
    }
    *len = (size_t)(nul - s);
    return true;
}

static bool data_char_ok(char c)
{
    return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '.' || c == ',' ||
           c == ':' || c == '+' || c == '_' || c == '-';
}

/* "" is fine (no data); otherwise [0-9A-Za-z.,:+_-]{1,OBDA_PIPE_DATA_MAX}, NUL-terminated. */
static bool data_ok(const char *d)
{
    size_t n;
    if (!cstr_ok(d, OBDA_PIPE_DATA_MAX + 1u, &n)) {
        return false;
    }
    for (size_t i = 0u; i < n; i++) {
        if (!data_char_ok(d[i])) {
            return false;
        }
    }
    return true;
}

#define SAFE_INT_MAX 9007199254740991LL /* 2^53 - 1: the canonical JSON integer range */

static bool field_key_ok(const char *k, size_t *len)
{
    if (!cstr_ok(k, OBDA_PIPE_FIELD_KEY_MAX + 1u, len) || *len == 0u) {
        return false;
    }
    for (size_t i = 0u; i < *len; i++) {
        char c = k[i];
        if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_')) {
            return false;
        }
    }
    return true;
}

/* Every entry well formed, keys unique, values in range. */
static bool fields_ok(const obda_pipe_exec_result_t *er)
{
    if (er->field_count > OBDA_PIPE_FIELDS_MAX) {
        return false;
    }
    for (size_t i = 0u; i < er->field_count; i++) {
        const obda_pipe_field_t *f = &er->fields[i];
        size_t n;
        if (!field_key_ok(f->key, &n)) {
            return false;
        }
        if (f->is_bool ? (f->value != 0 && f->value != 1) : (f->value > SAFE_INT_MAX || f->value < -SAFE_INT_MAX)) {
            return false;
        }
        for (size_t j = 0u; j < i; j++) {
            if (strcmp(er->fields[j].key, f->key) == 0) {
                return false;
            }
        }
    }
    return true;
}

bool obda_pipe_role_allows(uint8_t role, const obda_cmd_def_t *cmd)
{
    if (cmd == NULL || obda_cmd_get(cmd->id) != cmd) {
        return false;
    }
    switch (cmd->id) {
    case OBDA_CMD_STATUS:
    case OBDA_CMD_LOCATE:
        return role == OBDA_ROLE_VIEWER || role == OBDA_ROLE_DRIVER || role == OBDA_ROLE_OWNER;
    case OBDA_CMD_LOCK:
    case OBDA_CMD_UNLOCK:
    case OBDA_CMD_MIRROR_FOLD:
    case OBDA_CMD_MIRROR_UNFOLD:
        return role == OBDA_ROLE_DRIVER || role == OBDA_ROLE_OWNER;
    case OBDA_CMD_ENGINE_START:
    case OBDA_CMD_ENGINE_STOP:
        return role == OBDA_ROLE_OWNER;
    case OBDA_CMD_COUNT:
    default:
        return false;
    }
}

const char *obda_pipe_reason_code(obda_pipe_reason_t reason, obda_il_reason_t il_reason)
{
    switch (reason) {
    case OBDA_PIPE_R_NONE:
        return "";
    case OBDA_PIPE_R_INTERLOCK:
        return obda_il_reason_name(il_reason);
    case OBDA_PIPE_R_EXPIRED:
        return "EXPIRED";
    case OBDA_PIPE_R_REPLAY:
        return "REPLAY";
    case OBDA_PIPE_R_WRONG_DEVICE:
        return "WRONG_DEVICE";
    case OBDA_PIPE_R_UNKNOWN_KID:
        return "UNKNOWN_KID";
    case OBDA_PIPE_R_REVOKED:
        return "REVOKED";
    case OBDA_PIPE_R_ROLE:
        return "ROLE";
    case OBDA_PIPE_R_RATE_LIMITED:
        return "RATE_LIMITED";
    case OBDA_PIPE_R_STORAGE:
        return "STORAGE";
    case OBDA_PIPE_R_EXEC_FAILED:
        return "EXEC_FAILED";
    case OBDA_PIPE_R_EXEC_BUSY:
        return "EXEC_BUSY";
    case OBDA_PIPE_R_EXEC_UNSUPPORTED:
        return "EXEC_UNSUPPORTED";
    case OBDA_PIPE_R_CLOCK_UNTRUSTED:
        return "CLOCK_UNTRUSTED";
    case OBDA_PIPE_R_COUNT:
    default:
        return "ERROR";
    }
}

static const char *status_word(obda_sms_status_t status)
{
    switch (status) {
    case OBDA_SMS_STATUS_OK:
        return "OK";
    case OBDA_SMS_STATUS_DENIED:
        return "DENIED";
    case OBDA_SMS_STATUS_PRECOND:
        return "PRECOND";
    case OBDA_SMS_STATUS_UNSUPPORTED:
        return "UNSUPPORTED";
    case OBDA_SMS_STATUS_BUSY:
        return "BUSY";
    case OBDA_SMS_STATUS_ERROR:
    case OBDA_SMS_STATUS_COUNT:
    default:
        return "ERROR";
    }
}

static obda_pipe_disposition_t finish(obda_pipe_outcome_t *out, obda_pipe_disposition_t d)
{
    if (out != NULL) {
        out->disposition = d;
    }
    return d;
}

/* ---- state checks ---- */

static bool kid_entry_ok(const obda_pipe_kid_t *k)
{
    size_t n;
    if (!k->used) {
        return true;
    }
    if (!cstr_ok(k->kid, sizeof k->kid, &n) || !obda_v_is_kid(k->kid, n)) {
        return false;
    }
    if (!cstr_ok(k->user_id, sizeof k->user_id, &n) || !obda_v_is_id(k->user_id, n)) {
        return false;
    }
    return cstr_ok(k->sms_to, sizeof k->sms_to, &n);
}

static bool durable_ok(const obda_pipe_durable_t *d)
{
    if (d->version != OBDA_PIPE_STORE_VERSION || d->cache_next >= OBDA_PIPE_CMD_CACHE) {
        return false;
    }
    for (size_t i = 0u; i < OBDA_PIPE_MAX_KIDS; i++) {
        if (!kid_entry_ok(&d->kids[i])) {
            return false;
        }
        for (size_t j = 0u; j < i; j++) {
            if (d->kids[i].used && d->kids[j].used && strcmp(d->kids[i].kid, d->kids[j].kid) == 0) {
                return false; /* one kid, one counter */
            }
        }
    }
    for (size_t i = 0u; i < OBDA_PIPE_CMD_CACHE; i++) {
        const obda_pipe_cache_entry_t *e = &d->cache[i];
        size_t n;
        if (e->used && (!cstr_ok(e->cmd_id, sizeof e->cmd_id, &n) || n != OBDA_MQTT_CMD_ID_LEN ||
                        obda_cmd_get((obda_cmd_id_t)e->cmd) == NULL || e->status >= (uint8_t)OBDA_SMS_STATUS_COUNT || e->reason >= (uint8_t)OBDA_PIPE_R_COUNT ||
                        e->il_reason >= (uint8_t)OBDA_IL_REASON_COUNT)) {
            return false;
        }
    }
    return true;
}

static bool keys_ok(const obda_pipe_keys_t *k)
{
    size_t n;
    return k->server_pk_count >= 1u && k->server_pk_count <= OBDA_MQTT_MAX_SERVER_KEYS &&
           cstr_ok(k->device_id, sizeof k->device_id, &n) && obda_v_is_id(k->device_id, n);
}

/* RTC contents written by an earlier run, on the same clock (no stamp from the future). */
static bool volatile_ok(const obda_pipe_volatile_t *v, uint64_t now_ms)
{
    if (v->magic != OBDA_PIPE_VOLATILE_MAGIC) {
        return false;
    }
    for (size_t i = 0u; i < OBDA_PIPE_MAX_KIDS; i++) {
        const obda_rate_window_t *r = &v->rate[i];
        if (r->count > OBDA_RATE_KID_MAX || r->next >= OBDA_RATE_KID_MAX) {
            return false;
        }
        for (size_t j = 0u; j < r->count; j++) {
            if (r->at_ms[j] > now_ms) {
                return false;
            }
        }
    }
    if (!obda_auth_senders_valid(&v->senders, now_ms)) {
        return false;
    }
    const obda_il_history_t *h = &v->history;
    if (h->init_ms > now_ms || h->start_streak > OBDA_IL_SPEC_START_STREAK ||
        h->sched_count > OBDA_IL_SPEC_SCHEDULED_PER_DAY || (h->has_last_start && h->last_start_ms > now_ms) ||
        (h->remote_active && h->remote_started_ms > now_ms) ||
        (h->remote_active && h->stop_attempted && h->stop_attempt_ms > now_ms)) {
        return false;
    }
    for (size_t c = 0u; c < OBDA_IL_CLASS_COUNT; c++) {
        if ((h->class_seen & (1u << c)) != 0u && h->class_last_ms[c] > now_ms) {
            return false;
        }
    }
    for (size_t s = 0u; s < h->sched_count; s++) {
        if (h->sched_ms[s] > now_ms) {
            return false;
        }
    }
    return true;
}

/* Cold boot: limits and history are gone; rebuild them on the safe side. */
static obda_err_t volatile_reset(obda_pipe_t *p, uint64_t now_ms)
{
    memset(&p->vol, 0, sizeof p->vol);
    p->vol.magic = OBDA_PIPE_VOLATILE_MAGIC;
    for (size_t i = 0u; i < OBDA_PIPE_MAX_KIDS; i++) {
        obda_rate_window_init(&p->vol.rate[i]);
    }
    obda_auth_senders_init(&p->vol.senders);
    return obda_il_history_init(&p->vol.history, true, now_ms);
}

static void save_volatile(obda_pipe_t *p)
{
    p->cfg.store.save_volatile(p->cfg.store.user, &p->vol);
}

static obda_err_t save_durable(obda_pipe_t *p, uint32_t parts)
{
    obda_err_t err = p->cfg.store.save_durable(p->cfg.store.user, &p->durable, parts);
    if (err != OBDA_OK) {
        return err;
    }
    /* What RAM had is on flash now: a counter noted as unsaved is no longer needed (section 10.7). */
    bool changed = false;
    if ((parts & OBDA_PIPE_SAVE_MQTT) != 0u && p->vol.unsaved_mqtt_ctr != 0u) {
        p->vol.unsaved_mqtt_ctr = 0u;
        changed = true;
    }
    if ((parts & OBDA_PIPE_SAVE_KIDS) != 0u) {
        for (size_t i = 0u; i < OBDA_PIPE_MAX_KIDS; i++) {
            changed = changed || p->vol.unsaved_sms_ctr[i] != 0u;
            p->vol.unsaved_sms_ctr[i] = 0u;
        }
    }
    if (changed) {
        save_volatile(p);
    }
    return OBDA_OK;
}

/*
 * Stores a counter that RAM already holds. On failure the counter stays in RAM (no replay in this
 * session) and is noted in RTC memory, so a warm restart puts it back (section 10.7): the server was
 * told ERROR/STORAGE and a redelivery of that command must never run later.
 */
static bool save_counter(obda_pipe_t *p, uint32_t parts, size_t slot)
{
    if (save_durable(p, parts) == OBDA_OK) {
        return true;
    }
    if ((parts & OBDA_PIPE_SAVE_MQTT) != 0u) {
        p->vol.unsaved_mqtt_ctr = p->durable.mqtt_last_ctr;
    }
    if ((parts & OBDA_PIPE_SAVE_KIDS) != 0u && slot < OBDA_PIPE_MAX_KIDS) {
        p->vol.unsaved_sms_ctr[slot] = p->durable.kids[slot].last_ctr;
    }
    save_volatile(p);
    return false;
}

/* Warm restart: counters noted as unsaved go back into RAM, then to flash if it works now. */
static void restore_unsaved(obda_pipe_t *p)
{
    uint32_t parts = 0u;
    if (p->vol.unsaved_mqtt_ctr > p->durable.mqtt_last_ctr) {
        p->durable.mqtt_last_ctr = p->vol.unsaved_mqtt_ctr;
        parts |= OBDA_PIPE_SAVE_MQTT;
    } else {
        p->vol.unsaved_mqtt_ctr = 0u;
    }
    for (size_t i = 0u; i < OBDA_PIPE_MAX_KIDS; i++) {
        obda_pipe_kid_t *k = &p->durable.kids[i];
        if (k->used && p->vol.unsaved_sms_ctr[i] > k->last_ctr) {
            k->last_ctr = p->vol.unsaved_sms_ctr[i];
            parts |= OBDA_PIPE_SAVE_KIDS;
        } else {
            p->vol.unsaved_sms_ctr[i] = 0u;
        }
    }
    if (parts != 0u) {
        (void)save_durable(p, parts); /* failure: the notes stay for the next restart */
    }
}

/* ---- time (section 10) ---- */

uint32_t obda_pipe_time_lower_bound(const obda_pipe_t *pipe, uint64_t now_ms)
{
    if (pipe == NULL || !pipe->ready) {
        return 0u;
    }
    return obda_clock_lower_bound(pipe->floor_anchor_s, pipe->floor_anchor_ms, now_ms);
}

typedef struct {
    bool trusted; /* a trusted clock that does not lag the signed lower bound */
    uint32_t now; /* trusted: max(clock, lower bound); else the lower bound; 0 = unknown */
} time_view_t;

static time_view_t time_view(obda_pipe_t *p, uint64_t now_ms)
{
    time_view_t tv = {false, 0u};
    uint32_t lb = obda_clock_lower_bound(p->floor_anchor_s, p->floor_anchor_ms, now_ms);
    uint32_t wall = 0u;
    bool trusted = p->cfg.platform.wall_s(p->cfg.platform.user, &wall);
    if (trusted && (uint64_t)wall + OBDA_CLOCK_SLACK_S < lb) {
        trusted = false; /* a "trusted" clock behind a signed time is wrong */
    }
    tv.trusted = trusted;
    tv.now = trusted && wall > lb ? wall : lb;
    return tv;
}

/*
 * A verified server message was signed at issued_at: raise the lower-bound anchor and the durable
 * floor. Returns OBDA_PIPE_SAVE_FLOOR when the durable floor rose (the caller stores it), else 0.
 * A time far ahead of a trusted clock moves nothing (a server clock gone wrong must not block the
 * device for long).
 */
static uint32_t floor_note(obda_pipe_t *p, uint32_t issued_at, const time_view_t *tv, uint64_t now_ms)
{
    if (tv->trusted && (uint64_t)issued_at > (uint64_t)tv->now + OBDA_CLOCK_FUTURE_S) {
        return 0u;
    }
    if (issued_at > obda_clock_lower_bound(p->floor_anchor_s, p->floor_anchor_ms, now_ms)) {
        p->floor_anchor_s = issued_at;
        p->floor_anchor_ms = now_ms;
    }
    if (issued_at > p->durable.time_floor) {
        p->durable.time_floor = issued_at;
        return OBDA_PIPE_SAVE_FLOOR;
    }
    return 0u;
}

/* ---- init ---- */

obda_err_t obda_pipe_init(obda_pipe_t *pipe, const obda_pipe_config_t *cfg)
{
    if (pipe == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    wipe(pipe, sizeof *pipe);
    if (cfg == NULL || cfg->store.load_keys == NULL || cfg->store.load_durable == NULL ||
        cfg->store.save_durable == NULL || cfg->store.load_volatile == NULL || cfg->store.save_volatile == NULL ||
        cfg->platform.mono_ms == NULL || cfg->platform.wall_s == NULL || cfg->platform.vehicle == NULL ||
        cfg->executor.execute == NULL || cfg->reply.send_sms == NULL || cfg->reply.publish == NULL ||
        cfg->config == NULL || obda_il_config_check(cfg->config) != OBDA_OK) {
        return OBDA_ERR_INVALID_ARG;
    }
    pipe->cfg = *cfg;

    obda_err_t err = cfg->store.load_keys(cfg->store.user, &pipe->keys);
    if (err != OBDA_OK || !keys_ok(&pipe->keys)) {
        wipe(pipe, sizeof *pipe);
        return OBDA_ERR_NOT_FOUND;
    }

    static const char sender_salt[] = "OBDA-v1";
    static const char sender_info[] = "sender-tag";
    if (obda_crypto_hkdf_sha256(pipe->keys.k_dev, OBDA_SMS_KEY_LEN, (const uint8_t *)sender_salt,
                                sizeof sender_salt - 1u, (const uint8_t *)sender_info, sizeof sender_info - 1u,
                                pipe->sender_key, sizeof pipe->sender_key) != OBDA_OK) {
        wipe(pipe, sizeof *pipe);
        return OBDA_ERR_INVALID_ARG;
    }

    err = cfg->store.load_durable(cfg->store.user, &pipe->durable);
    if (err == OBDA_ERR_NOT_FOUND) {
        memset(&pipe->durable, 0, sizeof pipe->durable); /* first boot: provisioning fills the table */
        pipe->durable.version = OBDA_PIPE_STORE_VERSION;
    } else if (err != OBDA_OK || !durable_ok(&pipe->durable)) {
        wipe(pipe, sizeof *pipe); /* never forget counters: refuse instead */
        return OBDA_ERR_PARSE;
    }

    uint64_t now_ms = cfg->platform.mono_ms(cfg->platform.user);
    bool kept = cfg->store.load_volatile(cfg->store.user, &pipe->vol);
    if (!kept || !volatile_ok(&pipe->vol, now_ms)) {
        pipe->cold_boot = true;
        if (volatile_reset(pipe, now_ms) != OBDA_OK) {
            wipe(pipe, sizeof *pipe);
            return OBDA_ERR_INVALID_ARG;
        }
    }
    if (!pipe->cold_boot) {
        restore_unsaved(pipe);
    }
    pipe->floor_anchor_s = pipe->durable.time_floor;
    pipe->floor_anchor_ms = now_ms;
    save_volatile(pipe);
    pipe->ready = true;
    return OBDA_OK;
}

void obda_pipe_deinit(obda_pipe_t *pipe)
{
    if (pipe != NULL) {
        wipe(pipe, sizeof *pipe);
    }
}

/* ---- kid table ---- */

static int kid_slot(const obda_pipe_t *p, const char *kid, size_t len)
{
    if (len == 0u || len > OBDA_SMS_KID_MAX) {
        return -1;
    }
    for (size_t i = 0u; i < OBDA_PIPE_MAX_KIDS; i++) {
        const obda_pipe_kid_t *k = &p->durable.kids[i];
        if (k->used && strlen(k->kid) == len && memcmp(k->kid, kid, len) == 0) {
            return (int)i;
        }
    }
    return -1;
}

static bool sms_lookup(void *user, const char *kid, size_t kid_len, obda_sms_kid_record_t *out)
{
    obda_pipe_t *p = user;
    int slot = kid_slot(p, kid, kid_len);
    if (slot < 0) {
        return false;
    }
    const obda_pipe_kid_t *k = &p->durable.kids[slot];
    memcpy(out->user_id, k->user_id, sizeof out->user_id);
    out->epoch = k->epoch;
    out->gen = k->gen;
    out->last_ctr = k->last_ctr;
    out->revoked = k->revoked;
    out->role = k->role;
    return true;
}

/* ---- the shared part: limits, role, interlocks, plan, executor ---- */

typedef struct {
    const obda_cmd_def_t *cmd;
    size_t slot;
    obda_pipe_channel_t channel;
    obda_tristate_t garage_ack;
    uint64_t now_ms;
    bool clock_trusted; /* section 10.5: UNLOCK / ENGINE_START need it */
} run_req_t;

typedef struct {
    obda_sms_status_t status;
    obda_pipe_reason_t reason;
    obda_il_reason_t il_reason;
    bool executed;
    char data[OBDA_PIPE_DATA_MAX + 1u];
    uint8_t field_count;
    obda_pipe_field_t fields[OBDA_PIPE_FIELDS_MAX];
} run_res_t;

/* Monotonic time after the vehicle port returned; never earlier than `before`. */
static uint64_t after_vehicle_ms(obda_pipe_t *p, uint64_t before)
{
    uint64_t now = p->cfg.platform.mono_ms(p->cfg.platform.user);
    return now < before ? before : now;
}

static void run_command(obda_pipe_t *p, const run_req_t *rq, run_res_t *res)
{
    memset(res, 0, sizeof *res);
    res->il_reason = OBDA_IL_ALLOW;
    const obda_pipe_kid_t *kid = &p->durable.kids[rq->slot];

    /* Rate limit first: a refused command still counts (obda_cmd_limits.h). */
    obda_err_t rate = obda_rate_window_try(&p->vol.rate[rq->slot], rq->now_ms);
    save_volatile(p);
    if (rate != OBDA_OK) {
        res->status = OBDA_SMS_STATUS_BUSY;
        res->reason = OBDA_PIPE_R_RATE_LIMITED;
        return;
    }
    if (!obda_pipe_role_allows(kid->role, rq->cmd)) {
        res->status = OBDA_SMS_STATUS_DENIED;
        res->reason = OBDA_PIPE_R_ROLE;
        return;
    }
    if (rq->cmd->risk == OBDA_CMD_RISK_HIGH && !rq->clock_trusted) {
        res->status = OBDA_SMS_STATUS_PRECOND;
        res->reason = OBDA_PIPE_R_CLOCK_UNTRUSTED;
        return;
    }

    obda_il_vehicle_t vehicle;
    memset(&vehicle, 0, sizeof vehicle); /* zero = unknown = denied */
    p->cfg.platform.vehicle(p->cfg.platform.user, &vehicle);
    /* The vehicle port may read the car first (obda_vstate.h): judge its readings at the time
     * the decision is made, not when the message arrived (a later stamp would count as "from
     * the future", i.e. unknown). */
    uint64_t now_ms = after_vehicle_ms(p, rq->now_ms);
    obda_il_request_t ilreq = {rq->cmd, rq->garage_ack, false};
    obda_il_input_t in = {&ilreq, &vehicle, p->cfg.config, p->cfg.profile, &p->vol.history, now_ms};
    obda_cmd_plan_t plan;
    obda_il_reason_t il = obda_cmd_gate(&in, &plan);
    if (il != OBDA_IL_ALLOW) {
        res->status = obda_il_reason_sms_status(il);
        res->reason = OBDA_PIPE_R_INTERLOCK;
        res->il_reason = il;
        return;
    }

    obda_pipe_exec_request_t ex = {rq->cmd, &plan, rq->channel};
    obda_pipe_exec_result_t er;
    memset(&er, 0, sizeof er);
    p->cfg.executor.execute(p->cfg.executor.user, &ex, &er);
    res->executed = true;
    /* Recorded whatever the outcome: an attempted crank counts as a start. */
    (void)obda_il_history_record(&p->vol.history, p->cfg.config, rq->cmd, false, now_ms);
    save_volatile(p);

    switch (er.status) {
    case OBDA_SMS_STATUS_OK:
        if (!data_ok(er.data) || !fields_ok(&er)) {
            res->status = OBDA_SMS_STATUS_ERROR;
            res->reason = OBDA_PIPE_R_EXEC_FAILED;
            return;
        }
        res->status = OBDA_SMS_STATUS_OK;
        memcpy(res->data, er.data, sizeof res->data);
        res->data[OBDA_PIPE_DATA_MAX] = '\0';
        res->field_count = er.field_count;
        memcpy(res->fields, er.fields, sizeof res->fields);
        return;
    case OBDA_SMS_STATUS_BUSY:
        res->status = OBDA_SMS_STATUS_BUSY;
        res->reason = OBDA_PIPE_R_EXEC_BUSY;
        return;
    case OBDA_SMS_STATUS_UNSUPPORTED:
        res->status = OBDA_SMS_STATUS_UNSUPPORTED;
        res->reason = OBDA_PIPE_R_EXEC_UNSUPPORTED;
        return;
    case OBDA_SMS_STATUS_DENIED:
    case OBDA_SMS_STATUS_PRECOND:
    case OBDA_SMS_STATUS_ERROR:
    case OBDA_SMS_STATUS_COUNT:
    default:
        res->status = OBDA_SMS_STATUS_ERROR;
        res->reason = OBDA_PIPE_R_EXEC_FAILED;
        return;
    }
}

static void fill_outcome(obda_pipe_outcome_t *out, obda_sms_status_t status, obda_pipe_reason_t reason,
                         obda_il_reason_t il)
{
    if (out != NULL) {
        out->status = status;
        out->reason = reason;
        out->il_reason = il;
    }
}

/* ---- SMS ---- */

static bool sms_reply(obda_pipe_t *p, size_t slot, const obda_cmd_def_t *cmd, uint32_t ctr, obda_sms_status_t status,
                      obda_pipe_reason_t reason, obda_il_reason_t il, const char *data)
{
    const obda_pipe_kid_t *kid = &p->durable.kids[slot];
    const char *d = status == OBDA_SMS_STATUS_OK ? data : obda_pipe_reason_code(reason, il);
    uint8_t k_user[OBDA_SMS_KEY_LEN];
    char text[OBDA_PIPE_SMS_REPLY_MAX + 1u];
    size_t len = 0u;
    obda_err_t err = obda_sms_derive_user_key_gen(p->keys.k_dev, kid->user_id, kid->epoch, kid->gen, k_user);
    if (err == OBDA_OK) {
        err = obda_sms_build_reply(k_user, p->keys.device_id, cmd, ctr, status, d, text, sizeof text, &len);
    }
    wipe(k_user, sizeof k_user);
    if (err != OBDA_OK) {
        return false;
    }
    return p->cfg.reply.send_sms(p->cfg.reply.user, kid, text, len) == OBDA_OK;
}

/* Keyed tag of the sender number: the lockout table never holds a number (SECURITY.md section 6). */
static void sender_tag(const obda_pipe_t *p, const char *sender, uint8_t tag[OBDA_AUTH_SENDER_TAG_LEN])
{
    static const char domain[] = "OBDA-SND|";
    char msg[sizeof domain - 1u + OBDA_SMS_ID_MAX];
    size_t n = sizeof domain - 1u;
    memcpy(msg, domain, n);
    if (sender != NULL) {
        for (size_t i = 0u; sender[i] != '\0' && n < sizeof msg; i++) {
            msg[n++] = sender[i]; /* longer numbers: the first OBDA_SMS_ID_MAX characters */
        }
    }
    uint8_t full[OBDA_CRYPTO_SHA256_LEN];
    if (obda_crypto_hmac_sha256(p->sender_key, sizeof p->sender_key, (const uint8_t *)msg, n, full) != OBDA_OK) {
        memset(full, 0, sizeof full); /* every sender then shares one bucket: stricter, never looser */
    }
    memcpy(tag, full, OBDA_AUTH_SENDER_TAG_LEN);
    wipe(full, sizeof full);
}

obda_pipe_disposition_t obda_pipe_handle_sms(obda_pipe_t *pipe, const char *text, size_t len, bool truncated,
                                             obda_pipe_outcome_t *out)
{
    return obda_pipe_handle_sms_from(pipe, NULL, text, len, truncated, out);
}

obda_pipe_disposition_t obda_pipe_handle_sms_from(obda_pipe_t *pipe, const char *sender, const char *text, size_t len,
                                                  bool truncated, obda_pipe_outcome_t *out)
{
    if (out != NULL) {
        memset(out, 0, sizeof *out);
        out->sms_result = OBDA_SMS_INTERNAL;
        out->mqtt_result = OBDA_MQTT_INTERNAL;
        out->il_reason = OBDA_IL_ALLOW;
    }
    if (pipe == NULL || !pipe->ready || text == NULL) {
        return finish(out, OBDA_PIPE_DROPPED);
    }
    if (truncated || len > OBDA_SMS_MAX_LEN) {
        if (out != NULL) {
            out->sms_result = OBDA_SMS_FORMAT;
        }
        return finish(out, OBDA_PIPE_DROPPED);
    }

    uint64_t now_ms = pipe->cfg.platform.mono_ms(pipe->cfg.platform.user);
    /* Only a trusted clock for the two-sided SMS window, never the lower bound alone. */
    time_view_t tv = time_view(pipe, now_ms);
    uint8_t tag[OBDA_AUTH_SENDER_TAG_LEN];
    sender_tag(pipe, sender, tag);
    if (obda_auth_sender_gate(&pipe->vol.senders, tag, now_ms) != OBDA_AUTH_ALLOW) {
        save_volatile(pipe);
        return finish(out, OBDA_PIPE_DROPPED); /* locked sender, or unproven sender under the global cap */
    }
    obda_sms_verify_ctx_t ctx = {pipe->keys.k_dev, pipe->keys.device_id, sms_lookup, pipe, tv.trusted,
                                 tv.trusted ? tv.now : 0u};
    obda_sms_request_t rq;
    obda_sms_result_t vr = obda_sms_verify(text, len, &ctx, &rq);
    if (out != NULL) {
        out->sms_result = vr;
    }

    if (vr == OBDA_SMS_BAD_MAC) {
        obda_auth_sender_fail(&pipe->vol.senders, tag, now_ms); /* the sender, never the kid */
        save_volatile(pipe);
        return finish(out, OBDA_PIPE_DROPPED);
    }
    int found = (vr == OBDA_SMS_FORMAT || vr == OBDA_SMS_INTERNAL) ? -1 : kid_slot(pipe, rq.kid, strlen(rq.kid));
    if (found < 0 || vr == OBDA_SMS_REVOKED) {
        return finish(out, OBDA_PIPE_DROPPED); /* format, unknown kid, revoked kid */
    }
    size_t slot = (size_t)found;
    obda_pipe_kid_t *kid = &pipe->durable.kids[slot];
    /* From here the MAC was valid (OK, REPLAY, EXPIRED). */
    obda_auth_sender_success(&pipe->vol.senders, tag, now_ms);
    save_volatile(pipe);
    if (vr == OBDA_SMS_REPLAY) {
        return finish(out, OBDA_PIPE_DROPPED); /* already answered when it was new */
    }
    if (vr != OBDA_SMS_OK && vr != OBDA_SMS_EXPIRED) {
        return finish(out, OBDA_PIPE_DROPPED);
    }
    const obda_cmd_def_t *cmd = obda_cmd_by_sms_code(text + 2, 3u); /* ver "1" + '.' */
    if (cmd == NULL || !rq.commit_ctr) {
        return finish(out, OBDA_PIPE_DROPPED);
    }

    /* Spec section 3 step 4: store the counter before anything runs (also for EXPIRED). */
    kid->last_ctr = rq.ctr; /* in RAM even if the store fails: no replay in this session */
    bool stored = save_counter(pipe, OBDA_PIPE_SAVE_KIDS, slot);

    obda_sms_status_t status;
    obda_pipe_reason_t reason;
    obda_il_reason_t il = OBDA_IL_ALLOW;
    run_res_t res;
    memset(&res, 0, sizeof res);
    obda_pipe_disposition_t disp = OBDA_PIPE_REJECTED;
    if (vr == OBDA_SMS_EXPIRED) {
        status = OBDA_SMS_STATUS_DENIED;
        reason = OBDA_PIPE_R_EXPIRED;
    } else if (!stored) {
        status = OBDA_SMS_STATUS_ERROR;
        reason = OBDA_PIPE_R_STORAGE;
    } else {
        run_req_t rr = {cmd, slot, OBDA_PIPE_CH_SMS, OBDA_UNKNOWN /* no garage ack field in SMS */, now_ms, tv.trusted};
        run_command(pipe, &rr, &res);
        status = res.status;
        reason = res.reason;
        il = res.il_reason;
        if (res.executed) {
            disp = OBDA_PIPE_EXECUTED;
        }
    }
    fill_outcome(out, status, reason, il);
    bool sent = sms_reply(pipe, slot, cmd, rq.ctr, status, reason, il, res.data);
    if (out != NULL) {
        out->reply_sent = sent;
    }
    return finish(out, disp);
}

/* ---- MQTT ---- */

static int cache_find(const obda_pipe_t *p, const char *cmd_id)
{
    for (size_t i = 0u; i < OBDA_PIPE_CMD_CACHE; i++) {
        const obda_pipe_cache_entry_t *e = &p->durable.cache[i];
        if (e->used && strcmp(e->cmd_id, cmd_id) == 0) {
            return (int)i;
        }
    }
    return -1;
}

static void cache_put(obda_pipe_t *p, const obda_mqtt_command_t *c, obda_sms_status_t status, obda_pipe_reason_t reason,
                      obda_il_reason_t il)
{
    obda_pipe_cache_entry_t *e = &p->durable.cache[p->durable.cache_next];
    memset(e, 0, sizeof *e);
    e->used = true;
    memcpy(e->cmd_id, c->cmd_id, OBDA_MQTT_CMD_ID_LEN);
    e->cmd_id[OBDA_MQTT_CMD_ID_LEN] = '\0';
    e->ctr = c->ctr;
    e->cmd = (uint8_t)c->cmd->id;
    e->status = (uint8_t)status;
    e->reason = (uint8_t)reason;
    e->il_reason = (uint8_t)il;
    p->durable.cache_next = (uint8_t)((p->durable.cache_next + 1u) % OBDA_PIPE_CMD_CACHE);
}

static bool topic_for(obda_pipe_t *p, const char *leaf)
{
    int n = snprintf(p->topic, sizeof p->topic, "v1/dev/%s/%s", p->keys.device_id, leaf);
    return n > 0 && (size_t)n < sizeof p->topic;
}

/* Appends printf output to p->text at *pos; false once it no longer fits. */
static bool put(obda_pipe_t *p, size_t *pos, const char *fmt, ...) OBDA_PRINTF_LIKE(3, 4);

static bool put(obda_pipe_t *p, size_t *pos, const char *fmt, ...)
{
    if (*pos >= sizeof p->text) {
        return false;
    }
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(p->text + *pos, sizeof p->text - *pos, fmt, ap);
    va_end(ap);
    if (n < 0 || (size_t)n >= sizeof p->text - *pos) {
        *pos = sizeof p->text;
        return false;
    }
    *pos += (size_t)n;
    return true;
}

/* Decimal text of v (|v| <= 2^53 - 1 after fields_ok) without %lld: newlib-nano lacks it. */
static const char *i64_text(int64_t v, char out[24])
{
    char tmp[24];
    size_t n = 0u;
    uint64_t u = v < 0 ? (uint64_t)(-(v + 1)) + 1u : (uint64_t)v;
    do {
        tmp[n++] = (char)('0' + (int)(u % 10u));
        u /= 10u;
    } while (u != 0u && n < sizeof tmp);
    size_t k = 0u;
    if (v < 0) {
        out[k++] = '-';
    }
    while (n > 0u) {
        out[k++] = tmp[--n];
    }
    out[k] = '\0';
    return out;
}

static bool publish_text(obda_pipe_t *p, const char *leaf, size_t len)
{
    if (len == 0u || len >= sizeof p->text || !topic_for(p, leaf)) {
        return false;
    }
    return p->cfg.reply.publish(p->cfg.reply.user, p->topic, p->text, len) == OBDA_OK;
}

/* What a reply answers: the signed command's name, cmd_id and server counter. */
typedef struct {
    const obda_cmd_def_t *cmd;
    const char *cmd_id;
    uint32_t ctr;
    bool replay; /* resent from the cmd_id cache */
} reply_ref_t;

/* cmd_id is a validated uuid and cmd a whitelist name ([A-Z_]): nothing needs escaping. */
static bool mqtt_ack(obda_pipe_t *p, const obda_mqtt_command_t *c, uint32_t ts)
{
    size_t pos = 0u;
    bool ok = put(p, &pos, "{\"cmd\":\"%s\",\"cmd_id\":\"%s\",\"ctr\":%lu,\"status\":\"RECEIVED\",\"ts\":%lu,\"v\":1}",
                  c->cmd->name, c->cmd_id, (unsigned long)c->ctr, (unsigned long)ts);
    return ok && publish_text(p, "ack", pos);
}

/* Indexes of the data fields in key order (canonical JSON). Keys are unique after fields_ok. */
static void field_order(const run_res_t *res, uint8_t order[OBDA_PIPE_FIELDS_MAX])
{
    for (uint8_t i = 0u; i < res->field_count; i++) {
        uint8_t j = i;
        while (j > 0u && strcmp(res->fields[order[j - 1u]].key, res->fields[i].key) > 0) {
            order[j] = order[j - 1u];
            j--;
        }
        order[j] = i;
    }
}

/*
 * cmd_id is a validated uuid, cmd a whitelist name, field keys are [a-z0-9_] and the reason is an
 * upper-case code: nothing needs escaping. Keys in sorted order (cmd, cmd_id, ctr, data, reason,
 * replay, status, ts, v), the data keys too.
 */
static bool mqtt_result(obda_pipe_t *p, const reply_ref_t *ref, uint32_t ts, obda_sms_status_t status,
                        obda_pipe_reason_t reason, obda_il_reason_t il, const run_res_t *res)
{
    const char *code = obda_pipe_reason_code(reason, il);
    size_t pos = 0u;
    bool ok = put(p, &pos, "{\"cmd\":\"%s\",\"cmd_id\":\"%s\",\"ctr\":%lu", ref->cmd->name, ref->cmd_id,
                  (unsigned long)ref->ctr);
    if (status == OBDA_SMS_STATUS_OK && res != NULL && res->field_count > 0u) {
        uint8_t order[OBDA_PIPE_FIELDS_MAX];
        field_order(res, order);
        ok = ok && put(p, &pos, ",\"data\":{");
        for (size_t i = 0u; i < res->field_count; i++) {
            const obda_pipe_field_t *f = &res->fields[order[i]];
            const char *sep = i == 0u ? "" : ",";
            if (f->is_bool) {
                ok = ok && put(p, &pos, "%s\"%s\":%s", sep, f->key, f->value != 0 ? "true" : "false");
            } else {
                char num[24];
                ok = ok && put(p, &pos, "%s\"%s\":%s", sep, f->key, i64_text(f->value, num));
            }
        }
        ok = ok && put(p, &pos, "}");
    }
    if (status != OBDA_SMS_STATUS_OK && code[0] != '\0') {
        ok = ok && put(p, &pos, ",\"reason\":\"%s\"", code);
    }
    if (ref->replay) {
        ok = ok && put(p, &pos, ",\"replay\":true");
    }
    ok = ok && put(p, &pos, ",\"status\":\"%s\",\"ts\":%lu,\"v\":1}", status_word(status), (unsigned long)ts);
    return ok && publish_text(p, "result", pos);
}

static obda_pipe_disposition_t mqtt_resend(obda_pipe_t *p, int idx, uint32_t ts, obda_pipe_outcome_t *out)
{
    const obda_pipe_cache_entry_t *e = &p->durable.cache[idx];
    obda_sms_status_t status = (obda_sms_status_t)e->status;
    obda_pipe_reason_t reason = (obda_pipe_reason_t)e->reason;
    obda_il_reason_t il = (obda_il_reason_t)e->il_reason;
    fill_outcome(out, status, reason, il);
    /* The command and counter it answered (a new counter with a cached cmd_id was never run), marked
     * as a replay. Data (e.g. a location) is not kept in flash: status and reason only. */
    reply_ref_t ref = {obda_cmd_get((obda_cmd_id_t)e->cmd), e->cmd_id, e->ctr, true};
    if (ref.cmd == NULL) {
        return finish(out, OBDA_PIPE_DROPPED); /* not possible after durable_ok */
    }
    bool sent = mqtt_result(p, &ref, ts, status, reason, il, NULL);
    if (out != NULL) {
        out->reply_sent = sent;
    }
    return finish(out, OBDA_PIPE_RESENT);
}

static obda_pipe_disposition_t mqtt_reject(obda_pipe_t *p, const obda_mqtt_command_t *c, uint32_t ts,
                                           obda_sms_status_t status, obda_pipe_reason_t reason,
                                           obda_pipe_outcome_t *out)
{
    if (c->cmd == NULL) {
        return finish(out, OBDA_PIPE_DROPPED);
    }
    fill_outcome(out, status, reason, OBDA_IL_ALLOW);
    reply_ref_t ref = {c->cmd, c->cmd_id, c->ctr, false};
    bool sent = mqtt_result(p, &ref, ts, status, reason, OBDA_IL_ALLOW, NULL);
    if (out != NULL) {
        out->reply_sent = sent;
    }
    return finish(out, OBDA_PIPE_REJECTED);
}

static bool topic_is(obda_pipe_t *p, const char *leaf, const char *topic, size_t topic_len)
{
    return topic_for(p, leaf) && topic_len == strlen(p->topic) && memcmp(topic, p->topic, topic_len) == 0;
}

/* ---- kid table sync (admin topic, section 9) ---- */

static bool admin_ack(obda_pipe_t *p, obda_admin_ack_t ack, obda_admin_reason_t reason, uint32_t table_ver,
                      uint32_t ts, obda_pipe_outcome_t *out)
{
    size_t len = 0u;
    bool sent = obda_admin_ack_json(ack, reason, table_ver, p->durable.kid_table_ver, ts, p->text, sizeof p->text,
                                    &len) == OBDA_OK &&
                publish_text(p, "admin_ack", len);
    if (out != NULL) {
        out->admin_ack = ack;
        out->admin_reason = reason;
        out->reply_sent = sent;
    }
    return sent;
}

/* Step 3: a revocation is final, and a kid always names the same user_id, epoch and gen. */
static obda_admin_reason_t admin_precheck(const obda_pipe_t *p, const obda_admin_table_t *t)
{
    for (size_t i = 0u; i < t->kid_count; i++) {
        const obda_admin_kid_t *n = &t->kids[i];
        int slot = kid_slot(p, n->kid, strlen(n->kid));
        if (slot < 0) {
            continue;
        }
        const obda_pipe_kid_t *o = &p->durable.kids[slot];
        if (strcmp(o->user_id, n->user_id) != 0 || o->epoch != n->epoch || o->gen != n->gen) {
            return OBDA_ADMIN_R_KID_CHANGED;
        }
        if (o->revoked && !n->revoked) {
            return OBDA_ADMIN_R_UNREVOKE;
        }
    }
    return OBDA_ADMIN_R_NONE;
}

/* Step 4: the new rows in the message's order, carrying what a kept kid had, raised to the signed floors. */
static void admin_build(obda_pipe_t *p, const obda_admin_table_t *t)
{
    memset(p->admin_kids, 0, sizeof p->admin_kids);
    for (size_t i = 0u; i < OBDA_PIPE_MAX_KIDS; i++) {
        obda_rate_window_init(&p->admin_rate[i]);
    }
    for (size_t i = 0u; i < t->kid_count; i++) {
        const obda_admin_kid_t *n = &t->kids[i];
        obda_pipe_kid_t *k = &p->admin_kids[i];
        k->used = true;
        memcpy(k->kid, n->kid, sizeof k->kid);
        memcpy(k->user_id, n->user_id, sizeof k->user_id);
        k->epoch = n->epoch;
        k->gen = n->gen;
        k->revoked = n->revoked;
        k->role = n->role;
        memcpy(k->sms_to, n->sms_to, sizeof k->sms_to);
        int slot = kid_slot(p, n->kid, strlen(n->kid));
        if (slot >= 0) {
            k->last_ctr = p->durable.kids[slot].last_ctr;
            p->admin_rate[i] = p->vol.rate[slot];
        }
        /* Signed counter floor (section 9.2): never lower than what the server knows was used. */
        if (n->ctr_floor > k->last_ctr) {
            k->last_ctr = n->ctr_floor;
        }
    }
}

/* Swaps durable.kids and admin_kids row by row (no second table on the modem task's stack). */
static void kids_swap(obda_pipe_t *p)
{
    for (size_t i = 0u; i < OBDA_PIPE_MAX_KIDS; i++) {
        obda_pipe_kid_t tmp = p->durable.kids[i];
        p->durable.kids[i] = p->admin_kids[i];
        p->admin_kids[i] = tmp;
    }
}

static obda_pipe_disposition_t admin_in(obda_pipe_t *p, const uint8_t *payload, size_t len, obda_pipe_outcome_t *out)
{
    uint64_t now_ms = p->cfg.platform.mono_ms(p->cfg.platform.user);
    time_view_t tv = time_view(p, now_ms);
    uint32_t ts = tv.trusted ? tv.now : 0u;
    obda_admin_verify_ctx_t ctx = {(const uint8_t(*)[OBDA_CRYPTO_P256_PK_LEN])p->keys.server_pks,
                                   p->keys.server_pk_count,
                                   p->keys.device_id,
                                   p->durable.kid_table_ver,
                                   tv.now != 0u, /* a trusted time or the signed lower bound */
                                   tv.now};
    obda_admin_table_t *t = &p->admin_table;
    obda_admin_result_t vr = obda_admin_verify((const char *)payload, len, &ctx, &p->ws.admin, t);
    if (out != NULL) {
        out->admin_result = vr;
    }
    if (vr == OBDA_ADMIN_OK || vr == OBDA_ADMIN_CURRENT || vr == OBDA_ADMIN_STALE || vr == OBDA_ADMIN_EXPIRED) {
        /* Signed for this device: its issued_at is server time (section 10.1). Stored before the
         * table; a failed store only leaves the floor higher in RAM than on flash. */
        uint32_t parts = floor_note(p, t->issued_at, &tv, now_ms);
        if (parts != 0u) {
            (void)save_durable(p, parts);
        }
    }
    switch (vr) {
    case OBDA_ADMIN_OK:
        break;
    case OBDA_ADMIN_CURRENT:
        (void)admin_ack(p, OBDA_ADMIN_ACK_CURRENT, OBDA_ADMIN_R_NONE, t->table_ver, ts, out);
        return finish(out, OBDA_PIPE_ADMIN);
    case OBDA_ADMIN_STALE:
        (void)admin_ack(p, OBDA_ADMIN_ACK_STALE, OBDA_ADMIN_R_NONE, t->table_ver, ts, out);
        return finish(out, OBDA_PIPE_ADMIN);
    case OBDA_ADMIN_WRONG_DEVICE:
        (void)admin_ack(p, OBDA_ADMIN_ACK_REJECTED, OBDA_ADMIN_R_WRONG_DEVICE, t->table_ver, ts, out);
        return finish(out, OBDA_PIPE_ADMIN);
    case OBDA_ADMIN_EXPIRED:
        (void)admin_ack(p, OBDA_ADMIN_ACK_REJECTED, OBDA_ADMIN_R_EXPIRED, t->table_ver, ts, out);
        return finish(out, OBDA_PIPE_ADMIN);
    case OBDA_ADMIN_FORMAT:
    case OBDA_ADMIN_BAD_SIGNATURE:
    case OBDA_ADMIN_SCHEMA:
    case OBDA_ADMIN_INTERNAL:
    default:
        return finish(out, OBDA_PIPE_DROPPED); /* not a verified table: no ack */
    }

    obda_admin_reason_t refused = admin_precheck(p, t);
    if (refused != OBDA_ADMIN_R_NONE) {
        (void)admin_ack(p, OBDA_ADMIN_ACK_REJECTED, refused, t->table_ver, ts, out);
        return finish(out, OBDA_PIPE_ADMIN);
    }

    /* Signed MQTT counter floor (section 9.2): only ever raises the counter. A failed store keeps it in RAM
     * and notes it for a warm restart (save_counter), like any other counter; the table still applies. */
    if (t->mqtt_ctr_floor > p->durable.mqtt_last_ctr) {
        p->durable.mqtt_last_ctr = t->mqtt_ctr_floor;
        (void)save_counter(p, OBDA_PIPE_SAVE_MQTT, OBDA_PIPE_MAX_KIDS);
    }

    /* Two commits: the table, then its version. RAM always ends up as flash has it. */
    admin_build(p, t);
    kids_swap(p); /* durable.kids = new rows, admin_kids = the old ones */
    if (save_durable(p, OBDA_PIPE_SAVE_KIDS) != OBDA_OK) {
        kids_swap(p);
        (void)admin_ack(p, OBDA_ADMIN_ACK_REJECTED, OBDA_ADMIN_R_STORAGE, t->table_ver, ts, out);
        return finish(out, OBDA_PIPE_ADMIN);
    }
    memcpy(p->vol.rate, p->admin_rate, sizeof p->vol.rate);
    save_volatile(p);
    uint32_t prev = p->durable.kid_table_ver;
    p->durable.kid_table_ver = t->table_ver;
    if (save_durable(p, OBDA_PIPE_SAVE_KVER) != OBDA_OK) {
        /* The new rows are on flash, its version is not: only this version can apply again. */
        p->durable.kid_table_ver = prev;
        (void)admin_ack(p, OBDA_ADMIN_ACK_REJECTED, OBDA_ADMIN_R_STORAGE, t->table_ver, ts, out);
        return finish(out, OBDA_PIPE_ADMIN);
    }
    (void)admin_ack(p, OBDA_ADMIN_ACK_APPLIED, OBDA_ADMIN_R_NONE, t->table_ver, ts, out);
    return finish(out, OBDA_PIPE_ADMIN);
}

static obda_tristate_t garage_ack_of(const obda_mqtt_command_t *c)
{
    static const char key[] = "garage_ack";
    for (size_t i = 0u; i < c->param_count; i++) {
        const obda_mqtt_param_t *prm = &c->params[i];
        if (prm->key_len == sizeof key - 1u && memcmp(prm->key, key, sizeof key - 1u) == 0) {
            if (prm->type != OBDA_MQTT_PARAM_BOOL) {
                return OBDA_UNKNOWN; /* wrong type: not an acknowledgement */
            }
            return prm->i != 0 ? OBDA_YES : OBDA_NO;
        }
    }
    return OBDA_UNKNOWN;
}

obda_pipe_disposition_t obda_pipe_handle_mqtt(obda_pipe_t *pipe, const char *topic, size_t topic_len,
                                              const uint8_t *payload, size_t len, obda_pipe_outcome_t *out)
{
    if (out != NULL) {
        memset(out, 0, sizeof *out);
        out->sms_result = OBDA_SMS_INTERNAL;
        out->mqtt_result = OBDA_MQTT_INTERNAL;
        out->admin_result = OBDA_ADMIN_INTERNAL;
        out->il_reason = OBDA_IL_ALLOW;
    }
    if (pipe == NULL || !pipe->ready || topic == NULL || payload == NULL) {
        return finish(out, OBDA_PIPE_DROPPED);
    }
    if (topic_is(pipe, "admin", topic, topic_len)) {
        return admin_in(pipe, payload, len, out);
    }
    if (!topic_is(pipe, "cmd", topic, topic_len)) {
        return finish(out, OBDA_PIPE_DROPPED); /* anything else: not handled here */
    }

    uint64_t now_ms = pipe->cfg.platform.mono_ms(pipe->cfg.platform.user);
    time_view_t tv = time_view(pipe, now_ms);
    uint32_t ts = tv.trusted ? tv.now : 0u;
    obda_mqtt_verify_ctx_t ctx = {(const uint8_t(*)[OBDA_CRYPTO_P256_PK_LEN])pipe->keys.server_pks,
                                  pipe->keys.server_pk_count,
                                  pipe->keys.device_id,
                                  pipe->durable.mqtt_last_ctr,
                                  tv.now != 0u, /* a trusted time or the signed lower bound (section 10.4) */
                                  tv.now};
    obda_mqtt_command_t c;
    memset(&c, 0, sizeof c);
    obda_mqtt_result_t vr = obda_mqtt_verify((const char *)payload, len, &ctx, &pipe->ws.cmd, &c);
    if (out != NULL) {
        out->mqtt_result = vr;
    }

    switch (vr) {
    case OBDA_MQTT_OK:
    case OBDA_MQTT_EXPIRED:
        break;
    case OBDA_MQTT_REPLAY: {
        uint32_t floor_parts = floor_note(pipe, c.issued_at, &tv, now_ms);
        if (floor_parts != 0u) {
            (void)save_durable(pipe, floor_parts);
        }
        int idx = cache_find(pipe, c.cmd_id);
        if (idx >= 0) {
            return mqtt_resend(pipe, idx, ts, out); /* QoS1 redelivery */
        }
        return mqtt_reject(pipe, &c, ts, OBDA_SMS_STATUS_DENIED, OBDA_PIPE_R_REPLAY, out);
    }
    case OBDA_MQTT_WRONG_DEVICE:
        return mqtt_reject(pipe, &c, ts, OBDA_SMS_STATUS_DENIED, OBDA_PIPE_R_WRONG_DEVICE, out);
    case OBDA_MQTT_FORMAT:
    case OBDA_MQTT_BAD_SIGNATURE:
    case OBDA_MQTT_SCHEMA:
    case OBDA_MQTT_INTERNAL:
    default:
        return finish(out, OBDA_PIPE_DROPPED); /* not a verified command: no reply */
    }
    if (c.cmd == NULL) {
        return finish(out, OBDA_PIPE_DROPPED);
    }

    /* New server counter: store it before anything runs (also for EXPIRED), with the floor. */
    pipe->durable.mqtt_last_ctr = c.ctr;
    uint32_t floor_parts = floor_note(pipe, c.issued_at, &tv, now_ms);
    int cached = cache_find(pipe, c.cmd_id);
    bool stored = save_counter(pipe, OBDA_PIPE_SAVE_MQTT | floor_parts, OBDA_PIPE_MAX_KIDS);
    if (cached >= 0) {
        return mqtt_resend(pipe, cached, ts, out); /* idempotent by cmd_id: never run twice */
    }

    obda_sms_status_t status;
    obda_pipe_reason_t reason;
    obda_il_reason_t il = OBDA_IL_ALLOW;
    run_res_t res;
    memset(&res, 0, sizeof res);
    obda_pipe_disposition_t disp = OBDA_PIPE_REJECTED;
    int found = kid_slot(pipe, c.kid, strlen(c.kid));
    if (vr == OBDA_MQTT_EXPIRED) {
        status = OBDA_SMS_STATUS_DENIED;
        reason = OBDA_PIPE_R_EXPIRED;
    } else if (!stored) {
        status = OBDA_SMS_STATUS_ERROR;
        reason = OBDA_PIPE_R_STORAGE;
    } else if (found < 0) {
        status = OBDA_SMS_STATUS_DENIED;
        reason = OBDA_PIPE_R_UNKNOWN_KID;
    } else if (pipe->durable.kids[found].revoked) {
        status = OBDA_SMS_STATUS_DENIED;
        reason = OBDA_PIPE_R_REVOKED;
    } else {
        (void)mqtt_ack(pipe, &c, ts);
        run_req_t rr = {c.cmd, (size_t)found, OBDA_PIPE_CH_MQTT, garage_ack_of(&c), now_ms, tv.trusted};
        run_command(pipe, &rr, &res);
        status = res.status;
        reason = res.reason;
        il = res.il_reason;
        if (res.executed) {
            disp = OBDA_PIPE_EXECUTED;
        }
    }
    fill_outcome(out, status, reason, il);
    reply_ref_t ref = {c.cmd, c.cmd_id, c.ctr, false};
    bool sent = mqtt_result(pipe, &ref, ts, status, reason, il, &res);
    if (out != NULL) {
        out->reply_sent = sent;
    }
    if (stored) {
        cache_put(pipe, &c, status, reason, il);
        (void)save_durable(pipe, OBDA_PIPE_SAVE_CACHE); /* failure: a redelivery gets DENIED/REPLAY instead */
    }
    return finish(out, disp);
}

/* ---- remote-start watchdog ---- */

obda_il_rs_action_t obda_pipe_tick(obda_pipe_t *pipe, bool *executed)
{
    if (executed != NULL) {
        *executed = false;
    }
    if (pipe == NULL || !pipe->ready || !pipe->vol.history.remote_active) {
        return OBDA_IL_RS_IDLE;
    }
    uint64_t now_ms = pipe->cfg.platform.mono_ms(pipe->cfg.platform.user);
    obda_il_vehicle_t vehicle;
    memset(&vehicle, 0, sizeof vehicle); /* zero = unknown: never stops */
    pipe->cfg.platform.vehicle(pipe->cfg.platform.user, &vehicle);
    now_ms = after_vehicle_ms(pipe, now_ms);
    obda_il_rs_action_t action = obda_il_remote_tick(&pipe->vol.history, &vehicle, pipe->cfg.config, now_ms);
    if (action == OBDA_IL_RS_STOP_NOW) {
        const obda_cmd_def_t *stop = obda_cmd_get(OBDA_CMD_ENGINE_STOP);
        obda_cmd_plan_t plan;
        /* The same verified-step checks as a remote ENGINE_STOP. Refused (e.g. no verified
         * action): the session stays open and the next tick tries again. */
        if (obda_cmd_plan_build(stop, pipe->cfg.profile, &vehicle, pipe->cfg.config, now_ms, &plan) == OBDA_IL_ALLOW) {
            obda_pipe_exec_request_t ex = {stop, &plan, OBDA_PIPE_CH_TIMER};
            obda_pipe_exec_result_t er;
            memset(&er, 0, sizeof er);
            pipe->cfg.executor.execute(pipe->cfg.executor.user, &ex, &er);
            (void)obda_il_history_record(&pipe->vol.history, pipe->cfg.config, stop, false, now_ms);
            if (executed != NULL) {
                *executed = true;
            }
        }
    }
    save_volatile(pipe);
    return action;
}

/* ---- profile ---- */

void obda_pipe_set_profile(obda_pipe_t *pipe, const obda_profile_t *profile)
{
    if (pipe != NULL) {
        pipe->cfg.profile = profile;
    }
}

/* ---- store version 2 ---- */

void obda_pipe_kids_from_v2(const obda_pipe_kid_v2_t in[OBDA_PIPE_MAX_KIDS], obda_pipe_kid_t out[OBDA_PIPE_MAX_KIDS])
{
    if (in == NULL || out == NULL) {
        return;
    }
    for (size_t i = 0u; i < OBDA_PIPE_MAX_KIDS; i++) {
        obda_pipe_kid_t *o = &out[i];
        const obda_pipe_kid_v2_t *v = &in[i];
        memset(o, 0, sizeof *o);
        o->used = v->used;
        memcpy(o->kid, v->kid, sizeof o->kid);
        memcpy(o->user_id, v->user_id, sizeof o->user_id);
        o->epoch = v->epoch;
        o->gen = 0u; /* the rows of version 2 were all derived without a generation */
        o->last_ctr = v->last_ctr;
        o->revoked = v->revoked;
        o->role = v->role;
        memcpy(o->sms_to, v->sms_to, sizeof o->sms_to);
    }
}
