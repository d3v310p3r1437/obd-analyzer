/* SMS channel against docs/specs/test-vectors/sms-v1.json (the same file the TS library uses). */
#include <stdio.h>
#include <string.h>

#include "obda_sms.h"
#include "unity.h"
#include "vectors.h"

void setUp(void) {}
void tearDown(void) {}

static vec_file_t g_v;
static uint8_t g_k_dev[32];
static uint8_t g_k_user[32];
static char g_device_id[65];
static char g_kid[9];
static char g_user_id[65];
static uint32_t g_epoch;

/* The device's kid table for these tests: one row, the vectors' kid. */
typedef struct {
    uint32_t last_ctr;
    bool revoked;
} table_t;

static bool lookup(void *user, const char *kid, size_t kid_len, obda_sms_kid_record_t *out)
{
    const table_t *t = user;
    if (kid_len != strlen(g_kid) || memcmp(kid, g_kid, kid_len) != 0) {
        return false;
    }
    strcpy(out->user_id, g_user_id);
    out->epoch = g_epoch;
    out->last_ctr = t->last_ctr;
    out->revoked = t->revoked;
    out->role = 7u;
    return true;
}

static obda_sms_result_t verify(const char *sms, size_t len, uint32_t last_ctr, bool revoked, bool clock_trusted,
                                uint32_t now, obda_sms_request_t *out)
{
    table_t table = {last_ctr, revoked};
    obda_sms_verify_ctx_t ctx = {g_k_dev, g_device_id, lookup, &table, clock_trusted, now};
    return obda_sms_verify(sms, len, &ctx, out);
}

static void load(void)
{
    vec_load(&g_v, "sms-v1.json");
    TEST_ASSERT_EQUAL_UINT(32u, vec_hex(&g_v, 0u, "K_dev_hex", g_k_dev, sizeof g_k_dev));
    TEST_ASSERT_EQUAL_UINT(32u, vec_hex(&g_v, 0u, "K_user_hex", g_k_user, sizeof g_k_user));
    vec_cstr(&g_v, 0u, "device_id", g_device_id, sizeof g_device_id);
    vec_cstr(&g_v, 0u, "kid", g_kid, sizeof g_kid);
    vec_cstr(&g_v, 0u, "user_id", g_user_id, sizeof g_user_id);
    g_epoch = (uint32_t)vec_int(&g_v, 0u, "epoch");
}

static void test_key_derivation_vectors(void)
{
    load();
    uint8_t out[32];
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_sms_derive_user_key(g_k_dev, g_user_id, g_epoch, out));
    TEST_ASSERT_EQUAL_MEMORY(g_k_user, out, 32u);
    uint32_t list = vec_get(&g_v, 0u, "key_derivation");
    unsigned seen = 0;
    for (uint32_t c = g_v.doc.nodes[list].first_child; c != OBDA_JSON_NONE; c = g_v.doc.nodes[c].next) {
        char user_id[65];
        uint8_t expected[32];
        vec_cstr(&g_v, c, "user_id", user_id, sizeof user_id);
        vec_hex(&g_v, c, "K_user_hex", expected, sizeof expected);
        uint32_t epoch = (uint32_t)vec_int(&g_v, c, "epoch");
        bool has_gen = obda_json_get(&g_v.doc, c, "gen") != OBDA_JSON_NONE;
        uint32_t gen = has_gen ? (uint32_t)vec_int(&g_v, c, "gen") : 0u;
        TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_sms_derive_user_key_gen(g_k_dev, user_id, epoch, gen, out));
        TEST_ASSERT_EQUAL_MEMORY(expected, out, 32u);
        if (!has_gen || gen == 0u) {
            /* gen 0 is the original derivation (command-protocol.md section 2). */
            TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_sms_derive_user_key(g_k_dev, user_id, epoch, out));
            TEST_ASSERT_EQUAL_MEMORY(expected, out, 32u);
        }
        seen++;
    }
    TEST_ASSERT_EQUAL_UINT(6u, seen);
    uint8_t gen1[32];
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_sms_derive_user_key_gen(g_k_dev, g_user_id, g_epoch, 1u, gen1));
    TEST_ASSERT_TRUE(memcmp(gen1, g_k_user, 32u) != 0); /* a lost phone's key no longer works */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sms_derive_user_key_gen(g_k_dev, "u|1", 1u, 1u, out));
    /* user_id must not be able to inject the '|' separator. */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sms_derive_user_key(g_k_dev, "u|1", 1u, out));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sms_derive_user_key(g_k_dev, "", 1u, out));
    vec_free(&g_v);
}

