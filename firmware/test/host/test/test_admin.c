/*
 * Kid table sync messages (admin topic) against docs/specs/test-vectors/kid-table-v1.json.
 *
 * Every vector runs through the firmware's own ECDSA P-256 verifier (mbedTLS) with the same check
 * order and outcome names as packages/protocol verifyKidTable, and the ack bytes are compared with
 * the file's "acks" (the backend parses the same bytes). Command-protocol.md section 9 (proposal).
 */
#include <stdio.h>
#include <string.h>

#include "obda_admin.h"
#include "obda_b64url.h"
#include "obda_mqtt_cmd.h"
#include "p256_sign_testonly.h"
#include "unity.h"
#include "vectors.h"

void setUp(void) {}
void tearDown(void) {}

static vec_file_t g_v;
static vec_file_t g_mqtt;
static uint8_t g_pks[2][OBDA_CRYPTO_P256_PK_LEN]; /* [0] server key, [1] the other test key */
static uint8_t g_sk[32];
static obda_admin_workspace_t g_ws;
static obda_mqtt_workspace_t g_mws;
static char g_text[4096];

static void load(void)
{
    vec_load(&g_v, "kid-table-v1.json");
    vec_load(&g_mqtt, "mqtt-v1.json"); /* the same test server key; its secret signs extra tables */
    TEST_ASSERT_EQUAL_UINT(OBDA_CRYPTO_P256_PK_LEN,
                           vec_hex(&g_v, 0u, "server_pk_hex", g_pks[0], OBDA_CRYPTO_P256_PK_LEN));
    TEST_ASSERT_EQUAL_UINT(OBDA_CRYPTO_P256_PK_LEN,
                           vec_hex(&g_v, 0u, "other_pk_hex", g_pks[1], OBDA_CRYPTO_P256_PK_LEN));
    uint8_t mqtt_pk[OBDA_CRYPTO_P256_PK_LEN];
    TEST_ASSERT_EQUAL_UINT(OBDA_CRYPTO_P256_PK_LEN,
                           vec_hex(&g_mqtt, 0u, "server_pk_hex", mqtt_pk, OBDA_CRYPTO_P256_PK_LEN));
    TEST_ASSERT_EQUAL_MEMORY(g_pks[0], mqtt_pk, OBDA_CRYPTO_P256_PK_LEN);
    TEST_ASSERT_EQUAL_UINT(32u, vec_hex(&g_mqtt, 0u, "server_sk_hex", g_sk, 32u));
    TEST_ASSERT_EQUAL_UINT(OBDA_ADMIN_MAX_KIDS, (unsigned)vec_int(&g_v, 0u, "max_entries"));
    TEST_ASSERT_EQUAL_UINT(OBDA_MQTT_MAX_LEN, (unsigned)vec_int(&g_v, 0u, "max_envelope_bytes"));
}

static void unload(void)
{
    vec_free(&g_v);
    vec_free(&g_mqtt);
}

static obda_admin_verify_ctx_t ctx_for(const char *device_id, uint32_t cur_ver, bool trusted, uint32_t now)
{
    obda_admin_verify_ctx_t ctx = {(const uint8_t(*)[OBDA_CRYPTO_P256_PK_LEN])g_pks, 1u, device_id, cur_ver, trusted,
                                   now};
    return ctx;
}

static obda_admin_result_t run(const char *text, size_t len, const obda_admin_verify_ctx_t *ctx,
                               obda_admin_table_t *out)
{
    return obda_admin_verify(text, len, ctx, &g_ws, out);
}

