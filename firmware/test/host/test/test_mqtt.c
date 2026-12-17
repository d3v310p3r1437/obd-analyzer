/*
 * MQTT command envelopes against docs/specs/test-vectors/mqtt-v1.json.
 *
 * Every vector runs through the firmware's own ECDSA P-256 verifier (mbedTLS): envelope format,
 * canonical bytes, signature, schema, device, counter and expiry, in the spec's order.
 * support/p256_sign_testonly.c signs extra envelopes that the file does not have.
 */
#include <stdio.h>
#include <string.h>

#include "obda_b64url.h"
#include "obda_mqtt_cmd.h"
#include "p256_sign_testonly.h"
#include "unity.h"
#include "vectors.h"

void setUp(void) {}
void tearDown(void) {}

static vec_file_t g_v;
static uint8_t g_pks[2][OBDA_CRYPTO_P256_PK_LEN]; /* [0] server key, [1] the other test key */
static uint8_t g_sk[32];
static obda_mqtt_workspace_t g_ws;
static char g_text[2048];

static void load(void)
{
    vec_load(&g_v, "mqtt-v1.json");
    TEST_ASSERT_EQUAL_UINT(OBDA_CRYPTO_P256_PK_LEN,
                           vec_hex(&g_v, 0u, "server_pk_hex", g_pks[0], OBDA_CRYPTO_P256_PK_LEN));
    TEST_ASSERT_EQUAL_UINT(OBDA_CRYPTO_P256_PK_LEN,
                           vec_hex(&g_v, 0u, "other_pk_hex", g_pks[1], OBDA_CRYPTO_P256_PK_LEN));
    TEST_ASSERT_EQUAL_UINT(32u, vec_hex(&g_v, 0u, "server_sk_hex", g_sk, 32u));
}

static obda_mqtt_verify_ctx_t ctx_for(const char *device_id, uint32_t last_ctr, bool trusted, uint32_t now)
{
    obda_mqtt_verify_ctx_t ctx = {(const uint8_t(*)[OBDA_CRYPTO_P256_PK_LEN])g_pks, 1u, device_id, last_ctr, trusted, now};
    return ctx;
}

static obda_mqtt_result_t run(const char *text, size_t len, const obda_mqtt_verify_ctx_t *ctx,
                              obda_mqtt_command_t *out)
{
    return obda_mqtt_verify(text, len, ctx, &g_ws, out);
}

/* Envelope text for a positive vector: its payload as written in the file, plus its sig. */
static size_t envelope_of(uint32_t vec)
{
    const obda_json_node_t *payload = &g_v.doc.nodes[vec_get(&g_v, vec, "payload")];
    size_t sig_len;
    const char *sig = vec_str(&g_v, vec, "sig", &sig_len);
    int n = snprintf(g_text, sizeof g_text, "{\"payload\":%.*s,\"sig\":\"%.*s\"}", (int)payload->src_len,
                     &g_v.text[payload->src_off], (int)sig_len, sig);
    TEST_ASSERT_TRUE(n > 0 && (size_t)n < sizeof g_text);
    return (size_t)n;
}

/* Signs canonical payload text with the vectors' test server key and wraps it. */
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