static void test_command_vectors_verify(void)
{
    load();
    uint32_t list = vec_get(&g_v, 0u, "vectors");
    unsigned seen = 0;
    for (uint32_t c = g_v.doc.nodes[list].first_child; c != OBDA_JSON_NONE; c = g_v.doc.nodes[c].next) {
        size_t len;
        const char *sms = vec_str(&g_v, c, "sms", &len);
        size_t code_len;
        const char *code = vec_str(&g_v, c, "cmd", &code_len);
        uint32_t ctr = (uint32_t)vec_int(&g_v, c, "ctr");
        obda_sms_request_t req;
        TEST_ASSERT_EQUAL_STRING("OK", obda_sms_result_name(verify(sms, len, ctr - 1u, false, false, 0u, &req)));
        TEST_ASSERT_EQUAL_PTR(obda_cmd_by_sms_code(code, code_len), req.cmd);
        TEST_ASSERT_EQUAL_UINT32(ctr, req.ctr);
        TEST_ASSERT_EQUAL_UINT32((uint32_t)vec_int(&g_v, c, "ts"), req.ts);
        TEST_ASSERT_EQUAL_STRING(g_kid, req.kid);
        TEST_ASSERT_EQUAL_UINT8(7u, req.role);
        TEST_ASSERT_TRUE(req.commit_ctr);
        seen++;
    }
    TEST_ASSERT_EQUAL_UINT(8u, seen);
    vec_free(&g_v);
}

static void test_negative_vectors(void)
{
    load();
    uint32_t list = vec_get(&g_v, 0u, "negative_vectors");
    unsigned seen = 0;
    for (uint32_t c = g_v.doc.nodes[list].first_child; c != OBDA_JSON_NONE; c = g_v.doc.nodes[c].next) {
        size_t name_len;
        size_t len;
        size_t expect_len;
        const char *name = vec_str(&g_v, c, "name", &name_len);
        const char *sms = vec_str(&g_v, c, "sms", &len);
        const char *expect = vec_str(&g_v, c, "expect", &expect_len);
        uint32_t ctx = vec_get(&g_v, c, "context");
        char message[128];
        snprintf(message, sizeof message, "%.*s", (int)name_len, name);
        obda_sms_request_t req;
        obda_sms_result_t r = verify(sms, len, (uint32_t)vec_int(&g_v, ctx, "last_ctr"), vec_bool(&g_v, ctx, "revoked"),
                                     vec_bool(&g_v, ctx, "clock_trusted"), (uint32_t)vec_int(&g_v, ctx, "now"), &req);
        const char *got = obda_sms_result_name(r);
        TEST_ASSERT_EQUAL_UINT_MESSAGE(expect_len, strlen(got), message);
        TEST_ASSERT_EQUAL_MEMORY_MESSAGE(expect, got, expect_len, message);
        /* Only OK hands out a command; the counter is committed exactly when the MAC was good and new. */
        if (r == OBDA_SMS_OK) {
            TEST_ASSERT_NOT_NULL_MESSAGE(req.cmd, message);
        } else {
            TEST_ASSERT_NULL_MESSAGE(req.cmd, message);
        }
        TEST_ASSERT_EQUAL_MESSAGE(r == OBDA_SMS_OK || r == OBDA_SMS_EXPIRED, req.commit_ctr, message);
        seen++;
    }
    TEST_ASSERT_EQUAL_UINT(38u, seen);
    vec_free(&g_v);
}

static void test_reply_vectors_build_byte_exact(void)
{
    static const char *const statuses[] = {"OK", "DENIED", "PRECOND", "UNSUPPORTED", "BUSY", "ERROR"};
    load();
    uint32_t list = vec_get(&g_v, 0u, "reply_vectors");
    unsigned seen = 0;
    for (uint32_t c = g_v.doc.nodes[list].first_child; c != OBDA_JSON_NONE; c = g_v.doc.nodes[c].next) {
        size_t len;
        const char *expected = vec_str(&g_v, c, "sms", &len);
        size_t code_len;
        const char *code = vec_str(&g_v, c, "cmd", &code_len);
        char status[16];
        char data[64];
        vec_cstr(&g_v, c, "status", status, sizeof status);
        vec_cstr(&g_v, c, "data", data, sizeof data);
        int s = -1;
        for (int k = 0; k < (int)OBDA_SMS_STATUS_COUNT; k++) {
            if (strcmp(statuses[k], status) == 0) {
                s = k;
            }
        }
        TEST_ASSERT_TRUE(s >= 0);
        char out[OBDA_SMS_MAX_LEN + 1u];
        size_t n = 0;
        TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_sms_build_reply(g_k_user, g_device_id, obda_cmd_by_sms_code(code, code_len),
                                                            (uint32_t)vec_int(&g_v, c, "ctr"), (obda_sms_status_t)s,
                                                            data, out, sizeof out, &n));
        TEST_ASSERT_EQUAL_UINT(len, n);
        TEST_ASSERT_EQUAL_MEMORY(expected, out, n);
        /* And the reply checks out on the app side. */
        obda_sms_reply_t reply;
        TEST_ASSERT_EQUAL_INT(OBDA_SMS_OK, obda_sms_verify_reply(out, n, g_k_user, g_device_id, &reply));
        TEST_ASSERT_EQUAL_INT(s, reply.status);
        TEST_ASSERT_EQUAL_UINT(strlen(data), reply.data_len);
        TEST_ASSERT_EQUAL_MEMORY(data, reply.data, reply.data_len);
        seen++;
    }
    TEST_ASSERT_EQUAL_UINT(8u, seen);
    vec_free(&g_v);
}