/* The JSON text of node idx without the file's indentation (whitespace outside strings dropped). */
static size_t compact(uint32_t idx)
{
    const obda_json_node_t *n = &g_v.doc.nodes[idx];
    const char *src = &g_v.text[n->src_off];
    size_t k = 0u;
    bool in_str = false;
    for (size_t i = 0u; i < n->src_len; i++) {
        char ch = src[i];
        if (in_str) {
            g_text[k++] = ch;
            if (ch == '\\') {
                g_text[k++] = src[++i];
            } else if (ch == '"') {
                in_str = false;
            }
        } else if (ch != ' ' && ch != '\n' && ch != '\r' && ch != '\t') {
            in_str = ch == '"';
            g_text[k++] = ch;
        }
        TEST_ASSERT_TRUE(k + 2u < sizeof g_text);
    }
    g_text[k] = '\0';
    return k;
}

/* Signs canonical payload text with the test server key and wraps it. */
static size_t sign_envelope(const char *payload)
{
    uint8_t sig[64];
    char sig_text[90];
    TEST_ASSERT_EQUAL_INT(1, test_p256_sign(g_sk, (const uint8_t *)payload, strlen(payload), sig));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_b64url_encode(sig, sizeof sig, sig_text, sizeof sig_text, NULL));
    int n = snprintf(g_text, sizeof g_text, "{\"sig\":\"%s\",\"payload\":%s}", sig_text, payload);
    TEST_ASSERT_TRUE(n > 0 && (size_t)n < sizeof g_text);
    return (size_t)n;
}

static const char *role_name(uint8_t role)
{
    return role == OBDA_ADMIN_ROLE_OWNER    ? "owner"
           : role == OBDA_ADMIN_ROLE_DRIVER ? "driver"
           : role == OBDA_ADMIN_ROLE_VIEWER ? "viewer"
                                            : "?";
}

/* An optional u32 of the vectors (absent = 0, as the device reads it). */
static uint32_t opt_u32(uint32_t obj, const char *key)
{
    return obda_json_get(&g_v.doc, obj, key) == OBDA_JSON_NONE ? 0u : (uint32_t)vec_int(&g_v, obj, key);
}

static void test_signed_vectors_verify_and_parse(void)
{
    load();
    uint32_t list = vec_get(&g_v, 0u, "vectors");
    unsigned seen = 0;
    for (uint32_t c = g_v.doc.nodes[list].first_child; c != OBDA_JSON_NONE; c = g_v.doc.nodes[c].next) {
        vec_cstr(&g_v, c, "envelope", g_text, sizeof g_text); /* the exact bytes as sent */
        uint32_t payload = vec_get(&g_v, c, "payload");
        char device_id[65];
        vec_cstr(&g_v, payload, "device_id", device_id, sizeof device_id);
        obda_admin_verify_ctx_t ctx = ctx_for(device_id, 0u, false, 0u);
        obda_admin_table_t t;
        TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_OK, run(g_text, strlen(g_text), &ctx, &t));
        TEST_ASSERT_EQUAL_UINT32((uint32_t)vec_int(&g_v, payload, "table_ver"), t.table_ver);
        TEST_ASSERT_EQUAL_UINT32((uint32_t)vec_int(&g_v, payload, "issued_at"), t.issued_at);
        TEST_ASSERT_EQUAL_UINT32((uint32_t)vec_int(&g_v, payload, "expires_at"), t.expires_at);
        TEST_ASSERT_EQUAL_UINT32(opt_u32(payload, "mqtt_ctr_floor"), t.mqtt_ctr_floor);
        uint32_t kids = vec_get(&g_v, payload, "kids");
        TEST_ASSERT_EQUAL_UINT(g_v.doc.nodes[kids].count, t.kid_count);
        size_t i = 0u;
        for (uint32_t e = g_v.doc.nodes[kids].first_child; e != OBDA_JSON_NONE; e = g_v.doc.nodes[e].next, i++) {
            char s[65];
            vec_cstr(&g_v, e, "kid", s, sizeof s);
            TEST_ASSERT_EQUAL_STRING(s, t.kids[i].kid);
            vec_cstr(&g_v, e, "user_id", s, sizeof s);
            TEST_ASSERT_EQUAL_STRING(s, t.kids[i].user_id);
            vec_cstr(&g_v, e, "role", s, sizeof s);
            TEST_ASSERT_EQUAL_STRING(s, role_name(t.kids[i].role));
            TEST_ASSERT_EQUAL_UINT32((uint32_t)vec_int(&g_v, e, "epoch"), t.kids[i].epoch);
            TEST_ASSERT_EQUAL_UINT32(opt_u32(e, "gen"), t.kids[i].gen);
            TEST_ASSERT_EQUAL_UINT32(opt_u32(e, "ctr_floor"), t.kids[i].ctr_floor);
            TEST_ASSERT_EQUAL_INT(vec_bool(&g_v, e, "revoked"), t.kids[i].revoked);
            if (obda_json_get(&g_v.doc, e, "sms_to") != OBDA_JSON_NONE) {
                vec_cstr(&g_v, e, "sms_to", s, sizeof s);
                TEST_ASSERT_EQUAL_STRING(s, t.kids[i].sms_to);
            } else {
                TEST_ASSERT_EQUAL_STRING("", t.kids[i].sms_to);
            }
        }
        /* The canonical bytes the server signed are what the device recomputes. */
        char canonical[OBDA_MQTT_MAX_LEN];
        vec_cstr(&g_v, c, "canonical", canonical, sizeof canonical);
        TEST_ASSERT_EQUAL_STRING(canonical, g_ws.canonical);
        seen++;
    }
    TEST_ASSERT_EQUAL_UINT(8u, seen);
    unload();
}