static void test_signed_vectors_verify(void)
{
    load();
    uint32_t list = vec_get(&g_v, 0u, "vectors");
    unsigned seen = 0;
    for (uint32_t c = g_v.doc.nodes[list].first_child; c != OBDA_JSON_NONE; c = g_v.doc.nodes[c].next) {
        size_t len = envelope_of(c);
        uint32_t payload = vec_get(&g_v, c, "payload");
        char device_id[65];
        char cmd_id[40];
        vec_cstr(&g_v, payload, "device_id", device_id, sizeof device_id);
        vec_cstr(&g_v, payload, "cmd_id", cmd_id, sizeof cmd_id);
        size_t name_len;
        const char *name = vec_str(&g_v, payload, "cmd", &name_len);
        obda_mqtt_verify_ctx_t ctx = ctx_for(device_id, 0u, false, 0u);
        obda_mqtt_command_t cmd;
        TEST_ASSERT_EQUAL_STRING("OK", obda_mqtt_result_name(run(g_text, len, &ctx, &cmd)));
        TEST_ASSERT_EQUAL_PTR(obda_cmd_by_name(name, name_len), cmd.cmd);
        TEST_ASSERT_EQUAL_STRING(cmd_id, cmd.cmd_id);
        TEST_ASSERT_EQUAL_UINT32((uint32_t)vec_int(&g_v, payload, "ctr"), cmd.ctr);
        TEST_ASSERT_EQUAL_UINT32((uint32_t)vec_int(&g_v, payload, "issued_at"), cmd.issued_at);
        TEST_ASSERT_EQUAL_UINT32((uint32_t)vec_int(&g_v, payload, "expires_at"), cmd.expires_at);
        /* The test signer (mbedTLS, RFC 6979, low-S) reproduces the reference signature. */
        char canonical[512];
        char sig_text[90];
        uint8_t sig[64];
        vec_cstr(&g_v, c, "canonical", canonical, sizeof canonical);
        TEST_ASSERT_EQUAL_INT(1, test_p256_sign(g_sk, (const uint8_t *)canonical, strlen(canonical), sig));
        TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_b64url_encode(sig, sizeof sig, sig_text, sizeof sig_text, NULL));
        size_t ref_len;
        const char *ref = vec_str(&g_v, c, "sig", &ref_len);
        TEST_ASSERT_EQUAL_UINT(ref_len, strlen(sig_text));
        TEST_ASSERT_EQUAL_MEMORY(ref, sig_text, ref_len);
        seen++;
    }
    TEST_ASSERT_EQUAL_UINT(3u, seen);
    vec_free(&g_v);
}

static void test_params_are_returned(void)
{
    load();
    uint32_t list = vec_get(&g_v, 0u, "vectors");
    uint32_t engine_start = g_v.doc.nodes[g_v.doc.nodes[list].first_child].next; /* second vector */
    size_t len = envelope_of(engine_start);
    obda_mqtt_verify_ctx_t ctx = ctx_for("OBDA0000000001", 0u, false, 0u);
    obda_mqtt_command_t cmd;
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_OK, run(g_text, len, &ctx, &cmd));
    TEST_ASSERT_EQUAL_STRING("ENGINE_START", cmd.cmd->name);
    TEST_ASSERT_EQUAL_UINT(1u, cmd.param_count);
    TEST_ASSERT_EQUAL_UINT(11u, cmd.params[0].key_len);
    TEST_ASSERT_EQUAL_MEMORY("run_minutes", cmd.params[0].key, 11u);
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_PARAM_INT, cmd.params[0].type);
    TEST_ASSERT_EQUAL_INT64(10, cmd.params[0].i);
    vec_free(&g_v);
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
        const obda_json_node_t *env = &g_v.doc.nodes[vec_get(&g_v, c, "envelope")];
        uint32_t cx = vec_get(&g_v, c, "context");
        char device_id[65];
        vec_cstr(&g_v, cx, "device_id", device_id, sizeof device_id);
        obda_mqtt_verify_ctx_t ctx = ctx_for(device_id, (uint32_t)vec_int(&g_v, cx, "last_ctr"),
                                             vec_bool(&g_v, cx, "clock_trusted"), (uint32_t)vec_int(&g_v, cx, "now"));
        char message[128];
        snprintf(message, sizeof message, "%.*s", (int)name_len, name);
        obda_mqtt_command_t cmd;
        /* The envelope exactly as written in the file (pretty-printed, file key order). */
        obda_mqtt_result_t r = run(&g_v.text[env->src_off], env->src_len, &ctx, &cmd);
        const char *got = obda_mqtt_result_name(r);
        TEST_ASSERT_EQUAL_UINT_MESSAGE(expect_len, strlen(got), message);
        TEST_ASSERT_EQUAL_MEMORY_MESSAGE(expect, got, expect_len, message);
        if (r == OBDA_MQTT_REPLAY) {
            /* A QoS1 redelivery is found by cmd_id. */
            TEST_ASSERT_EQUAL_STRING_MESSAGE("3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f", cmd.cmd_id, message);
        }
        if (r == OBDA_MQTT_FORMAT || r == OBDA_MQTT_BAD_SIGNATURE || r == OBDA_MQTT_SCHEMA) {
            TEST_ASSERT_NULL_MESSAGE(cmd.cmd, message);
        }
        seen++;
    }
    TEST_ASSERT_EQUAL_UINT(24u, seen);
    vec_free(&g_v);
}