static void test_negative_reply_vectors(void)
{
    load();
    uint32_t list = vec_get(&g_v, 0u, "negative_reply_vectors");
    unsigned seen = 0;
    for (uint32_t c = g_v.doc.nodes[list].first_child; c != OBDA_JSON_NONE; c = g_v.doc.nodes[c].next) {
        size_t name_len;
        size_t len;
        size_t expect_len;
        const char *name = vec_str(&g_v, c, "name", &name_len);
        const char *sms = vec_str(&g_v, c, "sms", &len);
        const char *expect = vec_str(&g_v, c, "expect", &expect_len);
        char message[128];
        snprintf(message, sizeof message, "%.*s", (int)name_len, name);
        obda_sms_reply_t reply;
        const char *got = obda_sms_result_name(obda_sms_verify_reply(sms, len, g_k_user, g_device_id, &reply));
        TEST_ASSERT_EQUAL_UINT_MESSAGE(expect_len, strlen(got), message);
        TEST_ASSERT_EQUAL_MEMORY_MESSAGE(expect, got, expect_len, message);
        seen++;
    }
    TEST_ASSERT_EQUAL_UINT(9u, seen);
    vec_free(&g_v);
}

static void test_build_reply_rejects_bad_input(void)
{
    load();
    const obda_cmd_def_t *lck = obda_cmd_by_sms_code("LCK", 3u);
    char out[OBDA_SMS_MAX_LEN + 1u];
    size_t n = 0;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sms_build_reply(g_k_user, g_device_id, lck, 1u,
                                                                     OBDA_SMS_STATUS_OK, "a b", out, sizeof out, &n));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sms_build_reply(g_k_user, g_device_id, lck, 1u,
                                                                     OBDA_SMS_STATUS_OK, "a|b", out, sizeof out, &n));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sms_build_reply(g_k_user, g_device_id, lck, 1u,
                                                                     OBDA_SMS_STATUS_COUNT, "-", out, sizeof out, &n));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG,
                          obda_sms_build_reply(g_k_user, "bad|id", lck, 1u, OBDA_SMS_STATUS_OK, "-", out, sizeof out, &n));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sms_build_reply(g_k_user, g_device_id, NULL, 1u,
                                                                     OBDA_SMS_STATUS_OK, "-", out, sizeof out, &n));
    /* Longer than one SMS. */
    char data[140];
    memset(data, 'x', sizeof data - 1u);
    data[sizeof data - 1u] = '\0';
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_sms_build_reply(g_k_user, g_device_id, lck, 1u,
                                                                     OBDA_SMS_STATUS_OK, data, out, sizeof out, &n));
    /* Output buffer too small. */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG,
                          obda_sms_build_reply(g_k_user, g_device_id, lck, 1u, OBDA_SMS_STATUS_OK, NULL, out, 10u, &n));
    /* NULL or empty data means "-". */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_sms_build_reply(g_k_user, g_device_id, lck, 142u, OBDA_SMS_STATUS_OK, "", out,
                                                        sizeof out, &n));
    TEST_ASSERT_EQUAL_STRING("1.R.LCK.142.OK.-.EbMVnpBjD6vKjwDAdqXTXQ", out);
    vec_free(&g_v);
}

static void test_verify_rejects_bad_context(void)
{
    load();
    obda_sms_request_t req;
    static const char sms[] = "1.LCK.7f3a1.142.1727600000.8pzbS0LaU3lMGvKVZPf5Cg";
    table_t table = {141u, false};
    obda_sms_verify_ctx_t ctx = {g_k_dev, g_device_id, lookup, &table, false, 0u};
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_OK, obda_sms_verify(sms, sizeof sms - 1u, &ctx, &req));
    ctx.lookup = NULL;
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_INTERNAL, obda_sms_verify(sms, sizeof sms - 1u, &ctx, &req));
    ctx.lookup = lookup;
    ctx.device_id = "bad|id";
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_INTERNAL, obda_sms_verify(sms, sizeof sms - 1u, &ctx, &req));
    ctx.device_id = g_device_id;
    ctx.k_dev = NULL;
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_INTERNAL, obda_sms_verify(sms, sizeof sms - 1u, &ctx, &req));
    ctx.k_dev = g_k_dev;
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_INTERNAL, obda_sms_verify(sms, sizeof sms - 1u, &ctx, NULL));
    /* An embedded NUL is not part of any valid SMS. */
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_FORMAT, obda_sms_verify(sms, sizeof sms, &ctx, &req));
    vec_free(&g_v);
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_key_derivation_vectors);
    RUN_TEST(test_command_vectors_verify);
    RUN_TEST(test_negative_vectors);
    RUN_TEST(test_reply_vectors_build_byte_exact);
    RUN_TEST(test_negative_reply_vectors);
    RUN_TEST(test_build_reply_rejects_bad_input);
    RUN_TEST(test_verify_rejects_bad_context);
    return UNITY_END();
}
