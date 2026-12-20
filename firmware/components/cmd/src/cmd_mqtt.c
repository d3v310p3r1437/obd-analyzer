/* SECURITY-REVIEW: MQTT command envelope verification, see obda_mqtt_cmd.h. */
#include "obda_mqtt_cmd.h"

#include <string.h>

#include "cmd_validate.h"
#include "obda_b64url.h"

const char *obda_mqtt_result_name(obda_mqtt_result_t result)
{
    switch (result) {
    case OBDA_MQTT_OK:
        return "OK";
    case OBDA_MQTT_FORMAT:
        return "FORMAT";
    case OBDA_MQTT_BAD_SIGNATURE:
        return "BAD_SIGNATURE";
    case OBDA_MQTT_SCHEMA:
        return "SCHEMA";
    case OBDA_MQTT_WRONG_DEVICE:
        return "WRONG_DEVICE";
    case OBDA_MQTT_REPLAY:
        return "REPLAY";
    case OBDA_MQTT_EXPIRED:
        return "EXPIRED";
    case OBDA_MQTT_INTERNAL:
    default:
        return "INTERNAL";
    }
}

static const char *const k_payload_keys[] = {"cmd",       "cmd_id", "ctr",    "device_id", "expires_at",
                                             "issued_at", "kid",    "params", "v"};

static const obda_json_node_t *member(const obda_json_doc_t *doc, uint32_t obj, const char *key)
{
    uint32_t idx = obda_json_get(doc, obj, key);
    return idx == OBDA_JSON_NONE ? NULL : &doc->nodes[idx];
}

static bool as_string(const obda_json_node_t *n)
{
    return n != NULL && n->type == OBDA_JSON_STRING;
}

static bool as_u32(const obda_json_node_t *n, uint32_t *out)
{
    if (n == NULL || n->type != OBDA_JSON_INT || n->i < 0 || n->i > (int64_t)UINT32_MAX) {
        return false;
    }
    *out = (uint32_t)n->i;
    return true;
}

static bool param_key_ok(const char *k, size_t n)
{
    if (n == 0u || n > 32u) {
        return false;
    }
    for (size_t i = 0u; i < n; i++) {
        char c = k[i];
        if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_')) {
            return false;
        }
    }
    return true;
}

/* The zod schema of packages/protocol mqtt.ts (strict object, exactly these nine keys). */
static bool check_schema(const obda_json_doc_t *doc, uint32_t payload, obda_mqtt_command_t *out)
{
    const obda_json_node_t *p = &doc->nodes[payload];
    if (p->count != sizeof k_payload_keys / sizeof k_payload_keys[0]) {
        return false;
    }
    for (size_t k = 0u; k < sizeof k_payload_keys / sizeof k_payload_keys[0]; k++) {
        if (obda_json_get(doc, payload, k_payload_keys[k]) == OBDA_JSON_NONE) {
            return false;
        }
    }
    const obda_json_node_t *cmd = member(doc, payload, "cmd");
    const obda_json_node_t *cmd_id = member(doc, payload, "cmd_id");
    const obda_json_node_t *device_id = member(doc, payload, "device_id");
    const obda_json_node_t *kid = member(doc, payload, "kid");
    const obda_json_node_t *v = member(doc, payload, "v");
    uint32_t params_idx = obda_json_get(doc, payload, "params");
    const obda_json_node_t *params = &doc->nodes[params_idx];

    if (!as_string(cmd) || !as_string(cmd_id) || !as_string(device_id) || !as_string(kid)) {
        return false;
    }
    out->cmd = obda_cmd_by_name(cmd->str, cmd->str_len);
    if (out->cmd == NULL || !obda_v_is_uuid(cmd_id->str, cmd_id->str_len) ||
        !obda_v_is_id(device_id->str, device_id->str_len) || !obda_v_is_kid(kid->str, kid->str_len)) {
        return false;
    }
    if (!as_u32(member(doc, payload, "ctr"), &out->ctr) ||
        !as_u32(member(doc, payload, "expires_at"), &out->expires_at) ||
        !as_u32(member(doc, payload, "issued_at"), &out->issued_at) || v->type != OBDA_JSON_INT || v->i != 1 ||
        out->expires_at < out->issued_at) {
        return false;
    }
    if (params->type != OBDA_JSON_OBJECT || params->count > OBDA_MQTT_MAX_PARAMS) {
        return false;
    }
    size_t n = 0u;
    for (uint32_t c = params->first_child; c != OBDA_JSON_NONE; c = doc->nodes[c].next) {
        const obda_json_node_t *m = &doc->nodes[c];
        obda_mqtt_param_t *dst = &out->params[n];
        if (!param_key_ok(m->key, m->key_len)) {
            return false;
        }
        dst->key = m->key;
        dst->key_len = m->key_len;
        if (m->type == OBDA_JSON_STRING) {
            dst->type = OBDA_MQTT_PARAM_STRING;
            dst->str = m->str;
            dst->str_len = m->str_len;
        } else if (m->type == OBDA_JSON_INT) {
            dst->type = OBDA_MQTT_PARAM_INT;
            dst->i = m->i;
        } else if (m->type == OBDA_JSON_BOOL) {
            dst->type = OBDA_MQTT_PARAM_BOOL;
            dst->i = m->i;
        } else {
            return false;
        }
        n++;
    }
    out->param_count = n;
    memcpy(out->cmd_id, cmd_id->str, OBDA_MQTT_CMD_ID_LEN);
    out->cmd_id[OBDA_MQTT_CMD_ID_LEN] = '\0';
    memcpy(out->kid, kid->str, kid->str_len);
    out->kid[kid->str_len] = '\0';
    return true;
}