static void test_key_rotation_two_pinned_keys(void)
{
    load();
    uint32_t list = vec_get(&g_v, 0u, "vectors");
    size_t len = envelope_of(g_v.doc.nodes[list].first_child);
    obda_mqtt_command_t cmd;
    uint8_t pks[2][OBDA_CRYPTO_P256_PK_LEN];
    memcpy(pks[0], g_pks[1], OBDA_CRYPTO_P256_PK_LEN); /* other key first */
    memcpy(pks[1], g_pks[0], OBDA_CRYPTO_P256_PK_LEN);
    obda_mqtt_verify_ctx_t ctx = {(const uint8_t(*)[OBDA_CRYPTO_P256_PK_LEN])pks, 2u, "OBDA0000000001", 0u, false, 0u};
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_OK, run(g_text, len, &ctx, &cmd));
    ctx.server_pk_count = 1u; /* only the other key */
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_BAD_SIGNATURE, run(g_text, len, &ctx, &cmd));
    ctx.server_pk_count = 3u;
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_INTERNAL, run(g_text, len, &ctx, &cmd));
    ctx.server_pk_count = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_INTERNAL, run(g_text, len, &ctx, &cmd));
    vec_free(&g_v);
}

static const char k_lock_payload[] =
    "{\"cmd\":\"LOCK\",\"cmd_id\":\"3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f\",\"ctr\":2000,\"device_id\":"
    "\"OBDA0000000001\",\"expires_at\":1727600030,\"issued_at\":1727600000,\"kid\":\"7f3a1\",\"params\":%s,\"v\":1}";

static size_t sign_lock_with_params(const char *params)
{
    char payload[1024];
    int n = snprintf(payload, sizeof payload, k_lock_payload, params);
    TEST_ASSERT_TRUE(n > 0 && (size_t)n < sizeof payload);
    return sign_envelope(payload);
}