static void test_negative_vectors(void)
{
    load();
    uint32_t list = vec_get(&g_v, 0u, "negative_vectors");
    unsigned seen = 0;
    for (uint32_t c = g_v.doc.nodes[list].first_child; c != OBDA_JSON_NONE; c = g_v.doc.nodes[c].next) {
        size_t name_len;
        size_t expect_len;
        const char *name = vec_str(&g_v, c, "name", &name_len);
        const char *expect = vec_str(&g_v, c, "expect", &expect_len);
        uint32_t cx = vec_get(&g_v, c, "context");
        char device_id[65];
        vec_cstr(&g_v, cx, "device_id", device_id, sizeof device_id);
        obda_admin_verify_ctx_t ctx = ctx_for(device_id, (uint32_t)vec_int(&g_v, cx, "cur_ver"),
                                              vec_bool(&g_v, cx, "clock_trusted"), (uint32_t)vec_int(&g_v, cx, "now"));
        char message[128];
        snprintf(message, sizeof message, "%.*s", (int)name_len, name);
        size_t len = compact(vec_get(&g_v, c, "envelope"));
        obda_admin_table_t t;
        obda_admin_result_t r = run(g_text, len, &ctx, &t);
        const char *got = obda_admin_result_name(r);
        TEST_ASSERT_EQUAL_UINT_MESSAGE(expect_len, strlen(got), message);
        TEST_ASSERT_EQUAL_MEMORY_MESSAGE(expect, got, expect_len, message);
        if (r == OBDA_ADMIN_FORMAT || r == OBDA_ADMIN_BAD_SIGNATURE || r == OBDA_ADMIN_SCHEMA) {
            TEST_ASSERT_EQUAL_UINT_MESSAGE(0u, t.table_ver, message); /* nothing to act on */
            TEST_ASSERT_EQUAL_UINT_MESSAGE(0u, t.kid_count, message);
        } else {
            TEST_ASSERT_TRUE_MESSAGE(t.table_ver != 0u, message); /* the ack names the version */
        }
        seen++;
    }
    TEST_ASSERT_EQUAL_UINT(44u, seen);
    unload();
}