obda_env_result_t obda_env_open(obda_json_doc_t *doc, const char *text, size_t len, char *canonical, size_t cap,
                                const uint8_t (*server_pks)[OBDA_CRYPTO_P256_PK_LEN], size_t server_pk_count,
                                uint32_t *payload)
{
    if (doc == NULL || text == NULL || canonical == NULL || server_pks == NULL || payload == NULL || len == 0u) {
        return OBDA_ENV_FORMAT;
    }
    *payload = OBDA_JSON_NONE;
    if (obda_json_parse(doc, text, len) != OBDA_OK || doc->nodes[0].type != OBDA_JSON_OBJECT ||
        doc->nodes[0].count != 2u) {
        return OBDA_ENV_FORMAT;
    }
    uint32_t body = obda_json_get(doc, 0u, "payload");
    uint32_t sig_idx = obda_json_get(doc, 0u, "sig");
    if (body == OBDA_JSON_NONE || sig_idx == OBDA_JSON_NONE || doc->nodes[body].type != OBDA_JSON_OBJECT ||
        doc->nodes[sig_idx].type != OBDA_JSON_STRING) {
        return OBDA_ENV_FORMAT;
    }
    uint8_t sig[OBDA_CRYPTO_P256_SIG_LEN + 3u]; /* room to notice a too-long signature */
    size_t sig_len = 0u;
    if (obda_b64url_decode(doc->nodes[sig_idx].str, doc->nodes[sig_idx].str_len, sig, sizeof sig, &sig_len) !=
            OBDA_OK ||
        sig_len != OBDA_CRYPTO_P256_SIG_LEN) {
        return OBDA_ENV_FORMAT;
    }
    size_t canon_len = 0u;
    if (obda_json_canonical(doc, body, canonical, cap, &canon_len) != OBDA_OK) {
        return OBDA_ENV_FORMAT;
    }
    for (size_t k = 0u; k < server_pk_count; k++) {
        if (obda_crypto_p256_verify(server_pks[k], (const uint8_t *)canonical, canon_len, sig) == OBDA_OK) {
            *payload = body;
            return OBDA_ENV_OK;
        }
    }
    return OBDA_ENV_BAD_SIGNATURE;
}

obda_mqtt_result_t obda_mqtt_verify(const char *text, size_t len, const obda_mqtt_verify_ctx_t *ctx,
                                    obda_mqtt_workspace_t *ws, obda_mqtt_command_t *out)
{
    if (out == NULL || ws == NULL || ctx == NULL || ctx->server_pks == NULL || ctx->server_pk_count == 0u ||
        ctx->server_pk_count > OBDA_MQTT_MAX_SERVER_KEYS || ctx->device_id == NULL ||
        !obda_v_is_id(ctx->device_id, strlen(ctx->device_id))) {
        return OBDA_MQTT_INTERNAL;
    }
    memset(out, 0, sizeof *out);

    /* Envelope: exactly {"payload": {...}, "sig": "..."}, then the signature against any pinned key. */
    if (text == NULL || len == 0u || len > OBDA_MQTT_MAX_LEN) {
        return OBDA_MQTT_FORMAT;
    }
    obda_json_doc_t doc = {ws->nodes, OBDA_MQTT_MAX_NODES, 0u, ws->strbuf, sizeof ws->strbuf, 0u,
                           OBDA_MQTT_MAX_DEPTH};
    uint32_t payload = OBDA_JSON_NONE;
    switch (obda_env_open(&doc, text, len, ws->canonical, sizeof ws->canonical, ctx->server_pks,
                          ctx->server_pk_count, &payload)) {
    case OBDA_ENV_OK:
        break;
    case OBDA_ENV_BAD_SIGNATURE:
        return OBDA_MQTT_BAD_SIGNATURE;
    case OBDA_ENV_FORMAT:
    default:
        return OBDA_MQTT_FORMAT;
    }

    /* Schema, then device, counter and expiry. */
    if (!check_schema(&doc, payload, out)) {
        memset(out, 0, sizeof *out);
        return OBDA_MQTT_SCHEMA;
    }
    const obda_json_node_t *device_id = member(&doc, payload, "device_id");
    if (device_id->str_len != strlen(ctx->device_id) ||
        memcmp(device_id->str, ctx->device_id, device_id->str_len) != 0) {
        return OBDA_MQTT_WRONG_DEVICE;
    }
    if (out->ctr <= ctx->last_ctr) {
        return OBDA_MQTT_REPLAY;
    }
    if (ctx->clock_trusted && ctx->now > out->expires_at) {
        return OBDA_MQTT_EXPIRED;
    }
    return OBDA_MQTT_OK;
}