static void test_schema_rules_on_signed_payloads(void)
{
    load();
    obda_mqtt_verify_ctx_t ctx = ctx_for("OBDA0000000001", 0u, false, 0u);
    obda_mqtt_command_t cmd;
    size_t len = sign_lock_with_params("{\"a\":\"x\",\"b\":-5,\"c\":true}");
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_OK, run(g_text, len, &ctx, &cmd));
    TEST_ASSERT_EQUAL_UINT(3u, cmd.param_count);
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_PARAM_STRING, cmd.params[0].type);
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_PARAM_BOOL, cmd.params[2].type);
    /* Wrong value or key types, and the device's limit of 8 params. */
    len = sign_lock_with_params("{\"a\":null}");
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_SCHEMA, run(g_text, len, &ctx, &cmd));
    len = sign_lock_with_params("{\"a\":[1]}");
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_SCHEMA, run(g_text, len, &ctx, &cmd));
    len = sign_lock_with_params("{\"A\":1}");
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_SCHEMA, run(g_text, len, &ctx, &cmd));
    len = sign_lock_with_params("[]");
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_SCHEMA, run(g_text, len, &ctx, &cmd));
    len = sign_lock_with_params("{\"a\":1,\"b\":2,\"c\":3,\"d\":4,\"e\":5,\"f\":6,\"g\":7,\"h\":8}");
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_OK, run(g_text, len, &ctx, &cmd));
    len = sign_lock_with_params("{\"a\":1,\"b\":2,\"c\":3,\"d\":4,\"e\":5,\"f\":6,\"g\":7,\"h\":8,\"i\":9}");
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_SCHEMA, run(g_text, len, &ctx, &cmd));
    /* expires_at before issued_at, a counter past u32, a non-v4-style uuid. */
    len = sign_envelope("{\"cmd\":\"LOCK\",\"cmd_id\":\"3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f\",\"ctr\":1,\"device_id\":"
                        "\"OBDA0000000001\",\"expires_at\":9,\"issued_at\":10,\"kid\":\"7f3a1\",\"params\":{},\"v\":1}");
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_SCHEMA, run(g_text, len, &ctx, &cmd));
    len = sign_envelope("{\"cmd\":\"LOCK\",\"cmd_id\":\"3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f\",\"ctr\":4294967296,"
                        "\"device_id\":\"OBDA0000000001\",\"expires_at\":9,\"issued_at\":1,\"kid\":\"7f3a1\","
                        "\"params\":{},\"v\":1}");
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_SCHEMA, run(g_text, len, &ctx, &cmd));
    len = sign_envelope("{\"cmd\":\"LOCK\",\"cmd_id\":\"3f1c2d4e-5a6b-0c7d-8e9f-0a1b2c3d4e5f\",\"ctr\":1,\"device_id\":"
                        "\"OBDA0000000001\",\"expires_at\":9,\"issued_at\":1,\"kid\":\"7f3a1\",\"params\":{},\"v\":1}");
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_SCHEMA, run(g_text, len, &ctx, &cmd));
    len = sign_envelope("{\"cmd\":\"LOCK\",\"cmd_id\":\"3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f\",\"ctr\":1,\"device_id\":"
                        "\"OBDA0000000001\",\"expires_at\":9,\"issued_at\":1,\"kid\":\"7F3A1\",\"params\":{},\"v\":1}");
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_SCHEMA, run(g_text, len, &ctx, &cmd));
    vec_free(&g_v);
}

static void test_envelope_format_and_limits(void)
{
    load();
    obda_mqtt_verify_ctx_t ctx = ctx_for("OBDA0000000001", 0u, false, 0u);
    obda_mqtt_command_t cmd;
    size_t len = sign_lock_with_params("{}");
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_OK, run(g_text, len, &ctx, &cmd));
    /* Duplicate key in the payload: rejected before the signature is even looked at. */
    static const char dup[] = "{\"payload\":{\"a\":1,\"a\":2},\"sig\":\"AA\"}";
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_FORMAT, run(dup, sizeof dup - 1u, &ctx, &cmd));
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_FORMAT, run("[]", 2u, &ctx, &cmd));
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_FORMAT, run("", 0u, &ctx, &cmd));
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_FORMAT, run(NULL, 0u, &ctx, &cmd));
    /* Over the device size limit. */
    char big[OBDA_MQTT_MAX_LEN + 2u];
    memset(big, ' ', sizeof big);
    memcpy(big, g_text, len);
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_OK, run(big, OBDA_MQTT_MAX_LEN, &ctx, &cmd));
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_FORMAT, run(big, OBDA_MQTT_MAX_LEN + 1u, &ctx, &cmd));
    /* Deeper than the device nesting limit. */
    len = sign_lock_with_params("{\"a\":[[[1]]]}");
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_FORMAT, run(g_text, len, &ctx, &cmd));
    /* Bad arguments. */
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_INTERNAL, obda_mqtt_verify(g_text, len, &ctx, NULL, &cmd));
    ctx.device_id = "a|b";
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_INTERNAL, run(g_text, len, &ctx, &cmd));
    vec_free(&g_v);
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_signed_vectors_verify);
    RUN_TEST(test_params_are_returned);
    RUN_TEST(test_negative_vectors);
    RUN_TEST(test_key_rotation_two_pinned_keys);
    RUN_TEST(test_schema_rules_on_signed_payloads);
    RUN_TEST(test_envelope_format_and_limits);
    return UNITY_END();
}