static void test_kid_table_is_not_a_command(void)
{
    load();
    uint32_t as_command = vec_get(&g_v, 0u, "as_command");
    size_t expect_len;
    const char *expect = vec_str(&g_v, as_command, "expect", &expect_len);
    uint32_t cx = vec_get(&g_v, as_command, "context");
    obda_mqtt_verify_ctx_t ctx = {(const uint8_t(*)[OBDA_CRYPTO_P256_PK_LEN])g_pks, 1u, "OBDA0000000001",
                                  (uint32_t)vec_int(&g_v, cx, "last_ctr"), vec_bool(&g_v, cx, "clock_trusted"),
                                  (uint32_t)vec_int(&g_v, cx, "now")};
    size_t len = compact(vec_get(&g_v, as_command, "envelope"));
    obda_mqtt_command_t cmd;
    const char *got = obda_mqtt_result_name(obda_mqtt_verify(g_text, len, &ctx, &g_mws, &cmd));
    TEST_ASSERT_EQUAL_UINT(expect_len, strlen(got));
    TEST_ASSERT_EQUAL_MEMORY(expect, got, expect_len);
    TEST_ASSERT_NULL(cmd.cmd);
    unload();
}

static void test_acks_match_the_golden_bytes(void)
{
    load();
    static const char *const statuses[] = {"", "APPLIED", "CURRENT", "STALE", "REJECTED"};
    static const char *const reasons[] = {"", "WRONG_DEVICE", "EXPIRED", "UNREVOKE", "KID_CHANGED", "STORAGE"};
    uint32_t list = vec_get(&g_v, 0u, "acks");
    unsigned seen = 0;
    for (uint32_t c = g_v.doc.nodes[list].first_child; c != OBDA_JSON_NONE; c = g_v.doc.nodes[c].next) {
        uint32_t f = vec_get(&g_v, c, "fields");
        char status[16];
        char reason[16] = "";
        vec_cstr(&g_v, f, "status", status, sizeof status);
        if (obda_json_get(&g_v.doc, f, "reason") != OBDA_JSON_NONE) {
            vec_cstr(&g_v, f, "reason", reason, sizeof reason);
        }
        obda_admin_ack_t ack = OBDA_ADMIN_ACK_NONE;
        obda_admin_reason_t why = OBDA_ADMIN_R_NONE;
        for (int i = 1; i < 5; i++) {
            if (strcmp(status, statuses[i]) == 0) {
                ack = (obda_admin_ack_t)i;
            }
        }
        for (int i = 1; i < 6; i++) {
            if (strcmp(reason, reasons[i]) == 0) {
                why = (obda_admin_reason_t)i;
            }
        }
        TEST_ASSERT_TRUE(ack != OBDA_ADMIN_ACK_NONE);
        TEST_ASSERT_EQUAL_STRING(status, obda_admin_ack_name(ack));
        TEST_ASSERT_EQUAL_STRING(reason, obda_admin_reason_name(why));
        char json[OBDA_ADMIN_ACK_MAX];
        char expected[OBDA_ADMIN_ACK_MAX];
        size_t len = 0u;
        TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_admin_ack_json(ack, why, (uint32_t)vec_int(&g_v, f, "table_ver"),
                                                           (uint32_t)vec_int(&g_v, f, "cur_ver"),
                                                           (uint32_t)vec_int(&g_v, f, "ts"), json, sizeof json, &len));
        vec_cstr(&g_v, c, "json", expected, sizeof expected);
        TEST_ASSERT_EQUAL_STRING(expected, json);
        TEST_ASSERT_EQUAL_UINT(strlen(expected), len);
        seen++;
    }
    TEST_ASSERT_EQUAL_UINT(8u, seen);
    unload();
}

