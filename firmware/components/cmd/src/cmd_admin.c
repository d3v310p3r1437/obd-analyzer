/* SECURITY-REVIEW: kid table sync message verification, see obda_admin.h. */
#include "obda_admin.h"

#include <stdio.h>
#include <string.h>

#include "cmd_validate.h"

const char *obda_admin_result_name(obda_admin_result_t result)
{
    switch (result) {
    case OBDA_ADMIN_OK:
        return "OK";
    case OBDA_ADMIN_FORMAT:
        return "FORMAT";
    case OBDA_ADMIN_BAD_SIGNATURE:
        return "BAD_SIGNATURE";
    case OBDA_ADMIN_SCHEMA:
        return "SCHEMA";
    case OBDA_ADMIN_WRONG_DEVICE:
        return "WRONG_DEVICE";
    case OBDA_ADMIN_STALE:
        return "STALE";
    case OBDA_ADMIN_CURRENT:
        return "CURRENT";
    case OBDA_ADMIN_EXPIRED:
        return "EXPIRED";
    case OBDA_ADMIN_INTERNAL:
    default:
        return "INTERNAL";
    }
}

const char *obda_admin_ack_name(obda_admin_ack_t ack)
{
    switch (ack) {
    case OBDA_ADMIN_ACK_APPLIED:
        return "APPLIED";
    case OBDA_ADMIN_ACK_CURRENT:
        return "CURRENT";
    case OBDA_ADMIN_ACK_STALE:
        return "STALE";
    case OBDA_ADMIN_ACK_REJECTED:
        return "REJECTED";
    case OBDA_ADMIN_ACK_NONE:
    default:
        return "";
    }
}

const char *obda_admin_reason_name(obda_admin_reason_t reason)
{
    switch (reason) {
    case OBDA_ADMIN_R_WRONG_DEVICE:
        return "WRONG_DEVICE";
    case OBDA_ADMIN_R_EXPIRED:
        return "EXPIRED";
    case OBDA_ADMIN_R_UNREVOKE:
        return "UNREVOKE";
    case OBDA_ADMIN_R_KID_CHANGED:
        return "KID_CHANGED";
    case OBDA_ADMIN_R_STORAGE:
        return "STORAGE";
    case OBDA_ADMIN_R_NONE:
    default:
        return "";
    }
}

obda_err_t obda_admin_ack_json(obda_admin_ack_t ack, obda_admin_reason_t reason, uint32_t table_ver, uint32_t cur_ver,
                               uint32_t ts, char *out, size_t cap, size_t *out_len)
{
    if (out == NULL || out_len == NULL || cap == 0u) {
        return OBDA_ERR_INVALID_ARG;
    }
    out[0] = '\0';
    *out_len = 0u;
    bool rejected = ack == OBDA_ADMIN_ACK_REJECTED;
    if (ack == OBDA_ADMIN_ACK_NONE || ack > OBDA_ADMIN_ACK_REJECTED || reason > OBDA_ADMIN_R_STORAGE ||
        rejected != (reason != OBDA_ADMIN_R_NONE)) {
        return OBDA_ERR_INVALID_ARG;
    }
    /* Status and reason are fixed upper-case words: nothing needs escaping. %lu: newlib-nano has it. */
    int n = rejected ? snprintf(out, cap,
                                "{\"cur_ver\":%lu,\"reason\":\"%s\",\"status\":\"%s\",\"table_ver\":%lu,\"ts\":%lu,"
                                "\"type\":\"kid_table\",\"v\":1}",
                                (unsigned long)cur_ver, obda_admin_reason_name(reason), obda_admin_ack_name(ack),
                                (unsigned long)table_ver, (unsigned long)ts)
                     : snprintf(out, cap,
                                "{\"cur_ver\":%lu,\"status\":\"%s\",\"table_ver\":%lu,\"ts\":%lu,"
                                "\"type\":\"kid_table\",\"v\":1}",
                                (unsigned long)cur_ver, obda_admin_ack_name(ack), (unsigned long)table_ver,
                                (unsigned long)ts);
    if (n < 0 || (size_t)n >= cap) {
        out[0] = '\0';
        return OBDA_ERR_INVALID_ARG;
    }
    *out_len = (size_t)n;
    return OBDA_OK;
}

static const char *const k_payload_keys[] = {"device_id", "expires_at", "issued_at", "kids",
                                             "table_ver", "type",       "v"};
static const char *const k_entry_keys[] = {"epoch", "kid", "revoked", "role", "user_id"};

static const obda_json_node_t *member(const obda_json_doc_t *doc, uint32_t obj, const char *key)
{
    uint32_t idx = obda_json_get(doc, obj, key);
    return idx == OBDA_JSON_NONE ? NULL : &doc->nodes[idx];
}

static bool as_u32(const obda_json_node_t *n, uint32_t *out)
{
    if (n == NULL || n->type != OBDA_JSON_INT || n->i < 0 || n->i > (int64_t)UINT32_MAX) {
        return false;
    }
    *out = (uint32_t)n->i;
    return true;
}

static bool str_is(const obda_json_node_t *n, const char *s)
{
    return n != NULL && n->type == OBDA_JSON_STRING && n->str_len == strlen(s) && memcmp(n->str, s, n->str_len) == 0;
}

/* ^\+[1-9][0-9]{6,14}$ */
static bool is_e164(const char *s, size_t n)
{
    if (n < 8u || n > OBDA_ADMIN_PHONE_MAX || s[0] != '+' || s[1] < '1' || s[1] > '9') {
        return false;
    }
    for (size_t i = 2u; i < n; i++) {
        if (s[i] < '0' || s[i] > '9') {
            return false;
        }
    }
    return true;
}

static bool parse_role(const obda_json_node_t *n, uint8_t *out)
{
    if (str_is(n, "viewer")) {
        *out = OBDA_ADMIN_ROLE_VIEWER;
    } else if (str_is(n, "driver")) {
        *out = OBDA_ADMIN_ROLE_DRIVER;
    } else if (str_is(n, "owner")) {
        *out = OBDA_ADMIN_ROLE_OWNER;
    } else {
        return false;
    }
    return true;
}

/* An optional u32 that is absent when 0: absent -> 0; present -> 1..UINT32_MAX, anything else fails. */
static bool optional_positive_u32(const obda_json_node_t *n, uint32_t *out)
{
    *out = 0u;
    if (n == NULL) {
        return true;
    }
    return as_u32(n, out) && *out != 0u;
}

/* One kids[] element: exactly the five keys, plus any of sms_to, gen and ctr_floor. */
static bool check_entry(const obda_json_doc_t *doc, uint32_t idx, obda_admin_kid_t *dst)
{
    const obda_json_node_t *e = &doc->nodes[idx];
    if (e->type != OBDA_JSON_OBJECT) {
        return false;
    }
    for (size_t k = 0u; k < sizeof k_entry_keys / sizeof k_entry_keys[0]; k++) {
        if (obda_json_get(doc, idx, k_entry_keys[k]) == OBDA_JSON_NONE) {
            return false;
        }
    }
    const obda_json_node_t *sms_to = member(doc, idx, "sms_to");
    const obda_json_node_t *gen = member(doc, idx, "gen");
    const obda_json_node_t *ctr_floor = member(doc, idx, "ctr_floor");
    size_t expected = sizeof k_entry_keys / sizeof k_entry_keys[0] + (sms_to != NULL ? 1u : 0u) +
                      (gen != NULL ? 1u : 0u) + (ctr_floor != NULL ? 1u : 0u);
    if (e->count != expected) {
        return false; /* an unknown key */
    }
    if (!optional_positive_u32(gen, &dst->gen) || !optional_positive_u32(ctr_floor, &dst->ctr_floor)) {
        return false;
    }
    const obda_json_node_t *kid = member(doc, idx, "kid");
    const obda_json_node_t *user_id = member(doc, idx, "user_id");
    const obda_json_node_t *revoked = member(doc, idx, "revoked");
    if (kid->type != OBDA_JSON_STRING || !obda_v_is_kid(kid->str, kid->str_len) || user_id->type != OBDA_JSON_STRING ||
        !obda_v_is_id(user_id->str, user_id->str_len) || revoked->type != OBDA_JSON_BOOL ||
        !as_u32(member(doc, idx, "epoch"), &dst->epoch) || !parse_role(member(doc, idx, "role"), &dst->role)) {
        return false;
    }
    if (sms_to != NULL && (sms_to->type != OBDA_JSON_STRING || !is_e164(sms_to->str, sms_to->str_len))) {
        return false;
    }
    memcpy(dst->kid, kid->str, kid->str_len);
    dst->kid[kid->str_len] = '\0';
    memcpy(dst->user_id, user_id->str, user_id->str_len);
    dst->user_id[user_id->str_len] = '\0';
    dst->revoked = revoked->i != 0;
    if (sms_to != NULL) {
        memcpy(dst->sms_to, sms_to->str, sms_to->str_len);
        dst->sms_to[sms_to->str_len] = '\0';
    }
    return true;
}