static void test_ack_json_rejects_bad_arguments(void)
{
    char json[OBDA_ADMIN_ACK_MAX];
    size_t len = 99u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG,
                          obda_admin_ack_json(OBDA_ADMIN_ACK_NONE, OBDA_ADMIN_R_NONE, 1u, 1u, 0u, json, sizeof json, &len));
    TEST_ASSERT_EQUAL_UINT(0u, len);
    TEST_ASSERT_EQUAL_STRING("", json);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_admin_ack_json(OBDA_ADMIN_ACK_REJECTED, OBDA_ADMIN_R_NONE, 1u,
                                                                    1u, 0u, json, sizeof json, &len));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_admin_ack_json(OBDA_ADMIN_ACK_APPLIED, OBDA_ADMIN_R_STORAGE, 1u,
                                                                    1u, 0u, json, sizeof json, &len));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG,
                          obda_admin_ack_json(OBDA_ADMIN_ACK_APPLIED, OBDA_ADMIN_R_NONE, 1u, 1u, 0u, json, 20u, &len));
    TEST_ASSERT_EQUAL_STRING("", json);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG,
                          obda_admin_ack_json(OBDA_ADMIN_ACK_APPLIED, OBDA_ADMIN_R_NONE, 1u, 1u, 0u, NULL, 9u, &len));
    /* The largest ack fits the limit. */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_admin_ack_json(OBDA_ADMIN_ACK_REJECTED, OBDA_ADMIN_R_WRONG_DEVICE, UINT32_MAX,
                                                       UINT32_MAX, UINT32_MAX, json, sizeof json, &len));
    TEST_ASSERT_TRUE(len < OBDA_ADMIN_ACK_MAX);
}

static void test_key_rotation_two_pinned_keys(void)
{
    load();
    uint32_t list = vec_get(&g_v, 0u, "vectors");
    vec_cstr(&g_v, g_v.doc.nodes[list].first_child, "envelope", g_text, sizeof g_text);
    size_t len = strlen(g_text);
    uint8_t pks[2][OBDA_CRYPTO_P256_PK_LEN];
    memcpy(pks[0], g_pks[1], OBDA_CRYPTO_P256_PK_LEN); /* other key first */
    memcpy(pks[1], g_pks[0], OBDA_CRYPTO_P256_PK_LEN);
    obda_admin_verify_ctx_t ctx = {(const uint8_t(*)[OBDA_CRYPTO_P256_PK_LEN])pks, 2u, "OBDA0000000001", 0u, false, 0u};
    obda_admin_table_t t;
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_OK, run(g_text, len, &ctx, &t));
    ctx.server_pk_count = 1u; /* only the other key */
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_BAD_SIGNATURE, run(g_text, len, &ctx, &t));
    ctx.server_pk_count = 3u;
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_INTERNAL, run(g_text, len, &ctx, &t));
    ctx.server_pk_count = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_INTERNAL, run(g_text, len, &ctx, &t));
    unload();
}

#define ENTRY(kid, extra) "{\"epoch\":1,\"kid\":\"" kid "\",\"revoked\":false,\"role\":\"owner\"" extra ",\"user_id\":\"u_1\"}"
#define TABLE(kids)                                                                                                    \
    "{\"device_id\":\"OBDA0000000001\",\"expires_at\":20,\"issued_at\":10,\"kids\":[" kids "],\"table_ver\":5,"        \
    "\"type\":\"kid_table\",\"v\":1}"

static void test_schema_rules_on_signed_tables(void)
{
    load();
    obda_admin_verify_ctx_t ctx = ctx_for("OBDA0000000001", 0u, false, 0u);
    obda_admin_table_t t;
    size_t len = sign_envelope(TABLE(ENTRY("a", "")));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_OK, run(g_text, len, &ctx, &t));
    /* sms_to: E.164 lengths 8 and 16 are the edges. */
    len = sign_envelope(TABLE(ENTRY("a", ",\"sms_to\":\"+1234567\"")));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_OK, run(g_text, len, &ctx, &t));
    TEST_ASSERT_EQUAL_STRING("+1234567", t.kids[0].sms_to);
    len = sign_envelope(TABLE(ENTRY("a", ",\"sms_to\":\"+123456789012345\"")));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_OK, run(g_text, len, &ctx, &t));
    len = sign_envelope(TABLE(ENTRY("a", ",\"sms_to\":\"+123456\"")));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_SCHEMA, run(g_text, len, &ctx, &t));
    len = sign_envelope(TABLE(ENTRY("a", ",\"sms_to\":\"+1234567890123456\"")));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_SCHEMA, run(g_text, len, &ctx, &t));
    len = sign_envelope(TABLE(ENTRY("a", ",\"sms_to\":\"+0234567\"")));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_SCHEMA, run(g_text, len, &ctx, &t));
    len = sign_envelope(TABLE(ENTRY("a", ",\"sms_to\":null")));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_SCHEMA, run(g_text, len, &ctx, &t));
    /* Kid charset, an epoch past u32, a negative epoch, a string role. */
    len = sign_envelope(TABLE(ENTRY("A", "")));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_SCHEMA, run(g_text, len, &ctx, &t));
    len = sign_envelope(TABLE("{\"epoch\":4294967296,\"kid\":\"a\",\"revoked\":false,\"role\":\"owner\",\"user_id\":\"u\"}"));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_SCHEMA, run(g_text, len, &ctx, &t));
    len = sign_envelope(TABLE("{\"epoch\":-1,\"kid\":\"a\",\"revoked\":false,\"role\":\"owner\",\"user_id\":\"u\"}"));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_SCHEMA, run(g_text, len, &ctx, &t));
    len = sign_envelope(TABLE("{\"epoch\":1,\"kid\":\"a\",\"revoked\":false,\"role\":3,\"user_id\":\"u\"}"));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_SCHEMA, run(g_text, len, &ctx, &t));
    /* A kids entry that is not an object. */
    len = sign_envelope(TABLE("1"));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_SCHEMA, run(g_text, len, &ctx, &t));
    unload();
}

static void test_envelope_format_and_limits(void)
{
    load();
    obda_admin_verify_ctx_t ctx = ctx_for("OBDA0000000001", 0u, false, 0u);
    obda_admin_table_t t;
    size_t len = sign_envelope(TABLE(ENTRY("a", "")));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_OK, run(g_text, len, &ctx, &t));
    /* Over the device size limit. */
    char big[OBDA_MQTT_MAX_LEN + 2u];
    memset(big, ' ', sizeof big);
    memcpy(big, g_text, len);
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_OK, run(big, OBDA_MQTT_MAX_LEN, &ctx, &t));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_FORMAT, run(big, OBDA_MQTT_MAX_LEN + 1u, &ctx, &t));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_FORMAT, run("[]", 2u, &ctx, &t));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_FORMAT, run("", 0u, &ctx, &t));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_FORMAT, run(NULL, 0u, &ctx, &t));
    /* Deeper than the device nesting limit. */
    len = sign_envelope(TABLE("[[1]]"));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_FORMAT, run(g_text, len, &ctx, &t));
    /* Bad arguments. */
    len = sign_envelope(TABLE(ENTRY("a", "")));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_INTERNAL, obda_admin_verify(g_text, len, &ctx, NULL, &t));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_INTERNAL, obda_admin_verify(g_text, len, &ctx, &g_ws, NULL));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_INTERNAL, obda_admin_verify(g_text, len, NULL, &g_ws, &t));
    ctx.device_id = "a|b";
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_INTERNAL, run(g_text, len, &ctx, &t));
    TEST_ASSERT_EQUAL_STRING("INTERNAL", obda_admin_result_name(OBDA_ADMIN_INTERNAL));
    unload();
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_signed_vectors_verify_and_parse);
    RUN_TEST(test_negative_vectors);
    RUN_TEST(test_kid_table_is_not_a_command);
    RUN_TEST(test_acks_match_the_golden_bytes);
    RUN_TEST(test_ack_json_rejects_bad_arguments);
    RUN_TEST(test_key_rotation_two_pinned_keys);
    RUN_TEST(test_schema_rules_on_signed_tables);
    RUN_TEST(test_envelope_format_and_limits);
    return UNITY_END();
}