/* The zod schema of packages/protocol kid-table.ts (strict objects, exactly these keys). */
static bool check_schema(const obda_json_doc_t *doc, uint32_t payload, obda_admin_table_t *out)
{
    const obda_json_node_t *p = &doc->nodes[payload];
    const obda_json_node_t *mqtt_floor = member(doc, payload, "mqtt_ctr_floor");
    if (p->count != sizeof k_payload_keys / sizeof k_payload_keys[0] + (mqtt_floor != NULL ? 1u : 0u) ||
        !optional_positive_u32(mqtt_floor, &out->mqtt_ctr_floor)) {
        return false;
    }
    for (size_t k = 0u; k < sizeof k_payload_keys / sizeof k_payload_keys[0]; k++) {
        if (obda_json_get(doc, payload, k_payload_keys[k]) == OBDA_JSON_NONE) {
            return false;
        }
    }
    const obda_json_node_t *device_id = member(doc, payload, "device_id");
    const obda_json_node_t *v = member(doc, payload, "v");
    uint32_t kids_idx = obda_json_get(doc, payload, "kids");
    const obda_json_node_t *kids = &doc->nodes[kids_idx];
    if (!str_is(member(doc, payload, "type"), "kid_table") || v->type != OBDA_JSON_INT || v->i != 1 ||
        device_id->type != OBDA_JSON_STRING || !obda_v_is_id(device_id->str, device_id->str_len) ||
        !as_u32(member(doc, payload, "table_ver"), &out->table_ver) || out->table_ver == 0u ||
        !as_u32(member(doc, payload, "issued_at"), &out->issued_at) ||
        !as_u32(member(doc, payload, "expires_at"), &out->expires_at) || out->expires_at < out->issued_at) {
        return false;
    }
    if (kids->type != OBDA_JSON_ARRAY || kids->count > OBDA_ADMIN_MAX_KIDS) {
        return false;
    }
    size_t n = 0u;
    for (uint32_t c = kids->first_child; c != OBDA_JSON_NONE; c = doc->nodes[c].next) {
        if (n >= OBDA_ADMIN_MAX_KIDS || !check_entry(doc, c, &out->kids[n])) {
            return false;
        }
        for (size_t j = 0u; j < n; j++) {
            if (strcmp(out->kids[j].kid, out->kids[n].kid) == 0) {
                return false; /* one kid, one entry */
            }
        }
        n++;
    }
    out->kid_count = n;
    return true;
}

obda_admin_result_t obda_admin_verify(const char *text, size_t len, const obda_admin_verify_ctx_t *ctx,
                                      obda_admin_workspace_t *ws, obda_admin_table_t *out)
{
    if (out == NULL || ws == NULL || ctx == NULL || ctx->server_pks == NULL || ctx->server_pk_count == 0u ||
        ctx->server_pk_count > OBDA_MQTT_MAX_SERVER_KEYS || ctx->device_id == NULL ||
        !obda_v_is_id(ctx->device_id, strlen(ctx->device_id))) {
        return OBDA_ADMIN_INTERNAL;
    }
    memset(out, 0, sizeof *out);
    if (text == NULL || len == 0u || len > OBDA_MQTT_MAX_LEN) {
        return OBDA_ADMIN_FORMAT;
    }
    obda_json_doc_t doc = {ws->nodes, OBDA_ADMIN_MAX_NODES, 0u, ws->strbuf, sizeof ws->strbuf, 0u,
                           OBDA_MQTT_MAX_DEPTH};
    uint32_t payload = OBDA_JSON_NONE;
    switch (obda_env_open(&doc, text, len, ws->canonical, sizeof ws->canonical, ctx->server_pks,
                          ctx->server_pk_count, &payload)) {
    case OBDA_ENV_OK:
        break;
    case OBDA_ENV_BAD_SIGNATURE:
        return OBDA_ADMIN_BAD_SIGNATURE;
    case OBDA_ENV_FORMAT:
    default:
        return OBDA_ADMIN_FORMAT;
    }

    if (!check_schema(&doc, payload, out)) {
        memset(out, 0, sizeof *out);
        return OBDA_ADMIN_SCHEMA;
    }
    const obda_json_node_t *device_id = member(&doc, payload, "device_id");
    if (device_id->str_len != strlen(ctx->device_id) ||
        memcmp(device_id->str, ctx->device_id, device_id->str_len) != 0) {
        return OBDA_ADMIN_WRONG_DEVICE;
    }
    if (out->table_ver < ctx->current_ver) {
        return OBDA_ADMIN_STALE;
    }
    if (out->table_ver == ctx->current_ver) {
        return OBDA_ADMIN_CURRENT;
    }
    if (ctx->clock_trusted && ctx->now > out->expires_at) {
        return OBDA_ADMIN_EXPIRED;
    }
    return OBDA_ADMIN_OK;
}
