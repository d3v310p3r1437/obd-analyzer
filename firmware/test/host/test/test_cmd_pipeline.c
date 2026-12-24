/*
 * End-to-end host tests of the command pipeline (SMS / MQTT in -> verify -> replay -> limits ->
 * interlocks -> plan -> fake executor -> reply), with the shared vectors in
 * docs/specs/test-vectors and the in-memory store. The keys are the vectors' test keys only.
 * MQTT ack/result bytes are compared with command-reply-v1.json, which the backend test feeds
 * through its MQTT bridge (one golden file for both sides).
 */
#include <stdio.h>
#include <string.h>

#include "obda_b64url.h"
#include "obda_cmd_clock.h"
#include "obda_cmd_pipeline.h"
#include "obda_cmd_store_mem.h"
#include "obda_crypto.h"
#include "p256_sign_testonly.h"
#include "profile_fixture.h"
#include "unity.h"
#include "vectors.h"

#define T0 1000000000ull /* monotonic ms at the start of each test */
#define TOPIC_CMD "v1/dev/OBDA0000000001/cmd"
#define TOPIC_ACK "v1/dev/OBDA0000000001/ack"
#define TOPIC_RESULT "v1/dev/OBDA0000000001/result"
#define TOPIC_ADMIN "v1/dev/OBDA0000000001/admin"
#define TOPIC_ADMIN_ACK "v1/dev/OBDA0000000001/admin_ack"

static vec_file_t g_sms;
static vec_file_t g_mqtt;
static vec_file_t g_reply;
static vec_file_t g_kids;
static uint8_t g_k_dev[32];
static uint8_t g_k_user[32];
static uint8_t g_sk[32];
static uint8_t g_pk[OBDA_CRYPTO_P256_PK_LEN];
static char g_device_id[65];

static obda_store_mem_t g_mem;
static obda_pipe_t g_pipe;
static obda_il_config_t g_cfg;
static obda_il_vehicle_t g_veh;
static uint64_t g_now;
static bool g_wall_trusted;
static uint32_t g_wall;

/* fake executor */
static unsigned g_exec_calls;
static obda_cmd_id_t g_exec_last;
static obda_plan_kind_t g_exec_kind;
static obda_sms_status_t g_exec_status;
static const char *g_exec_data_override;
static bool g_exec_bad_field;
static bool g_exec_max_fields;

/* fake reply transport */
#define MAX_OUT 16
static unsigned g_sms_out;
static char g_sms_text[MAX_OUT][OBDA_SMS_MAX_LEN + 1];
static char g_sms_to[MAX_OUT][OBDA_PIPE_PHONE_MAX + 1];
static unsigned g_pub_out;
static char g_pub_topic[MAX_OUT][OBDA_PIPE_TOPIC_MAX];
static char g_pub_payload[MAX_OUT][OBDA_PIPE_JSON_MAX];
static char g_text[2048];

/* ---- ports ---- */

static uint64_t mono_ms(void *user)
{
    (void)user;
    return g_now;
}

static bool wall_s(void *user, uint32_t *now)
{
    (void)user;
    *now = g_wall;
    return g_wall_trusted;
}

static void vehicle(void *user, obda_il_vehicle_t *out)
{
    (void)user;
    *out = g_veh;
}

static void execute(void *user, const obda_pipe_exec_request_t *req, obda_pipe_exec_result_t *out)
{
    (void)user;
    g_exec_calls++;
    g_exec_last = req->cmd->id;
    g_exec_kind = req->plan->kind;
    out->status = g_exec_status;
    const char *data = "";
    if (req->cmd->id == OBDA_CMD_STATUS) {
        data = "v12.6,L1,E0";
    } else if (req->cmd->id == OBDA_CMD_LOCATE) {
        data = "47.9184,106.9177";
    }
    if (g_exec_data_override != NULL) {
        data = g_exec_data_override;
    }
    snprintf(out->data, sizeof out->data, "%s", data);
    if (req->cmd->id == OBDA_CMD_STATUS) {
        out->field_count = 3u;
        out->fields[0] = (obda_pipe_field_t){"vbat_mv", false, 12600};
        out->fields[1] = (obda_pipe_field_t){"locked", true, 1};
        out->fields[2] = (obda_pipe_field_t){"engine", true, 0};
    } else if (req->cmd->id == OBDA_CMD_LOCATE) {
        out->field_count = 2u;
        out->fields[0] = (obda_pipe_field_t){"lat_e7", false, 479184000};
        out->fields[1] = (obda_pipe_field_t){"lon_e7", false, 1069177000};
    }
    if (req->cmd->id == OBDA_CMD_LOCATE && g_exec_data_override != NULL) {
        out->fields[1].value = -1069177000; /* western hemisphere: negative values */
    }
    if (g_exec_max_fields) {
        /* The largest data a result can carry: 8 keys of 32 chars, the widest integers. */
        out->field_count = OBDA_PIPE_FIELDS_MAX;
        for (size_t i = 0u; i < OBDA_PIPE_FIELDS_MAX; i++) {
            obda_pipe_field_t *f = &out->fields[OBDA_PIPE_FIELDS_MAX - 1u - i]; /* reverse key order */
            memset(f->key, 'k', OBDA_PIPE_FIELD_KEY_MAX);
            f->key[OBDA_PIPE_FIELD_KEY_MAX - 1u] = (char)('0' + (int)i);
            f->key[OBDA_PIPE_FIELD_KEY_MAX] = '\0';
            f->is_bool = false;
            f->value = -9007199254740991LL;
        }
    }
    if (g_exec_bad_field) {
        out->field_count = 1u;
        out->fields[0] = (obda_pipe_field_t){"Bad-Key", false, 1};
    }
}

static obda_err_t send_sms(void *user, const obda_pipe_kid_t *kid, const char *text, size_t len)
{
    (void)user;
    TEST_ASSERT_TRUE(g_sms_out < MAX_OUT);
    TEST_ASSERT_TRUE(len <= OBDA_SMS_MAX_LEN);
    memcpy(g_sms_text[g_sms_out], text, len);
    g_sms_text[g_sms_out][len] = '\0';
    snprintf(g_sms_to[g_sms_out], sizeof g_sms_to[0], "%s", kid->sms_to);
    g_sms_out++;
    return OBDA_OK;
}

static obda_err_t publish(void *user, const char *topic, const char *payload, size_t len)
{
    (void)user;
    TEST_ASSERT_TRUE(g_pub_out < MAX_OUT);
    TEST_ASSERT_TRUE(len < OBDA_PIPE_JSON_MAX);
    snprintf(g_pub_topic[g_pub_out], sizeof g_pub_topic[0], "%s", topic);
    memcpy(g_pub_payload[g_pub_out], payload, len);
    g_pub_payload[g_pub_out][len] = '\0';
    g_pub_out++;
    return OBDA_OK;
}

/* ---- setup ---- */

static void reset_outputs(void)
{
    g_exec_calls = 0u;
    g_exec_last = OBDA_CMD_COUNT;
    g_sms_out = 0u;
    g_pub_out = 0u;
    memset(g_sms_text, 0, sizeof g_sms_text);
    memset(g_pub_payload, 0, sizeof g_pub_payload);
}

/* A parked car whose every condition is freshly known and safe. */
static void good_vehicle(void)
{
    memset(&g_veh, 0, sizeof g_veh);
    g_veh.vehicle_speed = (obda_il_speed_t){true, 0u, g_now};
    g_veh.ignition_on = (obda_il_flag_t){OBDA_NO, g_now};
    g_veh.engine_running = (obda_il_flag_t){OBDA_NO, g_now};
    g_veh.engine_off_since_valid = true;
    g_veh.engine_off_since_ms = 0u;
    g_veh.gear_park = (obda_il_flag_t){OBDA_YES, g_now};
    g_veh.doors_closed = (obda_il_flag_t){OBDA_YES, g_now};
    g_veh.hood_closed = (obda_il_flag_t){OBDA_YES, g_now};
    g_veh.battery_valid = true;
    g_veh.battery_mv = 12600u;
    g_veh.battery_at_ms = g_now;
    g_veh.power_state = OBDA_POWER_STANDBY;
    g_veh.sources = OBDA_IL_SRC_CAR_SPEED | OBDA_IL_SRC_GNSS;
}

/* Moves the clocks forward and keeps the vehicle readings fresh. */
static void advance(uint64_t ms)
{
    g_now += ms;
    g_wall += (uint32_t)(ms / 1000u);
    g_veh.vehicle_speed.at_ms = g_now;
    g_veh.ignition_on.at_ms = g_now;
    g_veh.engine_running.at_ms = g_now;
    g_veh.gear_park.at_ms = g_now;
    g_veh.doors_closed.at_ms = g_now;
    g_veh.hood_closed.at_ms = g_now;
    g_veh.battery_at_ms = g_now;
}

static obda_pipe_kid_t *add_kid(const char *kid, const char *user_id, uint32_t epoch, uint8_t role, uint32_t last_ctr)
{
    for (size_t i = 0u; i < OBDA_PIPE_MAX_KIDS; i++) {
        obda_pipe_kid_t *k = &g_mem.durable.kids[i];
        if (!k->used) {
            memset(k, 0, sizeof *k);
            k->used = true;
            snprintf(k->kid, sizeof k->kid, "%s", kid);
            snprintf(k->user_id, sizeof k->user_id, "%s", user_id);
            k->epoch = epoch;
            k->role = role;
            k->last_ctr = last_ctr;
            snprintf(k->sms_to, sizeof k->sms_to, "97699000000"); /* made-up test number */
            return k;
        }
    }
    TEST_FAIL_MESSAGE("kid table full");
    return NULL;
}

static obda_err_t start(void)
{
    obda_pipe_config_t pc;
    memset(&pc, 0, sizeof pc);
    obda_store_mem_port(&g_mem, &pc.store);
    pc.platform = (obda_pipe_platform_t){NULL, mono_ms, wall_s, vehicle};
    pc.executor = (obda_pipe_executor_t){NULL, execute};
    pc.reply = (obda_pipe_reply_t){NULL, send_sms, publish};
    pc.config = &g_cfg;
    pc.profile = &obda_fixture_profile;
    return obda_pipe_init(&g_pipe, &pc);
}

/* Deep-sleep wake or warm restart: RAM is gone, RTC and NVS stay. */
static void reboot(bool cold)
{
    obda_pipe_deinit(&g_pipe);
    if (cold) {
        obda_store_mem_cold_boot(&g_mem);
        g_now = 5000u; /* the monotonic clock restarts after a cold boot */
        advance(0u);
    }
    TEST_ASSERT_EQUAL_INT(OBDA_OK, start());
}

void setUp(void)
{
    vec_load(&g_sms, "sms-v1.json");
    vec_load(&g_mqtt, "mqtt-v1.json");
    vec_load(&g_reply, "command-reply-v1.json");
    vec_load(&g_kids, "kid-table-v1.json");
    TEST_ASSERT_EQUAL_UINT(32u, vec_hex(&g_sms, 0u, "K_dev_hex", g_k_dev, sizeof g_k_dev));
    TEST_ASSERT_EQUAL_UINT(32u, vec_hex(&g_sms, 0u, "K_user_hex", g_k_user, sizeof g_k_user));
    vec_cstr(&g_sms, 0u, "device_id", g_device_id, sizeof g_device_id);
    char reply_device[65];
    vec_cstr(&g_reply, 0u, "device_id", reply_device, sizeof reply_device);
    TEST_ASSERT_EQUAL_STRING(g_device_id, reply_device);
    TEST_ASSERT_EQUAL_UINT(32u, vec_hex(&g_mqtt, 0u, "server_sk_hex", g_sk, sizeof g_sk));
    TEST_ASSERT_EQUAL_UINT(OBDA_CRYPTO_P256_PK_LEN, vec_hex(&g_mqtt, 0u, "server_pk_hex", g_pk, sizeof g_pk));

    obda_store_mem_init(&g_mem);
    g_mem.has_keys = true;
    memcpy(g_mem.keys.k_dev, g_k_dev, sizeof g_k_dev);
    memcpy(g_mem.keys.server_pks[0], g_pk, sizeof g_pk);
    g_mem.keys.server_pk_count = 1u;
    snprintf(g_mem.keys.device_id, sizeof g_mem.keys.device_id, "%s", g_device_id);
    g_mem.has_durable = true;
    g_mem.durable.version = OBDA_PIPE_STORE_VERSION;
    g_mem.durable.mqtt_last_ctr = 1000u;
    char kid[9];
    char user_id[65];
    vec_cstr(&g_sms, 0u, "kid", kid, sizeof kid);
    vec_cstr(&g_sms, 0u, "user_id", user_id, sizeof user_id);
    add_kid(kid, user_id, (uint32_t)vec_int(&g_sms, 0u, "epoch"), OBDA_ROLE_OWNER, 141u);

    obda_il_config_default(&g_cfg);
    g_cfg.remote_start_module_present = true;
    g_cfg.transmission = OBDA_IL_TRANS_AUTOMATIC;
    g_now = T0;
    g_wall = 1727600000u;
    g_wall_trusted = false;
    good_vehicle();
    g_exec_status = OBDA_SMS_STATUS_OK;
    g_exec_data_override = NULL;
    g_exec_bad_field = false;
    g_exec_max_fields = false;
    reset_outputs();
    /* Deep-sleep state with an empty history: no cold-boot start block unless a test asks for it. */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, start());
    TEST_ASSERT_TRUE(g_pipe.cold_boot);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_il_history_init(&g_mem.vol.history, false, g_now));
    reboot(false);
    TEST_ASSERT_FALSE(g_pipe.cold_boot);
}

void tearDown(void)
{
    obda_pipe_deinit(&g_pipe);
    vec_free(&g_sms);
    vec_free(&g_mqtt);
    vec_free(&g_reply);
    vec_free(&g_kids);
}

/* ---- helpers ---- */

#define EXPECT_REASON(code, out)                                                                                       \
    TEST_ASSERT_EQUAL_STRING((code), obda_pipe_reason_code((out).reason, (out).il_reason))

/* A request SMS signed with the vectors' K_user (spec section 3), for counters the file lacks. */
static const char *make_sms(const char *code, uint32_t ctr, uint32_t ts, const uint8_t k_user[32])
{
    static char sms[OBDA_SMS_MAX_LEN + 1];
    char body[64];
    char msg[160];
    uint8_t tag[32];
    char mac[32];
    snprintf(body, sizeof body, "1.%s.7f3a1.%lu.%lu", code, (unsigned long)ctr, (unsigned long)ts);
    int n = snprintf(msg, sizeof msg, "OBDA-SMS|%s|%s", g_device_id, body);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_crypto_hmac_sha256(k_user, 32u, (const uint8_t *)msg, (size_t)n, tag));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_b64url_encode(tag, 16u, mac, sizeof mac, NULL));
    snprintf(sms, sizeof sms, "%s.%s", body, mac);
    return sms;
}

static obda_pipe_disposition_t sms_in(const char *text, obda_pipe_outcome_t *out)
{
    return obda_pipe_handle_sms(&g_pipe, text, strlen(text), false, out);
}

/* The same from a given sender number (the key of the bad-MAC lockout). */
static obda_pipe_disposition_t sms_from(const char *sender, const char *text, obda_pipe_outcome_t *out)
{
    return obda_pipe_handle_sms_from(&g_pipe, sender, text, strlen(text), false, out);
}

/* A request SMS for another kid (make_sms is for 7f3a1). */
static const char *make_sms_kid(const char *code, const char *kid, uint32_t ctr, uint32_t ts, const uint8_t k_user[32])
{
    static char sms[OBDA_SMS_MAX_LEN + 1];
    char body[64];
    char msg[160];
    uint8_t tag[32];
    char mac[32];
    snprintf(body, sizeof body, "1.%s.%s.%lu.%lu", code, kid, (unsigned long)ctr, (unsigned long)ts);
    int n = snprintf(msg, sizeof msg, "OBDA-SMS|%s|%s", g_device_id, body);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_crypto_hmac_sha256(k_user, 32u, (const uint8_t *)msg, (size_t)n, tag));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_b64url_encode(tag, 16u, mac, sizeof mac, NULL));
    snprintf(sms, sizeof sms, "%s.%s", body, mac);
    return sms;
}

/* The reply verifies with K_user and has the expected status and data. */
static void expect_reply(unsigned idx, const char *cmd, uint32_t ctr, const char *status, const char *data)
{
    TEST_ASSERT_TRUE(idx < g_sms_out);
    obda_sms_reply_t r;
    const char *text = g_sms_text[idx];
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_OK, obda_sms_verify_reply(text, strlen(text), g_k_user, g_device_id, &r));
    TEST_ASSERT_EQUAL_STRING(cmd, r.cmd->sms_code);
    TEST_ASSERT_EQUAL_UINT32(ctr, r.ctr);
    static const char *const words[] = {"OK", "DENIED", "PRECOND", "UNSUPPORTED", "BUSY", "ERROR"};
    TEST_ASSERT_EQUAL_STRING(status, words[r.status]);
    TEST_ASSERT_EQUAL_UINT(strlen(data), r.data_len);
    TEST_ASSERT_EQUAL_MEMORY(data, r.data, r.data_len);
    TEST_ASSERT_EQUAL_STRING("97699000000", g_sms_to[idx]);
}

/* Envelope text of mqtt-v1.json "vectors"[i] (its payload as written in the file, plus its sig). */
static size_t mqtt_vector(unsigned i)
{
    uint32_t list = vec_get(&g_mqtt, 0u, "vectors");
    uint32_t c = g_mqtt.doc.nodes[list].first_child;
    for (unsigned k = 0u; k < i; k++) {
        c = g_mqtt.doc.nodes[c].next;
    }
    const obda_json_node_t *payload = &g_mqtt.doc.nodes[vec_get(&g_mqtt, c, "payload")];
    size_t sig_len;
    const char *sig = vec_str(&g_mqtt, c, "sig", &sig_len);
    int n = snprintf(g_text, sizeof g_text, "{\"payload\":%.*s,\"sig\":\"%.*s\"}", (int)payload->src_len,
                     &g_mqtt.text[payload->src_off], (int)sig_len, sig);
    TEST_ASSERT_TRUE(n > 0 && (size_t)n < sizeof g_text);
    return (size_t)n;
}

/* Signs a canonical payload with the vectors' test server key, with the given issued_at / expires_at. */
static size_t mqtt_signed_at(const char *cmd, const char *cmd_id, uint32_t ctr, const char *kid, const char *params,
                             uint32_t issued_at, uint32_t expires_at)
{
    char payload[512];
    uint8_t sig[64];
    char sig_text[90];
    snprintf(payload, sizeof payload,
             "{\"cmd\":\"%s\",\"cmd_id\":\"%s\",\"ctr\":%lu,\"device_id\":\"%s\",\"expires_at\":%lu,"
             "\"issued_at\":%lu,\"kid\":\"%s\",\"params\":%s,\"v\":1}",
             cmd, cmd_id, (unsigned long)ctr, g_device_id, (unsigned long)expires_at, (unsigned long)issued_at, kid,
             params);
    TEST_ASSERT_EQUAL_INT(1, test_p256_sign(g_sk, (const uint8_t *)payload, strlen(payload), sig));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_b64url_encode(sig, sizeof sig, sig_text, sizeof sig_text, NULL));
    int n = snprintf(g_text, sizeof g_text, "{\"payload\":%s,\"sig\":\"%s\"}", payload, sig_text);
    TEST_ASSERT_TRUE(n > 0 && (size_t)n < sizeof g_text);
    return (size_t)n;
}

/* A command the server signs now: g_wall is the server's clock (it moves with advance()), TTL 30 s. */
static size_t mqtt_signed(const char *cmd, const char *cmd_id, uint32_t ctr, const char *kid, const char *params)
{
    return mqtt_signed_at(cmd, cmd_id, ctr, kid, params, g_wall, g_wall + 30u);
}

/* Publish idx is command-reply-v1.json "replies" entry `name`: same topic, exactly the same bytes. */
static void expect_golden(unsigned idx, const char *name)
{
    TEST_ASSERT_TRUE_MESSAGE(idx < g_pub_out, name);
    uint32_t list = vec_get(&g_reply, 0u, "replies");
    for (uint32_t c = g_reply.doc.nodes[list].first_child; c != OBDA_JSON_NONE; c = g_reply.doc.nodes[c].next) {
        size_t n;
        const char *entry = vec_str(&g_reply, c, "name", &n);
        if (n != strlen(name) || memcmp(entry, name, n) != 0) {
            continue;
        }
        char leaf[16];
        char topic[OBDA_PIPE_TOPIC_MAX];
        char json[OBDA_PIPE_JSON_MAX];
        vec_cstr(&g_reply, c, "topic", leaf, sizeof leaf);
        vec_cstr(&g_reply, c, "json", json, sizeof json);
        snprintf(topic, sizeof topic, "v1/dev/%s/%s", g_device_id, leaf);
        TEST_ASSERT_EQUAL_STRING_MESSAGE(topic, g_pub_topic[idx], name);
        TEST_ASSERT_EQUAL_STRING_MESSAGE(json, g_pub_payload[idx], name);
        return;
    }
    TEST_FAIL_MESSAGE(name);
}

static obda_pipe_disposition_t mqtt_in(size_t len, obda_pipe_outcome_t *out)
{
    return obda_pipe_handle_mqtt(&g_pipe, TOPIC_CMD, strlen(TOPIC_CMD), (const uint8_t *)g_text, len, out);
}

/* kid-table-v1.json "vectors"[i]: the exact envelope bytes as the server sends them. */
static size_t admin_vector(unsigned i)
{
    uint32_t list = vec_get(&g_kids, 0u, "vectors");
    uint32_t c = g_kids.doc.nodes[list].first_child;
    for (unsigned k = 0u; k < i; k++) {
        c = g_kids.doc.nodes[c].next;
    }
    vec_cstr(&g_kids, c, "envelope", g_text, sizeof g_text);
    /* The server signed it at issued_at: its clock (g_wall) is at least there (section 10.1). */
    uint32_t issued_at = (uint32_t)vec_int(&g_kids, vec_get(&g_kids, c, "payload"), "issued_at");
    if (g_wall < issued_at) {
        g_wall = issued_at;
    }
    return strlen(g_text);
}

enum { KV_CLAIM, KV_UNBIND, KV_TRANSFER, KV_ROLES, KV_EMPTY, KV_EIGHT, KV_LOST, KV_U32 };

/* A kid table (kids = the JSON array's contents) signed with the vectors' test server key. */
static size_t admin_signed_at(const char *device_id, uint32_t table_ver, const char *kids, uint32_t issued_at,
                              uint32_t expires_at)
{
    char payload[1024];
    uint8_t sig[64];
    char sig_text[90];
    snprintf(payload, sizeof payload,
             "{\"device_id\":\"%s\",\"expires_at\":%lu,\"issued_at\":%lu,\"kids\":[%s],"
             "\"table_ver\":%lu,\"type\":\"kid_table\",\"v\":1}",
             device_id, (unsigned long)expires_at, (unsigned long)issued_at, kids, (unsigned long)table_ver);
    TEST_ASSERT_EQUAL_INT(1, test_p256_sign(g_sk, (const uint8_t *)payload, strlen(payload), sig));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_b64url_encode(sig, sizeof sig, sig_text, sizeof sig_text, NULL));
    int n = snprintf(g_text, sizeof g_text, "{\"payload\":%s,\"sig\":\"%s\"}", payload, sig_text);
    TEST_ASSERT_TRUE(n > 0 && (size_t)n < sizeof g_text);
    return (size_t)n;
}

static size_t admin_signed(const char *device_id, uint32_t table_ver, const char *kids)
{
    return admin_signed_at(device_id, table_ver, kids, 1765000600u, 1765000900u);
}

static obda_pipe_disposition_t admin_in(size_t len, obda_pipe_outcome_t *out)
{
    return obda_pipe_handle_mqtt(&g_pipe, TOPIC_ADMIN, strlen(TOPIC_ADMIN), (const uint8_t *)g_text, len, out);
}

/* Publish idx is an admin ack with exactly these bytes. */
static void expect_admin_ack(unsigned idx, const char *json)
{
    TEST_ASSERT_TRUE(idx < g_pub_out);
    TEST_ASSERT_EQUAL_STRING(TOPIC_ADMIN_ACK, g_pub_topic[idx]);
    TEST_ASSERT_EQUAL_STRING(json, g_pub_payload[idx]);
}

static const obda_pipe_kid_t *table_kid(const char *kid)
{
    for (size_t i = 0u; i < OBDA_PIPE_MAX_KIDS; i++) {
        if (g_pipe.durable.kids[i].used && strcmp(g_pipe.durable.kids[i].kid, kid) == 0) {
            return &g_pipe.durable.kids[i];
        }
    }
    return NULL;
}

static size_t table_size(void)
{
    size_t n = 0u;
    for (size_t i = 0u; i < OBDA_PIPE_MAX_KIDS; i++) {
        n += g_pipe.durable.kids[i].used ? 1u : 0u;
    }
    return n;
}

/* ---- SMS ---- */

static void test_sms_helper_matches_the_vectors(void)
{
    TEST_ASSERT_EQUAL_STRING("1.LCK.7f3a1.142.1727600000.8pzbS0LaU3lMGvKVZPf5Cg",
                             make_sms("LCK", 142u, 1727600000u, g_k_user));
}

/* All eight SMS vectors, in order, through the whole pipeline. */
static void test_sms_vectors_end_to_end(void)
{
    static const struct {
        const char *status;
        const char *data;
        bool executed;
    } want[] = {
        {"OK", "-", true},                           /* LCK: verified profile action, wake frame */
        {"OK", "v12.6,L1,E0", true},                 /* STA */
        {"OK", "47.9184,106.9177", true},            /* GPS */
        {"OK", "-", true},                           /* UNL: engine off for long enough */
        {"UNSUPPORTED", "UNSUPPORTED_PROFILE", false}, /* MFD: fixture action not verified */
        {"UNSUPPORTED", "WAKE_REQUIRED", false},     /* MUF: no wake frame, ignition off */
        {"PRECOND", "GARAGE_ACK_MISSING", false},    /* EST: SMS has no garage acknowledgement */
        {"PRECOND", "NOT_REMOTE_STARTED", false},    /* ESP: no remote-start session */
    };
    uint32_t list = vec_get(&g_sms, 0u, "vectors");
    unsigned i = 0u;
    unsigned executed = 0u;
    for (uint32_t c = g_sms.doc.nodes[list].first_child; c != OBDA_JSON_NONE; c = g_sms.doc.nodes[c].next, i++) {
        advance(11000u); /* clear of the class cooldowns and the 6 / 60 s rate limit */
        char text[OBDA_SMS_MAX_LEN + 1];
        char code[4];
        vec_cstr(&g_sms, c, "sms", text, sizeof text);
        vec_cstr(&g_sms, c, "cmd", code, sizeof code);
        uint32_t ctr = (uint32_t)vec_int(&g_sms, c, "ctr");
        /* UNL and EST need a trusted clock (section 10.5), here set to the vector's own ts; the
         * others run without one (ESP's ts, 2^32 - 1, would be outside any window). */
        g_wall_trusted = strcmp(code, "UNL") == 0 || strcmp(code, "EST") == 0;
        if (g_wall_trusted) {
            g_wall = (uint32_t)vec_int(&g_sms, c, "ts");
        }
        obda_pipe_outcome_t out;
        obda_pipe_disposition_t d = sms_in(text, &out);
        TEST_ASSERT_EQUAL_INT(OBDA_SMS_OK, out.sms_result);
        TEST_ASSERT_EQUAL_INT(want[i].executed ? OBDA_PIPE_EXECUTED : OBDA_PIPE_REJECTED, d);
        TEST_ASSERT_TRUE(out.reply_sent);
        expect_reply(i, code, ctr, want[i].status, want[i].data);
        TEST_ASSERT_EQUAL_UINT32(ctr, g_mem.durable.kids[0].last_ctr); /* committed to the store */
        if (want[i].executed) {
            executed++;
        }
        TEST_ASSERT_EQUAL_UINT(executed, g_exec_calls);
    }
    TEST_ASSERT_EQUAL_UINT(8u, i);
    TEST_ASSERT_EQUAL_UINT(8u, g_sms_out);
    /* The OK replies are byte-identical to sms-v1.json reply_vectors. */
    TEST_ASSERT_EQUAL_STRING("1.R.LCK.142.OK.-.EbMVnpBjD6vKjwDAdqXTXQ", g_sms_text[0]);
    TEST_ASSERT_EQUAL_STRING("1.R.STA.143.OK.v12.6,L1,E0._OLum97UgZVa-arTMEuHRQ", g_sms_text[1]);
    TEST_ASSERT_EQUAL_STRING("1.R.GPS.144.OK.47.9184,106.9177.IdTGyMpyfp6KqjeTqSbwLw", g_sms_text[2]);
}

static void test_sms_lock_plan_reaches_the_executor(void)
{
    obda_pipe_outcome_t out;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(make_sms("LCK", 142u, 0u, g_k_user), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_CMD_LOCK, g_exec_last);
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_CAN_STEPS, g_exec_kind);
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(make_sms("STA", 143u, 0u, g_k_user), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_NONE, g_exec_kind); /* STATUS: no vehicle I/O */
}

static void test_sms_replay_is_dropped_without_reply(void)
{
    const char *text = "1.LCK.7f3a1.142.1727600000.8pzbS0LaU3lMGvKVZPf5Cg";
    obda_pipe_outcome_t out;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(text, &out));
    advance(10000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_in(text, &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_REPLAY, out.sms_result);
    /* An older counter too. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_in(make_sms("STA", 100u, 0u, g_k_user), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_REPLAY, out.sms_result);
    TEST_ASSERT_EQUAL_UINT(1u, g_exec_calls);
    TEST_ASSERT_EQUAL_UINT(1u, g_sms_out);
    /* The counter survives a reboot, cold or warm. */
    reboot(true);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_in(text, &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_REPLAY, out.sms_result);
    TEST_ASSERT_EQUAL_UINT(1u, g_exec_calls);
}

/* sms-v1.json negative vectors through the pipeline, each with its own context. */
static void test_sms_negative_vectors(void)
{
    obda_pipe_outcome_t out;
    uint32_t list = vec_get(&g_sms, 0u, "negative_vectors");
    unsigned seen = 0u;
    for (uint32_t c = g_sms.doc.nodes[list].first_child; c != OBDA_JSON_NONE; c = g_sms.doc.nodes[c].next) {
        size_t name_len;
        size_t elen;
        size_t len;
        const char *name = vec_str(&g_sms, c, "name", &name_len);
        const char *expect = vec_str(&g_sms, c, "expect", &elen);
        const char *text = vec_str(&g_sms, c, "sms", &len);
        uint32_t cx = vec_get(&g_sms, c, "context");
        char message[128];
        snprintf(message, sizeof message, "%.*s", (int)name_len, name);

        obda_pipe_deinit(&g_pipe);
        uint32_t last = (uint32_t)vec_int(&g_sms, cx, "last_ctr");
        g_mem.durable.kids[0].last_ctr = last;
        g_mem.durable.kids[0].revoked = vec_bool(&g_sms, cx, "revoked");
        obda_auth_senders_init(&g_mem.vol.senders); /* each vector alone: no lockout from earlier BAD_MACs */
        advance(61000u);
        TEST_ASSERT_EQUAL_INT(OBDA_OK, start());
        g_wall_trusted = vec_bool(&g_sms, cx, "clock_trusted");
        g_wall = (uint32_t)vec_int(&g_sms, cx, "now");
        reset_outputs();

        obda_pipe_disposition_t d = obda_pipe_handle_sms(&g_pipe, text, len, false, &out);
        const char *got = obda_sms_result_name(out.sms_result);
        TEST_ASSERT_EQUAL_UINT_MESSAGE(elen, strlen(got), message);
        TEST_ASSERT_EQUAL_MEMORY_MESSAGE(expect, got, elen, message);
        switch (out.sms_result) {
        case OBDA_SMS_OK:
            TEST_ASSERT_EQUAL_INT_MESSAGE(OBDA_PIPE_EXECUTED, d, message);
            TEST_ASSERT_EQUAL_UINT_MESSAGE(1u, g_exec_calls, message);
            TEST_ASSERT_EQUAL_UINT_MESSAGE(1u, g_sms_out, message);
            TEST_ASSERT_TRUE_MESSAGE(g_mem.durable.kids[0].last_ctr > last, message);
            break;
        case OBDA_SMS_EXPIRED:
            TEST_ASSERT_EQUAL_INT_MESSAGE(OBDA_PIPE_REJECTED, d, message);
            TEST_ASSERT_EQUAL_UINT_MESSAGE(0u, g_exec_calls, message);
            TEST_ASSERT_EQUAL_UINT_MESSAGE(1u, g_sms_out, message);
            TEST_ASSERT_TRUE_MESSAGE(strstr(g_sms_text[0], ".DENIED.EXPIRED.") != NULL, message);
            TEST_ASSERT_TRUE_MESSAGE(g_mem.durable.kids[0].last_ctr > last, message);
            break;
        default: /* FORMAT, UNKNOWN_KID, REVOKED, BAD_MAC, REPLAY: no reply, nothing stored */
            TEST_ASSERT_EQUAL_INT_MESSAGE(OBDA_PIPE_DROPPED, d, message);
            TEST_ASSERT_EQUAL_UINT_MESSAGE(0u, g_exec_calls, message);
            TEST_ASSERT_EQUAL_UINT_MESSAGE(0u, g_sms_out, message);
            TEST_ASSERT_EQUAL_UINT_MESSAGE(last, g_mem.durable.kids[0].last_ctr, message);
            break;
        }
        seen++;
    }
    TEST_ASSERT_EQUAL_UINT(38u, seen);
}

static void test_sms_unauthenticated_messages_are_dropped(void)
{
    obda_pipe_outcome_t out;
    /* Truncated by the modem, or over 160 chars. */
    const char *ok = "1.LCK.7f3a1.142.1727600000.8pzbS0LaU3lMGvKVZPf5Cg";
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, obda_pipe_handle_sms(&g_pipe, ok, strlen(ok), true, &out));
    char longer[200];
    memset(longer, 'A', sizeof longer);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, obda_pipe_handle_sms(&g_pipe, longer, sizeof longer, false, &out));
    TEST_ASSERT_EQUAL_UINT(0u, g_sms_out);
    TEST_ASSERT_EQUAL_UINT(141u, g_mem.durable.kids[0].last_ctr);
}

static void test_sms_bad_mac_lockout(void)
{
    static const uint8_t wrong[32] = {1};
    obda_pipe_outcome_t out;
    /* A stranger (who sees the kid in clear text) sends 5 junk SMS for the owner's kid. */
    for (uint32_t i = 0u; i < OBDA_AUTH_MAX_FAILS; i++) {
        TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_from("+97688000001", make_sms("LCK", 142u + i, 0u, wrong), &out));
        TEST_ASSERT_EQUAL_INT(OBDA_SMS_BAD_MAC, out.sms_result);
    }
    /* That sender is locked: even a valid message from it is dropped before its MAC is checked. */
    const char *good = make_sms("LCK", 142u, 0u, g_k_user);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_from("+97688000001", good, &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_INTERNAL, out.sms_result); /* never verified */
    TEST_ASSERT_EQUAL_UINT(0u, g_exec_calls);
    TEST_ASSERT_EQUAL_UINT32(141u, g_mem.durable.kids[0].last_ctr);
    /* The owner's own number is not locked out: the kid still works. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_from("+97699000000", good, &out));
    expect_reply(0u, "LCK", 142u, "OK", "-");
    /* The stranger's lock ends after 15 min, and a warm restart keeps it until then. */
    reboot(false);
    advance(OBDA_AUTH_LOCKOUT_MS - 1000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_from("+97688000001", make_sms("STA", 143u, 0u, g_k_user), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_INTERNAL, out.sms_result);
    advance(2000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_from("+97688000001", make_sms("STA", 143u, 0u, g_k_user), &out));
    /* The lock table holds a keyed tag, never the number. */
    const uint8_t *raw = (const uint8_t *)&g_mem.vol;
    for (size_t i = 0u; i + 11u <= sizeof g_mem.vol; i++) {
        TEST_ASSERT_FALSE(memcmp(raw + i, "97688000001", 11u) == 0);
    }
}

static void test_sms_lockout_ends_with_a_cold_boot(void)
{
    static const uint8_t wrong[32] = {1};
    obda_pipe_outcome_t out;
    for (uint32_t i = 0u; i < OBDA_AUTH_MAX_FAILS; i++) {
        sms_from("+97688000001", make_sms("LCK", 142u + i, 0u, wrong), &out);
    }
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_from("+97688000001", make_sms("STA", 142u, 0u, g_k_user), &out));
    reboot(true); /* RTC memory lost: no lock (cutting the power needs the car) */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_from("+97688000001", make_sms("STA", 142u, 0u, g_k_user), &out));
}

static void test_sms_good_mac_resets_the_failure_run(void)
{
    static const uint8_t wrong[32] = {1};
    obda_pipe_outcome_t out;
    for (uint32_t i = 0u; i < OBDA_AUTH_MAX_FAILS - 1u; i++) {
        sms_from("+97699000000", make_sms("STA", 500u + i, 0u, wrong), &out);
    }
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_from("+97699000000", make_sms("STA", 142u, 0u, g_k_user), &out));
    advance(2000u);
    sms_from("+97699000000", make_sms("STA", 600u, 0u, wrong), &out);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_from("+97699000000", make_sms("STA", 143u, 0u, g_k_user), &out));
}

static void test_sms_global_cap_spares_proven_senders(void)
{
    static const uint8_t wrong[32] = {1};
    obda_pipe_outcome_t out;
    char sender[24];
    /* The owner's number has sent a valid SMS before. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_from("+97699000000", make_sms("STA", 142u, 0u, g_k_user), &out));
    /* Junk from many numbers (each below its own lock) reaches the global cap. */
    for (uint32_t i = 0u; i < OBDA_AUTH_GLOBAL_MAX_FAILS; i++) {
        snprintf(sender, sizeof sender, "+9768800%04lu", (unsigned long)i);
        TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_from(sender, make_sms("LCK", 900u + i, 0u, wrong), &out));
        TEST_ASSERT_EQUAL_INT(OBDA_SMS_BAD_MAC, out.sms_result);
    }
    /* An unproven number is no longer verified, even with a valid MAC ... */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_from("+97677000000", make_sms("STA", 143u, 0u, g_k_user), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_INTERNAL, out.sms_result);
    /* ... but the owner's proven number still is. */
    advance(2000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_from("+97699000000", make_sms("STA", 144u, 0u, g_k_user), &out));
    /* The window ends after 15 min. */
    advance(OBDA_AUTH_LOCKOUT_MS);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_from("+97677000000", make_sms("STA", 145u, 0u, g_k_user), &out));
}

static void test_sms_expired_commits_the_counter_and_answers_denied(void)
{
    g_wall_trusted = true;
    g_wall = 1727600000u + OBDA_SMS_TS_WINDOW_S + 1u;
    obda_pipe_outcome_t out;
    const char *text = "1.LCK.7f3a1.142.1727600000.8pzbS0LaU3lMGvKVZPf5Cg";
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, sms_in(text, &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_EXPIRED, out.sms_result);
    EXPECT_REASON("EXPIRED", out);
    expect_reply(0u, "LCK", 142u, "DENIED", "EXPIRED");
    TEST_ASSERT_EQUAL_UINT32(142u, g_mem.durable.kids[0].last_ctr);
    TEST_ASSERT_EQUAL_UINT(0u, g_exec_calls);
    /* Later, with an untrusted clock, the same SMS is a replay: never run. */
    g_wall_trusted = false;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_in(text, &out));
    TEST_ASSERT_EQUAL_INT(0u, g_exec_calls);
}

static void test_sms_rate_limit_per_kid(void)
{
    obda_pipe_outcome_t out;
    for (uint32_t i = 0u; i < OBDA_RATE_KID_MAX; i++) {
        TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(make_sms("STA", 142u + i, 0u, g_k_user), &out));
        advance(2000u);
    }
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, sms_in(make_sms("STA", 150u, 0u, g_k_user), &out));
    EXPECT_REASON("RATE_LIMITED", out);
    expect_reply(OBDA_RATE_KID_MAX, "STA", 150u, "BUSY", "RATE_LIMITED");
    TEST_ASSERT_EQUAL_UINT(OBDA_RATE_KID_MAX, g_exec_calls);
    /* The window survives deep sleep ... */
    reboot(false);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, sms_in(make_sms("STA", 151u, 0u, g_k_user), &out));
    /* ... and opens again after 60 s. */
    advance(OBDA_RATE_KID_WINDOW_MS);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(make_sms("STA", 152u, 0u, g_k_user), &out));
}

static void test_sms_role_is_checked(void)
{
    g_pipe.durable.kids[0].role = OBDA_ROLE_VIEWER;
    obda_pipe_outcome_t out;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, sms_in(make_sms("LCK", 142u, 0u, g_k_user), &out));
    expect_reply(0u, "LCK", 142u, "DENIED", "ROLE");
    advance(2000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(make_sms("GPS", 143u, 0u, g_k_user), &out));
    g_pipe.durable.kids[0].role = OBDA_ROLE_NONE;
    advance(2000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, sms_in(make_sms("STA", 144u, 0u, g_k_user), &out));
    EXPECT_REASON("ROLE", out);
    TEST_ASSERT_EQUAL_UINT(1u, g_exec_calls);
}

static void test_sms_interlock_denials(void)
{
    obda_pipe_outcome_t out;
    g_veh.vehicle_speed.kmh_x10 = 120u; /* moving */
    g_wall_trusted = true; /* UNL needs a trusted clock and its ts (section 10.5, 10.6) */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, sms_in(make_sms("UNL", 142u, g_wall, g_k_user), &out));
    expect_reply(0u, "UNL", 142u, "PRECOND", "SPEED_NOT_ZERO");
    advance(3000u);
    memset(&g_veh, 0, sizeof g_veh); /* nothing read: unknown = unsafe */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, sms_in(make_sms("LCK", 143u, 0u, g_k_user), &out));
    expect_reply(1u, "LCK", 143u, "PRECOND", "SPEED_UNKNOWN");
    advance(3000u);
    good_vehicle();
    g_veh.power_state = OBDA_POWER_CUTOFF;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, sms_in(make_sms("LCK", 144u, 0u, g_k_user), &out));
    EXPECT_REASON("POWER_CUTOFF", out);
    TEST_ASSERT_EQUAL_UINT(0u, g_exec_calls);
    /* Body class cooldown (2 s) right after a lock. */
    g_veh.power_state = OBDA_POWER_STANDBY;
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(make_sms("LCK", 145u, 0u, g_k_user), &out));
    advance(500u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, sms_in(make_sms("LCK", 146u, 0u, g_k_user), &out));
    expect_reply(4u, "LCK", 146u, "BUSY", "COOLDOWN");
}

static void test_sms_counter_not_stored_means_nothing_runs(void)
{
    g_mem.fail_save = true;
    obda_pipe_outcome_t out;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, sms_in(make_sms("LCK", 142u, 0u, g_k_user), &out));
    expect_reply(0u, "LCK", 142u, "ERROR", "STORAGE");
    TEST_ASSERT_EQUAL_UINT(0u, g_exec_calls);
    /* RAM still moved on: the same SMS cannot run in this session. */
    g_mem.fail_save = false;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_in(make_sms("LCK", 142u, 0u, g_k_user), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_REPLAY, out.sms_result);
}

static void test_executor_results(void)
{
    obda_pipe_outcome_t out;
    g_exec_status = OBDA_SMS_STATUS_ERROR;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(make_sms("LCK", 142u, 0u, g_k_user), &out));
    expect_reply(0u, "LCK", 142u, "ERROR", "EXEC_FAILED");
    advance(3000u);
    g_exec_status = OBDA_SMS_STATUS_OK;
    g_exec_data_override = "bad data!"; /* outside the reply charset */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(make_sms("STA", 143u, 0u, g_k_user), &out));
    expect_reply(1u, "STA", 143u, "ERROR", "EXEC_FAILED");
    advance(3000u);
    g_exec_data_override = NULL;
    g_exec_status = OBDA_SMS_STATUS_PRECOND; /* not a status an executor may return */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(make_sms("GPS", 144u, 0u, g_k_user), &out));
    expect_reply(2u, "GPS", 144u, "ERROR", "EXEC_FAILED");
    advance(3000u);
    g_exec_status = OBDA_SMS_STATUS_UNSUPPORTED;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(make_sms("STA", 145u, 0u, g_k_user), &out));
    expect_reply(3u, "STA", 145u, "UNSUPPORTED", "EXEC_UNSUPPORTED");
}

/* ---- MQTT ---- */

static void test_mqtt_vectors_end_to_end(void)
{
    obda_pipe_outcome_t out;
    /* LOCK, ctr 1024 */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, mqtt_in(mqtt_vector(0u), &out));
    TEST_ASSERT_EQUAL_UINT(2u, g_pub_out);
    TEST_ASSERT_EQUAL_STRING(TOPIC_ACK, g_pub_topic[0]);
    /* Untrusted clock: ts 0. The signed cmd and ctr in both replies. */
    TEST_ASSERT_EQUAL_STRING("{\"cmd\":\"LOCK\",\"cmd_id\":\"3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f\",\"ctr\":1024,"
                             "\"status\":\"RECEIVED\",\"ts\":0,\"v\":1}",
                             g_pub_payload[0]);
    expect_golden(0u, "lock_ack");
    TEST_ASSERT_EQUAL_STRING(TOPIC_RESULT, g_pub_topic[1]);
    expect_golden(1u, "lock_result");
    TEST_ASSERT_EQUAL_UINT32(1024u, g_mem.durable.mqtt_last_ctr);
    TEST_ASSERT_EQUAL_INT(OBDA_CMD_LOCK, g_exec_last);

    /* ENGINE_START, ctr 1025, signed 60 s later: params has run_minutes only, no garage
     * acknowledgement. A trusted clock (ENGINE_START needs it, section 10.5) gives ts. */
    advance(60000u);
    g_wall_trusted = true;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, mqtt_in(mqtt_vector(1u), &out));
    expect_golden(2u, "engine_start_ack");
    expect_golden(3u, "engine_start_precond");

    /* STATUS, ctr 1026, signed 40 s later: data in the result, ts from the trusted clock. */
    advance(40000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, mqtt_in(mqtt_vector(2u), &out));
    expect_golden(4u, "status_ack");
    /* The executor gave vbat_mv, locked, engine: published in key order. */
    expect_golden(5u, "status_result");
    TEST_ASSERT_EQUAL_UINT(2u, g_exec_calls);
    TEST_ASSERT_EQUAL_UINT32(1026u, g_mem.durable.mqtt_last_ctr);
}

static void test_mqtt_redelivery_resends_the_cached_result(void)
{
    obda_pipe_outcome_t out;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, mqtt_in(mqtt_vector(0u), &out));
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_RESENT, mqtt_in(mqtt_vector(0u), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_REPLAY, out.mqtt_result);
    TEST_ASSERT_EQUAL_UINT(1u, g_exec_calls);
    TEST_ASSERT_EQUAL_UINT(3u, g_pub_out);
    TEST_ASSERT_EQUAL_STRING(TOPIC_RESULT, g_pub_topic[2]);
    expect_golden(2u, "lock_result_replay");
    /* The cache is durable: a redelivery after a cold boot is answered the same way. */
    reboot(true);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_RESENT, mqtt_in(mqtt_vector(0u), &out));
    TEST_ASSERT_EQUAL_UINT(1u, g_exec_calls);
    expect_golden(3u, "lock_result_replay");
    /* A refused command is cached with its reason; the location data of a LOCATE is not kept. */
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED,
                          mqtt_in(mqtt_signed("LOCATE", "11111111-1111-4111-8111-111111111111", 1100u, "7f3a1", "{}"),
                                  &out));
    TEST_ASSERT_TRUE(strstr(g_pub_payload[g_pub_out - 1u], "\"lat_e7\":479184000") != NULL);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_RESENT, mqtt_in(strlen(g_text), &out));
    TEST_ASSERT_EQUAL_STRING("{\"cmd\":\"LOCATE\",\"cmd_id\":\"11111111-1111-4111-8111-111111111111\",\"ctr\":1100,"
                             "\"replay\":true,\"status\":\"OK\",\"ts\":0,\"v\":1}",
                             g_pub_payload[g_pub_out - 1u]);
}

static void test_mqtt_same_cmd_id_with_a_new_counter_never_runs_twice(void)
{
    obda_pipe_outcome_t out;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, mqtt_in(mqtt_vector(0u), &out));
    advance(3000u);
    size_t len = mqtt_signed("LOCK", "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f", 1030u, "7f3a1", "{}");
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_RESENT, mqtt_in(len, &out));
    TEST_ASSERT_EQUAL_UINT(1u, g_exec_calls);
    TEST_ASSERT_EQUAL_UINT32(1030u, g_mem.durable.mqtt_last_ctr);
    /* The resent result names the command and counter it answered (1024), not the new one. */
    expect_golden(2u, "lock_result_replay");
}

static void test_mqtt_replay_outside_the_cache_is_denied(void)
{
    g_pipe.durable.mqtt_last_ctr = 2000u;
    obda_pipe_outcome_t out;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, mqtt_in(mqtt_vector(0u), &out));
    EXPECT_REASON("REPLAY", out);
    expect_golden(0u, "lock_replay_denied");
    TEST_ASSERT_EQUAL_UINT(1u, g_pub_out); /* no ack */
    TEST_ASSERT_EQUAL_UINT(0u, g_exec_calls);
}

/* mqtt-v1.json negative vectors through the pipeline, each with its own context. */
static void test_mqtt_negative_vectors(void)
{
    uint32_t list = vec_get(&g_mqtt, 0u, "negative_vectors");
    unsigned seen = 0u;
    for (uint32_t c = g_mqtt.doc.nodes[list].first_child; c != OBDA_JSON_NONE; c = g_mqtt.doc.nodes[c].next) {
        size_t name_len;
        size_t elen;
        const char *name = vec_str(&g_mqtt, c, "name", &name_len);
        const char *expect = vec_str(&g_mqtt, c, "expect", &elen);
        uint32_t cx = vec_get(&g_mqtt, c, "context");
        const obda_json_node_t *env = &g_mqtt.doc.nodes[vec_get(&g_mqtt, c, "envelope")];
        char message[128];
        snprintf(message, sizeof message, "%.*s", (int)name_len, name);

        obda_pipe_deinit(&g_pipe);
        g_mem.durable.mqtt_last_ctr = (uint32_t)vec_int(&g_mqtt, cx, "last_ctr");
        memset(g_mem.durable.cache, 0, sizeof g_mem.durable.cache);
        advance(61000u);
        TEST_ASSERT_EQUAL_INT(OBDA_OK, start());
        g_wall_trusted = vec_bool(&g_mqtt, cx, "clock_trusted");
        g_wall = (uint32_t)vec_int(&g_mqtt, cx, "now");
        reset_outputs();

        obda_pipe_outcome_t out;
        obda_pipe_disposition_t d = obda_pipe_handle_mqtt(&g_pipe, TOPIC_CMD, strlen(TOPIC_CMD),
                                                          (const uint8_t *)&g_mqtt.text[env->src_off], env->src_len, &out);
        const char *got = obda_mqtt_result_name(out.mqtt_result);
        TEST_ASSERT_EQUAL_UINT_MESSAGE(elen, strlen(got), message);
        TEST_ASSERT_EQUAL_MEMORY_MESSAGE(expect, got, elen, message);
        switch (out.mqtt_result) {
        case OBDA_MQTT_OK:
            TEST_ASSERT_EQUAL_INT_MESSAGE(OBDA_PIPE_EXECUTED, d, message);
            TEST_ASSERT_EQUAL_UINT_MESSAGE(1u, g_exec_calls, message);
            TEST_ASSERT_EQUAL_UINT_MESSAGE(2u, g_pub_out, message);
            break;
        case OBDA_MQTT_WRONG_DEVICE:
        case OBDA_MQTT_REPLAY:
        case OBDA_MQTT_EXPIRED:
            TEST_ASSERT_EQUAL_INT_MESSAGE(OBDA_PIPE_REJECTED, d, message);
            TEST_ASSERT_EQUAL_UINT_MESSAGE(0u, g_exec_calls, message);
            TEST_ASSERT_EQUAL_UINT_MESSAGE(1u, g_pub_out, message);
            TEST_ASSERT_TRUE_MESSAGE(strstr(g_pub_payload[0], "\"status\":\"DENIED\"") != NULL, message);
            TEST_ASSERT_TRUE_MESSAGE(strstr(g_pub_payload[0], got) != NULL, message);
            break;
        default: /* FORMAT, BAD_SIGNATURE, SCHEMA: no reply at all */
            TEST_ASSERT_EQUAL_INT_MESSAGE(OBDA_PIPE_DROPPED, d, message);
            TEST_ASSERT_EQUAL_UINT_MESSAGE(0u, g_exec_calls, message);
            TEST_ASSERT_EQUAL_UINT_MESSAGE(0u, g_pub_out, message);
            break;
        }
        /* Only a new counter is stored (OK and EXPIRED). */
        uint32_t want_ctr = (out.mqtt_result == OBDA_MQTT_OK || out.mqtt_result == OBDA_MQTT_EXPIRED)
                                ? 1024u
                                : (uint32_t)vec_int(&g_mqtt, cx, "last_ctr");
        TEST_ASSERT_EQUAL_UINT_MESSAGE(want_ctr, g_mem.durable.mqtt_last_ctr, message);
        seen++;
    }
    TEST_ASSERT_EQUAL_UINT(24u, seen);
}

static void test_mqtt_kid_checks(void)
{
    obda_pipe_outcome_t out;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED,
                          mqtt_in(mqtt_signed("LOCK", "22222222-2222-4222-8222-222222222222", 1001u, "zz9", "{}"), &out));
    EXPECT_REASON("UNKNOWN_KID", out);
    g_pipe.durable.kids[0].revoked = true;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED,
                          mqtt_in(mqtt_signed("LOCK", "22222222-2222-4222-8222-222222222223", 1002u, "7f3a1", "{}"),
                                  &out));
    EXPECT_REASON("REVOKED", out);
    g_pipe.durable.kids[0].revoked = false;
    g_pipe.durable.kids[0].role = OBDA_ROLE_DRIVER;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED,
                          mqtt_in(mqtt_signed("ENGINE_START", "22222222-2222-4222-8222-222222222224", 1003u, "7f3a1",
                                              "{\"garage_ack\":true}"),
                                  &out));
    EXPECT_REASON("ROLE", out);
    TEST_ASSERT_EQUAL_UINT(0u, g_exec_calls);
}

static void test_mqtt_engine_start_with_garage_ack(void)
{
    g_wall_trusted = true; /* ENGINE_START needs a trusted clock (section 10.5) */
    obda_pipe_outcome_t out;
    size_t len = mqtt_signed("ENGINE_START", "33333333-3333-4333-8333-333333333333", 1001u, "7f3a1",
                             "{\"garage_ack\":true,\"run_minutes\":10}");
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, mqtt_in(len, &out));
    TEST_ASSERT_EQUAL_INT(OBDA_CMD_ENGINE_START, g_exec_last);
    TEST_ASSERT_TRUE(g_pipe.vol.history.remote_active); /* the session is open ... */
    TEST_ASSERT_TRUE(g_mem.vol.history.remote_active);  /* ... and in RTC memory */
    /* ENGINE_STOP of that session is allowed (no cooldown for ENGINE_STOP). */
    advance(5000u);
    g_veh.engine_running = (obda_il_flag_t){OBDA_YES, g_now};
    g_veh.engine_off_since_valid = false;
    len = mqtt_signed("ENGINE_STOP", "33333333-3333-4333-8333-333333333334", 1002u, "7f3a1", "{}");
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, mqtt_in(len, &out));
    TEST_ASSERT_EQUAL_INT(OBDA_CMD_ENGINE_STOP, g_exec_last);
    /* finding B: the session stays open until the engine reads off */
    TEST_ASSERT_TRUE(g_pipe.vol.history.remote_active);
    TEST_ASSERT_TRUE(g_pipe.vol.history.stop_attempted);
    /* garage_ack false or of the wrong type is no acknowledgement. */
    advance(120000u);
    good_vehicle();
    bool ran = true;
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_ENDED_ENGINE_OFF, obda_pipe_tick(&g_pipe, &ran));
    TEST_ASSERT_FALSE(ran);
    len = mqtt_signed("ENGINE_START", "33333333-3333-4333-8333-333333333335", 1003u, "7f3a1", "{\"garage_ack\":false}");
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, mqtt_in(len, &out));
    EXPECT_REASON("GARAGE_ACK_MISSING", out);
    len = mqtt_signed("ENGINE_START", "33333333-3333-4333-8333-333333333336", 1004u, "7f3a1", "{\"garage_ack\":\"yes\"}");
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, mqtt_in(len, &out));
    EXPECT_REASON("GARAGE_ACK_MISSING", out);
}

static void test_cold_boot_blocks_engine_start_and_stop(void)
{
    g_wall_trusted = true; /* ENGINE_START needs a trusted clock (section 10.5) */
    obda_pipe_outcome_t out;
    size_t len = mqtt_signed("ENGINE_START", "44444444-4444-4444-8444-444444444444", 1001u, "7f3a1",
                             "{\"garage_ack\":true}");
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, mqtt_in(len, &out));
    /* Power loss: the session and the start history are gone. */
    reboot(true);
    TEST_ASSERT_TRUE(g_pipe.cold_boot);
    g_veh.engine_running = (obda_il_flag_t){OBDA_YES, g_now};
    g_veh.engine_off_since_valid = false;
    len = mqtt_signed("ENGINE_STOP", "44444444-4444-4444-8444-444444444445", 1002u, "7f3a1", "{}");
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, mqtt_in(len, &out));
    EXPECT_REASON("NOT_REMOTE_STARTED", out); /* never stop an engine we do not know we started */
    good_vehicle();
    advance(2000u);
    len = mqtt_signed("ENGINE_START", "44444444-4444-4444-8444-444444444446", 1003u, "7f3a1", "{\"garage_ack\":true}");
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, mqtt_in(len, &out));
    EXPECT_REASON("START_HISTORY_UNKNOWN", out);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_BUSY, out.status);
    TEST_ASSERT_EQUAL_UINT(1u, g_exec_calls);
}

static void test_other_topics_and_bad_input_are_dropped(void)
{
    obda_pipe_outcome_t out;
    size_t len = mqtt_vector(0u);
    static const char *const topics[] = {"v1/dev/OBDA0000000001/admin", "v1/dev/OBDA0000000002/cmd",
                                         "v1/dev/OBDA0000000001/cmd/x", "v1/dev/OBDA000000000/cmd", ""};
    for (size_t i = 0u; i < sizeof topics / sizeof topics[0]; i++) {
        TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, obda_pipe_handle_mqtt(&g_pipe, topics[i], strlen(topics[i]),
                                                                       (const uint8_t *)g_text, len, &out));
    }
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, obda_pipe_handle_mqtt(&g_pipe, TOPIC_CMD, strlen(TOPIC_CMD), NULL, 0u, &out));
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, obda_pipe_handle_mqtt(NULL, TOPIC_CMD, strlen(TOPIC_CMD),
                                                                   (const uint8_t *)g_text, len, &out));
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, obda_pipe_handle_sms(NULL, "x", 1u, false, &out));
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, obda_pipe_handle_sms(&g_pipe, NULL, 0u, false, NULL));
    TEST_ASSERT_EQUAL_UINT(0u, g_pub_out);
    TEST_ASSERT_EQUAL_UINT(0u, g_exec_calls);
}

static void test_mqtt_bad_result_data_is_an_error(void)
{
    obda_pipe_outcome_t out;
    g_exec_bad_field = true; /* key outside [a-z0-9_] */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED,
                          mqtt_in(mqtt_signed("STATUS", "55555555-5555-4555-8555-555555555555", 1027u, "7f3a1", "{}"), &out));
    EXPECT_REASON("EXEC_FAILED", out);
    expect_golden(1u, "status_exec_failed");
}

static void test_mqtt_locate_with_negative_coordinates(void)
{
    obda_pipe_outcome_t out;
    g_exec_data_override = "47.9184,-106.9177";
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED,
                          mqtt_in(mqtt_signed("LOCATE", "99999999-9999-4999-8999-999999999999", 1001u, "7f3a1", "{}"), &out));
    expect_golden(1u, "locate_result");
}

static void test_mqtt_counter_and_cache_are_saved_separately(void)
{
    obda_pipe_outcome_t out;
    unsigned before = g_mem.durable_saves;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, mqtt_in(mqtt_vector(0u), &out));
    TEST_ASSERT_EQUAL_UINT(before + 2u, g_mem.durable_saves); /* counter before the run, cache after */
    TEST_ASSERT_EQUAL_UINT32(OBDA_PIPE_SAVE_CACHE, g_mem.last_parts);
    /* The cache cannot be stored: the result is still published, a redelivery is then denied. */
    g_mem.fail_save = true;
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED,
                          mqtt_in(mqtt_signed("LOCK", "66666666-6666-4666-8666-666666666666", 1100u, "7f3a1", "{}"), &out));
    EXPECT_REASON("STORAGE", out);
    TEST_ASSERT_EQUAL_UINT(1u, g_exec_calls);
    g_mem.fail_save = false;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, mqtt_in(strlen(g_text), &out));
    EXPECT_REASON("REPLAY", out);
    TEST_ASSERT_EQUAL_UINT(1u, g_exec_calls);
}

static void test_mqtt_largest_result_fits_and_is_sorted(void)
{
    obda_pipe_outcome_t out;
    g_exec_max_fields = true;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED,
                          mqtt_in(mqtt_signed("STATUS", "88888888-8888-4888-8888-888888888888", 4294967295u, "7f3a1", "{}"),
                                  &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_OK, out.status);
    TEST_ASSERT_TRUE(out.reply_sent);
    TEST_ASSERT_EQUAL_UINT(2u, g_pub_out);
    const char *r = g_pub_payload[1];
    TEST_ASSERT_TRUE(strlen(r) < OBDA_PIPE_JSON_MAX);
    static const char head[] = "{\"cmd\":\"STATUS\",\"cmd_id\":\"88888888-8888-4888-8888-888888888888\","
                               "\"ctr\":4294967295,\"data\":{\"kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk0\":-9007199254740991,";
    TEST_ASSERT_EQUAL_MEMORY(head, r, sizeof head - 1u);
    /* Keys ascending although the executor gave them in reverse. */
    const char *prev = strstr(r, "kkk0");
    for (char d = '1'; d <= '7'; d++) {
        char key[8];
        snprintf(key, sizeof key, "kkk%c", d);
        const char *at = strstr(r, key);
        TEST_ASSERT_NOT_NULL(at);
        TEST_ASSERT_TRUE(at > prev);
        prev = at;
    }
    TEST_ASSERT_NOT_NULL(strstr(r, "},\"status\":\"OK\",\"ts\":0,\"v\":1}"));
}

/* ---- remote-start watchdog ---- */

/* ---- kid table sync (admin topic) ---- */

static void test_admin_sync_end_to_end(void)
{
    obda_pipe_outcome_t out;
    unsigned saves = g_mem.durable_saves;
    /* Claim on a device whose table was provisioned before the sync (version 0): the kept kid
     * keeps its SMS counter, the table its version, in two commits (table first). */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_CLAIM), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_OK, out.admin_result);
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack);
    TEST_ASSERT_TRUE(out.reply_sent);
    expect_admin_ack(0u, "{\"cur_ver\":1765000000,\"status\":\"APPLIED\",\"table_ver\":1765000000,\"ts\":0,"
                         "\"type\":\"kid_table\",\"v\":1}");
    TEST_ASSERT_EQUAL_UINT(saves + 3u, g_mem.durable_saves); /* time floor, table, version */
    TEST_ASSERT_EQUAL_UINT32(OBDA_PIPE_SAVE_KVER, g_mem.last_parts);
    TEST_ASSERT_EQUAL_UINT32(1765000000u, g_mem.durable.kid_table_ver);
    TEST_ASSERT_EQUAL_UINT(1u, table_size());
    const obda_pipe_kid_t *k = table_kid("7f3a1");
    TEST_ASSERT_NOT_NULL(k);
    TEST_ASSERT_EQUAL_UINT32(141u, k->last_ctr);
    TEST_ASSERT_EQUAL_UINT(OBDA_ROLE_OWNER, k->role);
    TEST_ASSERT_FALSE(k->revoked);
    TEST_ASSERT_EQUAL_STRING("", k->sms_to); /* the table names no SMS reply number */
    TEST_ASSERT_EQUAL_MEMORY(g_pipe.durable.kids, g_mem.durable.kids, sizeof g_mem.durable.kids);

    /* A resend (lost ack): nothing changes, acked again. */
    saves = g_mem.durable_saves;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_CLAIM), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_CURRENT, out.admin_ack);
    expect_admin_ack(1u, "{\"cur_ver\":1765000000,\"status\":\"CURRENT\",\"table_ver\":1765000000,\"ts\":0,"
                         "\"type\":\"kid_table\",\"v\":1}");
    TEST_ASSERT_EQUAL_UINT(saves, g_mem.durable_saves);

    /* The owner's command runs. */
    reset_outputs();
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED,
                          mqtt_in(mqtt_signed("LOCK", "a0000000-0000-4000-8000-000000000001", 1001u, "7f3a1", "{}"), &out));

    /* Unbind: the kid is revoked at once. */
    reset_outputs();
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_UNBIND), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack);
    TEST_ASSERT_TRUE(table_kid("7f3a1")->revoked);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED,
                          mqtt_in(mqtt_signed("LOCK", "a0000000-0000-4000-8000-000000000002", 1002u, "7f3a1", "{}"), &out));
    EXPECT_REASON("REVOKED", out);

    /* Transfer: the new owner's kid starts at counter 0, the old one stays revoked with its counter. */
    reset_outputs();
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_TRANSFER), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack);
    TEST_ASSERT_EQUAL_UINT(2u, table_size());
    TEST_ASSERT_EQUAL_UINT32(0u, table_kid("9c2b7")->last_ctr);
    TEST_ASSERT_EQUAL_UINT32(2u, table_kid("9c2b7")->epoch);
    TEST_ASSERT_FALSE(table_kid("9c2b7")->revoked);
    TEST_ASSERT_TRUE(table_kid("7f3a1")->revoked);
    TEST_ASSERT_EQUAL_UINT32(141u, table_kid("7f3a1")->last_ctr);
    advance(120000u); /* past the LOCK cooldown of the first owner's command */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED,
                          mqtt_in(mqtt_signed("LOCK", "a0000000-0000-4000-8000-000000000003", 1003u, "9c2b7", "{}"), &out));

    /* A replayed older table changes nothing. */
    reset_outputs();
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_CLAIM), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_STALE, out.admin_result);
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_STALE, out.admin_ack);
    expect_admin_ack(0u, "{\"cur_ver\":1765000200,\"status\":\"STALE\",\"table_ver\":1765000000,\"ts\":0,"
                         "\"type\":\"kid_table\",\"v\":1}");
    TEST_ASSERT_TRUE(table_kid("7f3a1")->revoked);

    /* Roles and an SMS number; kids that are not listed are gone. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_ROLES), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack);
    TEST_ASSERT_EQUAL_UINT(3u, table_size());
    TEST_ASSERT_NULL(table_kid("7f3a1"));
    TEST_ASSERT_NULL(table_kid("9c2b7"));
    TEST_ASSERT_EQUAL_STRING("+97699112233", table_kid("a1")->sms_to);
    TEST_ASSERT_EQUAL_UINT(OBDA_ROLE_DRIVER, table_kid("b2")->role);
    TEST_ASSERT_EQUAL_UINT(OBDA_ROLE_VIEWER, table_kid("c3")->role);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED,
                          mqtt_in(mqtt_signed("LOCK", "a0000000-0000-4000-8000-000000000004", 1004u, "9c2b7", "{}"), &out));
    EXPECT_REASON("UNKNOWN_KID", out);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED,
                          mqtt_in(mqtt_signed("LOCK", "a0000000-0000-4000-8000-000000000005", 1005u, "c3", "{}"), &out));
    EXPECT_REASON("ROLE", out);

    /* The version survives a reboot. */
    reboot(false);
    TEST_ASSERT_EQUAL_UINT32(1765000300u, g_pipe.durable.kid_table_ver);
    reset_outputs();
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_ROLES), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_CURRENT, out.admin_ack);

    /* The empty table, then the eight-row limit. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_EMPTY), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack);
    TEST_ASSERT_EQUAL_UINT(0u, table_size());
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_EIGHT), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack);
    TEST_ASSERT_EQUAL_UINT(8u, table_size());
    TEST_ASSERT_EQUAL_UINT32(1765000500u, g_mem.durable.kid_table_ver);
    /* A table never runs anything (outputs were last reset before the reboot's resend). */
    TEST_ASSERT_EQUAL_UINT(0u, g_exec_calls);
}

static void test_admin_kept_kid_keeps_its_limits(void)
{
    obda_pipe_outcome_t out;
    /* setUp's kid sits in slot 0 with a rate-window entry. */
    g_pipe.vol.rate[0].count = 1u;
    g_pipe.vol.rate[0].at_ms[0] = g_now;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_UNBIND), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack);
    /* The transfer table lists the new kid first: 7f3a1 moves to slot 1 with its state. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_TRANSFER), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack);
    TEST_ASSERT_EQUAL_STRING("9c2b7", g_pipe.durable.kids[0].kid);
    TEST_ASSERT_EQUAL_STRING("7f3a1", g_pipe.durable.kids[1].kid);
    TEST_ASSERT_EQUAL_UINT(0u, g_pipe.vol.rate[0].count);
    TEST_ASSERT_EQUAL_UINT(1u, g_pipe.vol.rate[1].count);
    TEST_ASSERT_EQUAL_MEMORY(&g_pipe.vol, &g_mem.vol, sizeof g_mem.vol); /* saved to RTC memory */
}

static void test_admin_revocation_is_final_and_kids_never_change(void)
{
    obda_pipe_outcome_t out;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_UNBIND), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack);
    unsigned saves = g_mem.durable_saves;
    static const struct {
        const char *kids;
        const char *reason;
    } cases[] = {
        {"{\"epoch\":1,\"kid\":\"7f3a1\",\"revoked\":false,\"role\":\"owner\",\"user_id\":\"u_7f3a\"}", "UNREVOKE"},
        {"{\"epoch\":2,\"kid\":\"7f3a1\",\"revoked\":true,\"role\":\"owner\",\"user_id\":\"u_7f3a\"}", "KID_CHANGED"},
        {"{\"epoch\":1,\"kid\":\"7f3a1\",\"revoked\":true,\"role\":\"owner\",\"user_id\":\"u_other\"}", "KID_CHANGED"},
        {"{\"epoch\":1,\"gen\":1,\"kid\":\"7f3a1\",\"revoked\":true,\"role\":\"owner\",\"user_id\":\"u_7f3a\"}",
         "KID_CHANGED"},
        /* A valid new row does not make an invalid one pass. */
        {"{\"epoch\":5,\"kid\":\"n1\",\"revoked\":false,\"role\":\"owner\",\"user_id\":\"u_new\"},"
         "{\"epoch\":1,\"kid\":\"7f3a1\",\"revoked\":false,\"role\":\"owner\",\"user_id\":\"u_7f3a\"}",
         "UNREVOKE"},
    };
    for (size_t i = 0u; i < sizeof cases / sizeof cases[0]; i++) {
        reset_outputs();
        TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_signed(g_device_id, 1765000300u, cases[i].kids), &out));
        TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_REJECTED, out.admin_ack);
        TEST_ASSERT_EQUAL_STRING(cases[i].reason, obda_admin_reason_name(out.admin_reason));
        char json[256];
        snprintf(json, sizeof json,
                 "{\"cur_ver\":1765000100,\"reason\":\"%s\",\"status\":\"REJECTED\",\"table_ver\":1765000300,\"ts\":0,"
                 "\"type\":\"kid_table\",\"v\":1}",
                 cases[i].reason);
        expect_admin_ack(0u, json);
        /* Only the signed time floor was stored (section 10.1), by the first of these tables. */
        TEST_ASSERT_EQUAL_UINT(saves + 1u, g_mem.durable_saves);
        TEST_ASSERT_EQUAL_UINT32(OBDA_PIPE_SAVE_FLOOR, g_mem.last_parts);
        TEST_ASSERT_EQUAL_UINT(1u, table_size());
        TEST_ASSERT_TRUE(table_kid("7f3a1")->revoked);
        TEST_ASSERT_EQUAL_UINT32(1765000100u, g_pipe.durable.kid_table_ver);
    }
    /* A role change of a kept kid is allowed. */
    TEST_ASSERT_EQUAL_INT(
        OBDA_PIPE_ADMIN,
        admin_in(admin_signed(g_device_id, 1765000300u,
                              "{\"epoch\":1,\"kid\":\"7f3a1\",\"revoked\":true,\"role\":\"viewer\",\"user_id\":\"u_7f3a\"}"),
                 &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack);
    TEST_ASSERT_EQUAL_UINT(OBDA_ROLE_VIEWER, table_kid("7f3a1")->role);
}

/* K_user of the vectors' owner for a key generation (lost phone). */
static void k_user_gen(uint32_t gen, uint8_t out[32])
{
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_sms_derive_user_key_gen(g_k_dev, "u_7f3a", 1u, gen, out));
}

static void test_admin_lost_phone_new_generation(void)
{
    obda_pipe_outcome_t out;
    uint8_t k_gen1[32];
    k_user_gen(1u, k_gen1);
    /* The owner's phone (gen 0, kid 7f3a1) works before. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(make_sms("STA", 142u, 0u, g_k_user), &out));
    advance(2000u);
    /* "This phone was lost": gen 1, a new kid with a counter floor; the old kid is revoked. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_LOST), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack);
    const obda_pipe_kid_t *fresh = table_kid("m4q0p");
    TEST_ASSERT_NOT_NULL(fresh);
    TEST_ASSERT_EQUAL_UINT32(1u, fresh->gen);
    TEST_ASSERT_EQUAL_UINT32(1765000590u, fresh->last_ctr);
    TEST_ASSERT_TRUE(table_kid("7f3a1")->revoked);
    TEST_ASSERT_EQUAL_UINT32(0u, table_kid("7f3a1")->gen);
    TEST_ASSERT_EQUAL_UINT32(142u, table_kid("7f3a1")->last_ctr); /* a kept kid keeps its own counter */
    TEST_ASSERT_EQUAL_UINT32(1765000555u, g_mem.durable.mqtt_last_ctr); /* on flash */
    TEST_ASSERT_EQUAL_MEMORY(g_pipe.durable.kids, g_mem.durable.kids, sizeof g_mem.durable.kids);

    reset_outputs();
    /* The lost phone's key (gen 0) is refused, under the old kid and under the new one. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_in(make_sms("STA", 143u, 0u, g_k_user), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_REVOKED, out.sms_result);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_in(make_sms_kid("STA", "m4q0p", 1765000600u, 0u, g_k_user), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_BAD_MAC, out.sms_result);
    /* The new key works above the floor, not at or below it. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_in(make_sms_kid("STA", "m4q0p", 1765000590u, 0u, k_gen1), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_REPLAY, out.sms_result);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(make_sms_kid("STA", "m4q0p", 1765000591u, 0u, k_gen1), &out));
    obda_sms_reply_t r;
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_OK, obda_sms_verify_reply(g_sms_text[0], strlen(g_sms_text[0]), k_gen1, g_device_id, &r));
    TEST_ASSERT_EQUAL_STRING("STA", r.cmd->sms_code);
}

static void test_admin_floors_stop_replay_after_counters_were_lost(void)
{
    obda_pipe_outcome_t out;
    uint8_t k_gen1[32];
    k_user_gen(1u, k_gen1);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_LOST), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack);
    /* Messages captured while the device worked normally. */
    static char old_sms[OBDA_SMS_MAX_LEN + 1];
    snprintf(old_sms, sizeof old_sms, "%s", make_sms_kid("LCK", "m4q0p", 1765000591u, 0u, k_gen1));
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(old_sms, &out));
    advance(3000u);

    /* The command area of NVS is erased: no table, counters 0, no time floor. */
    obda_pipe_deinit(&g_pipe);
    memset(&g_mem.durable, 0, sizeof g_mem.durable);
    g_mem.durable.version = OBDA_PIPE_STORE_VERSION;
    obda_store_mem_cold_boot(&g_mem);
    g_now = 5000u;
    g_wall_trusted = false;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, start());
    reset_outputs();
    /* The server re-sends the table (here: the same version, re-signed later) with its floors. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_LOST), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack);
    TEST_ASSERT_EQUAL_UINT32(1765000590u, table_kid("m4q0p")->last_ctr);
    TEST_ASSERT_EQUAL_UINT32(1765000555u, g_pipe.durable.mqtt_last_ctr);
    /* An old SMS at or below the floor stays a replay. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_in(make_sms_kid("LCK", "m4q0p", 1765000590u, 0u, k_gen1), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_REPLAY, out.sms_result);
    /* An old MQTT command at or below the floor is a replay too, never run. */
    size_t len = mqtt_signed_at("LOCK", "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f", 1765000555u, "m4q0p", "{}",
                                1765000550u, 1765000580u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, mqtt_in(len, &out));
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_REPLAY, out.mqtt_result);
    TEST_ASSERT_EQUAL_UINT(0u, g_exec_calls);
    (void)old_sms;
}

static void test_admin_floors_only_raise_counters(void)
{
    obda_pipe_outcome_t out;
    /* Counters above the floors stay where they are. */
    g_mem.durable.kids[0].last_ctr = 4000000000u;
    g_mem.durable.mqtt_last_ctr = 4000000000u;
    reboot(false);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_LOST), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack);
    TEST_ASSERT_EQUAL_UINT32(4000000000u, table_kid("7f3a1")->last_ctr);
    TEST_ASSERT_EQUAL_UINT32(4000000000u, g_pipe.durable.mqtt_last_ctr);
    /* The u32 limit vector: floors at 4294967295 accepted. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_U32), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack);
    TEST_ASSERT_EQUAL_UINT32(4294967295u, table_kid("z9")->last_ctr);
    TEST_ASSERT_EQUAL_UINT32(4294967295u, table_kid("z9")->gen);
    TEST_ASSERT_EQUAL_UINT32(4294967295u, g_pipe.durable.mqtt_last_ctr);
}

static void test_admin_mqtt_floor_store_failure_keeps_it_in_ram(void)
{
    obda_pipe_outcome_t out;
    g_mem.fail_parts = OBDA_PIPE_SAVE_MQTT;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_LOST), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack); /* the table still applies */
    TEST_ASSERT_EQUAL_UINT32(1765000555u, g_pipe.durable.mqtt_last_ctr);
    TEST_ASSERT_EQUAL_UINT32(1000u, g_mem.durable.mqtt_last_ctr);
    TEST_ASSERT_EQUAL_UINT32(1765000555u, g_mem.vol.unsaved_mqtt_ctr); /* back after a warm restart */
    g_mem.fail_parts = 0u;
    reboot(false);
    TEST_ASSERT_EQUAL_UINT32(1765000555u, g_mem.durable.mqtt_last_ctr);
}

static void test_store_v2_rows_convert_with_gen_zero(void)
{
    static obda_pipe_kid_v2_t v2[OBDA_PIPE_MAX_KIDS];
    static obda_pipe_kid_t v3[OBDA_PIPE_MAX_KIDS];
    memset(v2, 0, sizeof v2);
    memset(v3, 0xA5, sizeof v3);
    v2[0].used = true;
    snprintf(v2[0].kid, sizeof v2[0].kid, "7f3a1");
    snprintf(v2[0].user_id, sizeof v2[0].user_id, "u_7f3a");
    v2[0].epoch = 1u;
    v2[0].last_ctr = 141u;
    v2[0].revoked = true;
    v2[0].role = OBDA_ROLE_DRIVER;
    v2[0].lock_pending = true;
    snprintf(v2[0].sms_to, sizeof v2[0].sms_to, "+97699000000");
    obda_pipe_kids_from_v2(v2, v3);
    TEST_ASSERT_TRUE(v3[0].used);
    TEST_ASSERT_EQUAL_STRING("7f3a1", v3[0].kid);
    TEST_ASSERT_EQUAL_STRING("u_7f3a", v3[0].user_id);
    TEST_ASSERT_EQUAL_UINT32(1u, v3[0].epoch);
    TEST_ASSERT_EQUAL_UINT32(0u, v3[0].gen);
    TEST_ASSERT_EQUAL_UINT32(141u, v3[0].last_ctr);
    TEST_ASSERT_TRUE(v3[0].revoked);
    TEST_ASSERT_EQUAL_UINT(OBDA_ROLE_DRIVER, v3[0].role);
    TEST_ASSERT_EQUAL_STRING("+97699000000", v3[0].sms_to);
    for (size_t i = 1u; i < OBDA_PIPE_MAX_KIDS; i++) {
        TEST_ASSERT_FALSE(v3[i].used);
        TEST_ASSERT_EQUAL_UINT32(0u, v3[i].gen);
    }
}

static void test_admin_storage_failures(void)
{
    obda_pipe_outcome_t out;
    /* The table cannot be stored: RAM keeps the old table and version. */
    g_mem.fail_save = true;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_UNBIND), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_REJECTED, out.admin_ack);
    expect_admin_ack(0u, "{\"cur_ver\":0,\"reason\":\"STORAGE\",\"status\":\"REJECTED\",\"table_ver\":1765000100,"
                         "\"ts\":0,\"type\":\"kid_table\",\"v\":1}");
    TEST_ASSERT_FALSE(table_kid("7f3a1")->revoked);
    TEST_ASSERT_EQUAL_UINT32(0u, g_pipe.durable.kid_table_ver);
    g_mem.fail_save = false;

    /* The table is stored, its version is not (power loss in between): only that version applies again. */
    reset_outputs();
    g_mem.fail_parts = OBDA_PIPE_SAVE_KVER;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_UNBIND), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_REJECTED, out.admin_ack);
    TEST_ASSERT_EQUAL_STRING("STORAGE", obda_admin_reason_name(out.admin_reason));
    TEST_ASSERT_TRUE(g_mem.durable.kids[0].revoked); /* on flash */
    TEST_ASSERT_TRUE(table_kid("7f3a1")->revoked);   /* RAM as flash */
    TEST_ASSERT_EQUAL_UINT32(0u, g_mem.durable.kid_table_ver);
    TEST_ASSERT_EQUAL_UINT32(0u, g_pipe.durable.kid_table_ver);
    g_mem.fail_parts = 0u;
    reboot(false);
    TEST_ASSERT_TRUE(table_kid("7f3a1")->revoked);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_vector(KV_UNBIND), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack);
    TEST_ASSERT_EQUAL_UINT32(1765000100u, g_mem.durable.kid_table_ver);
}

static void test_admin_rejections_and_drops(void)
{
    obda_pipe_outcome_t out;
    /* Validly signed for another device: answered, nothing changes. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_signed("OBDA0000000002", 1765000300u, ""), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_WRONG_DEVICE, out.admin_result);
    expect_admin_ack(0u, "{\"cur_ver\":0,\"reason\":\"WRONG_DEVICE\",\"status\":\"REJECTED\",\"table_ver\":1765000300,"
                         "\"ts\":0,\"type\":\"kid_table\",\"v\":1}");
    TEST_ASSERT_EQUAL_UINT(1u, table_size());
    /* Expired with a trusted clock (the ack carries the device time). */
    reset_outputs();
    g_wall_trusted = true;
    g_wall = 1765000901u;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN, admin_in(admin_signed(g_device_id, 1765000300u, ""), &out));
    expect_admin_ack(0u, "{\"cur_ver\":0,\"reason\":\"EXPIRED\",\"status\":\"REJECTED\",\"table_ver\":1765000300,"
                         "\"ts\":1765000901,\"type\":\"kid_table\",\"v\":1}");
    TEST_ASSERT_EQUAL_UINT(1u, table_size());
    g_wall_trusted = false;

    /* Not verified: no ack, nothing changes. */
    reset_outputs();
    size_t len = admin_signed(g_device_id, 1765000300u, "");
    g_text[len - 10u] = g_text[len - 10u] == 'A' ? 'B' : 'A'; /* a signature character */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, admin_in(len, &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_BAD_SIGNATURE, out.admin_result);
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_NONE, out.admin_ack);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, admin_in(3u, &out));
    /* A signed command on the admin topic, a signed table on the cmd topic. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, admin_in(mqtt_vector(0u), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_SCHEMA, out.admin_result);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, mqtt_in(admin_vector(KV_CLAIM), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_SCHEMA, out.mqtt_result);
    /* Another device's admin topic. */
    len = admin_vector(KV_CLAIM);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, obda_pipe_handle_mqtt(&g_pipe, "v1/dev/OBDA0000000002/admin", 27u,
                                                                   (const uint8_t *)g_text, len, &out));
    TEST_ASSERT_EQUAL_UINT(0u, g_pub_out);
    TEST_ASSERT_EQUAL_UINT(1u, table_size());
    TEST_ASSERT_EQUAL_UINT32(0u, g_pipe.durable.kid_table_ver);
    TEST_ASSERT_EQUAL_UINT(0u, g_exec_calls);
}

static void test_tick_stops_an_overdue_remote_start(void)
{
    g_wall_trusted = true; /* ENGINE_START needs a trusted clock (section 10.5) */
    bool ran = true;
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_IDLE, obda_pipe_tick(&g_pipe, &ran)); /* no session */
    TEST_ASSERT_FALSE(ran);
    obda_pipe_outcome_t out;
    size_t len = mqtt_signed("ENGINE_START", "77777777-7777-4777-8777-777777777777", 1001u, "7f3a1",
                             "{\"garage_ack\":true}");
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, mqtt_in(len, &out));
    g_veh.engine_running = (obda_il_flag_t){OBDA_YES, g_now};
    g_veh.ignition_on = (obda_il_flag_t){OBDA_YES, g_now};
    g_veh.engine_off_since_valid = false;
    advance(60000u);
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_RUNNING, obda_pipe_tick(&g_pipe, &ran));
    TEST_ASSERT_FALSE(ran);
    /* Runtime over but the speed is unknown: never stop, the caller alerts. */
    advance(g_cfg.max_runtime_ms);
    g_veh.vehicle_speed.valid = false;
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_OVERDUE_UNSAFE, obda_pipe_tick(&g_pipe, &ran));
    TEST_ASSERT_FALSE(ran);
    TEST_ASSERT_EQUAL_UINT(1u, g_exec_calls);
    /* Standstill confirmed: the ENGINE_STOP plan goes to the executor and the session closes. */
    g_veh.vehicle_speed.valid = true;
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_STOP_NOW, obda_pipe_tick(&g_pipe, &ran));
    TEST_ASSERT_TRUE(ran);
    TEST_ASSERT_EQUAL_UINT(2u, g_exec_calls);
    TEST_ASSERT_EQUAL_INT(OBDA_CMD_ENGINE_STOP, g_exec_last);
    TEST_ASSERT_EQUAL_INT(OBDA_PLAN_CAN_STEPS, g_exec_kind);
    /* finding B: open (stop attempted) until the engine reads off, no second stop right away */
    TEST_ASSERT_TRUE(g_mem.vol.history.remote_active);
    TEST_ASSERT_TRUE(g_mem.vol.history.stop_attempted);
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_STOPPING, obda_pipe_tick(&g_pipe, &ran));
    TEST_ASSERT_FALSE(ran);
    TEST_ASSERT_EQUAL_UINT(2u, g_exec_calls);
    g_veh.engine_running = (obda_il_flag_t){OBDA_NO, g_now};
    g_veh.ignition_on = (obda_il_flag_t){OBDA_NO, g_now};
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_ENDED_ENGINE_OFF, obda_pipe_tick(&g_pipe, &ran));
    TEST_ASSERT_FALSE(g_mem.vol.history.remote_active);
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_IDLE, obda_pipe_tick(&g_pipe, &ran));
    TEST_ASSERT_EQUAL_UINT(0u, g_pub_out - 2u); /* the watchdog publishes nothing itself */
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_IDLE, obda_pipe_tick(NULL, NULL));
}

static void test_tick_ends_the_session_when_driven(void)
{
    g_wall_trusted = true; /* ENGINE_START needs a trusted clock (section 10.5) */
    obda_pipe_outcome_t out;
    size_t len = mqtt_signed("ENGINE_START", "88888888-8888-4888-8888-888888888888", 1001u, "7f3a1",
                             "{\"garage_ack\":true}");
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, mqtt_in(len, &out));
    g_veh.engine_running = (obda_il_flag_t){OBDA_YES, g_now};
    advance(OBDA_IL_SPEC_MAX_RUNTIME_MS + 1000u);
    g_veh.vehicle_speed.kmh_x10 = 300u; /* a driver took over */
    bool ran = true;
    TEST_ASSERT_EQUAL_INT(OBDA_IL_RS_ENDED_DRIVEN, obda_pipe_tick(&g_pipe, &ran));
    TEST_ASSERT_FALSE(ran);
    TEST_ASSERT_EQUAL_UINT(1u, g_exec_calls); /* never stop a moving car */
}

/* ---- init / persistence ---- */

static void test_init_fails_closed(void)
{
    obda_pipe_outcome_t out;
    obda_pipe_deinit(&g_pipe);
    g_mem.has_keys = false;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_NOT_FOUND, start());
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_in("1.LCK.7f3a1.142.1727600000.8pzbS0LaU3lMGvKVZPf5Cg", &out));
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, mqtt_in(mqtt_vector(0u), &out));
    TEST_ASSERT_EQUAL_UINT(0u, g_exec_calls);
    g_mem.has_keys = true;

    g_mem.fail_load_durable = true;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, start());
    g_mem.fail_load_durable = false;

    g_mem.durable.version = 99u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, start());
    g_mem.durable.version = 1u; /* version 1 had no cmd in the cmd_id cache */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, start());
    g_mem.durable.version = OBDA_PIPE_STORE_VERSION;

    g_mem.durable.cache[0].used = true; /* a cached result must name a whitelisted command */
    snprintf(g_mem.durable.cache[0].cmd_id, sizeof g_mem.durable.cache[0].cmd_id, "%s",
             "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f");
    g_mem.durable.cache[0].cmd = (uint8_t)OBDA_CMD_COUNT;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, start());
    g_mem.durable.cache[0].cmd = (uint8_t)OBDA_CMD_LOCK;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, start());
    obda_pipe_deinit(&g_pipe);
    memset(&g_mem.durable.cache[0], 0, sizeof g_mem.durable.cache[0]);

    obda_pipe_kid_t *dup = add_kid("7f3a1", "u_other", 1u, OBDA_ROLE_OWNER, 0u);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, start()); /* one kid, one counter */
    dup->used = false;

    g_mem.durable.kids[0].user_id[0] = '|';
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, start());
    g_mem.durable.kids[0].user_id[0] = 'u';

    g_mem.keys.server_pk_count = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_NOT_FOUND, start());
    g_mem.keys.server_pk_count = 1u;

    obda_il_config_t loose = g_cfg;
    loose.start_min_battery_mv = 11000u;
    obda_pipe_config_t pc;
    memset(&pc, 0, sizeof pc);
    obda_store_mem_port(&g_mem, &pc.store);
    pc.platform = (obda_pipe_platform_t){NULL, mono_ms, wall_s, vehicle};
    pc.executor = (obda_pipe_executor_t){NULL, execute};
    pc.reply = (obda_pipe_reply_t){NULL, send_sms, publish};
    pc.config = &loose;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_pipe_init(&g_pipe, &pc));
    pc.config = &g_cfg;
    pc.executor.execute = NULL;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_pipe_init(&g_pipe, &pc));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_pipe_init(&g_pipe, NULL));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_pipe_init(NULL, &pc));

    TEST_ASSERT_EQUAL_INT(OBDA_OK, start());
}

static void test_first_boot_has_an_empty_kid_table(void)
{
    obda_pipe_deinit(&g_pipe);
    g_mem.has_durable = false;
    obda_store_mem_cold_boot(&g_mem);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, start());
    TEST_ASSERT_TRUE(g_pipe.cold_boot);
    obda_pipe_outcome_t out;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_in("1.LCK.7f3a1.142.1727600000.8pzbS0LaU3lMGvKVZPf5Cg", &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_UNKNOWN_KID, out.sms_result);
    /* A signed MQTT command names a kid the device does not know yet. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, mqtt_in(mqtt_vector(0u), &out));
    EXPECT_REASON("UNKNOWN_KID", out);
    TEST_ASSERT_EQUAL_UINT(0u, g_exec_calls);
}

static void test_volatile_from_another_clock_counts_as_lost(void)
{
    obda_pipe_outcome_t out;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(make_sms("STA", 142u, 0u, g_k_user), &out));
    /* RTC contents survived but the clock went back (e.g. RTC reset without a power loss). */
    obda_pipe_deinit(&g_pipe);
    g_now = 10u;
    advance(0u);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, start());
    TEST_ASSERT_TRUE(g_pipe.cold_boot);
    TEST_ASSERT_EQUAL_UINT(0u, g_pipe.vol.rate[0].count);
    TEST_ASSERT_TRUE(g_pipe.vol.history.history_lost);
    g_mem.vol.magic = 0u;
    obda_pipe_deinit(&g_pipe);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, start());
    TEST_ASSERT_TRUE(g_pipe.cold_boot);
    /* a stop attempt stamped after "now" is just as untrustworthy (control first: a past one is fine) */
    obda_pipe_deinit(&g_pipe);
    g_mem.vol.history.history_lost = false;
    g_mem.vol.history.remote_active = true;
    g_mem.vol.history.remote_started_ms = g_now;
    g_mem.vol.history.stop_attempted = true;
    g_mem.vol.history.stop_attempt_ms = g_now;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, start());
    TEST_ASSERT_FALSE(g_pipe.cold_boot);
    TEST_ASSERT_TRUE(g_pipe.vol.history.remote_active);
    obda_pipe_deinit(&g_pipe);
    g_mem.vol.history.history_lost = false;
    g_mem.vol.history.remote_active = true;
    g_mem.vol.history.remote_started_ms = g_now;
    g_mem.vol.history.stop_attempted = true;
    g_mem.vol.history.stop_attempt_ms = g_now + 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, start());
    TEST_ASSERT_TRUE(g_pipe.cold_boot);
    TEST_ASSERT_FALSE(g_pipe.vol.history.remote_active);
}

static void test_deinit_wipes_keys(void)
{
    obda_pipe_deinit(&g_pipe);
    static const uint8_t zero[32] = {0};
    TEST_ASSERT_EQUAL_MEMORY(zero, g_pipe.keys.k_dev, sizeof zero);
    TEST_ASSERT_FALSE(g_pipe.ready);
}

static void test_role_table(void)
{
    const obda_cmd_def_t *sta = obda_cmd_get(OBDA_CMD_STATUS);
    const obda_cmd_def_t *unl = obda_cmd_get(OBDA_CMD_UNLOCK);
    const obda_cmd_def_t *est = obda_cmd_get(OBDA_CMD_ENGINE_START);
    TEST_ASSERT_FALSE(obda_pipe_role_allows(OBDA_ROLE_NONE, sta));
    TEST_ASSERT_TRUE(obda_pipe_role_allows(OBDA_ROLE_VIEWER, sta));
    TEST_ASSERT_FALSE(obda_pipe_role_allows(OBDA_ROLE_VIEWER, unl));
    TEST_ASSERT_TRUE(obda_pipe_role_allows(OBDA_ROLE_DRIVER, unl));
    TEST_ASSERT_FALSE(obda_pipe_role_allows(OBDA_ROLE_DRIVER, est));
    TEST_ASSERT_TRUE(obda_pipe_role_allows(OBDA_ROLE_OWNER, est));
    TEST_ASSERT_FALSE(obda_pipe_role_allows(4u, sta));
    TEST_ASSERT_FALSE(obda_pipe_role_allows(OBDA_ROLE_OWNER, NULL));
    TEST_ASSERT_EQUAL_STRING("", obda_pipe_reason_code(OBDA_PIPE_R_NONE, OBDA_IL_ALLOW));
    TEST_ASSERT_EQUAL_STRING("SPEED_UNKNOWN", obda_pipe_reason_code(OBDA_PIPE_R_INTERLOCK, OBDA_IL_SPEED_UNKNOWN));
    TEST_ASSERT_EQUAL_STRING("ERROR", obda_pipe_reason_code(OBDA_PIPE_R_COUNT, OBDA_IL_ALLOW));
}

/* ---- time (command-protocol.md section 10) ---- */

static const char *last_pub(void)
{
    TEST_ASSERT_TRUE(g_pub_out > 0u);
    return g_pub_payload[g_pub_out - 1u];
}

#define KID_ROW "{\"epoch\":1,\"kid\":\"7f3a1\",\"revoked\":false,\"role\":\"owner\",\"user_id\":\"u_7f3a\"}"

/* No trusted clock anywhere: the signed floor alone expires a command that was held back. */
static void test_time_floor_expires_a_withheld_command(void)
{
    obda_pipe_outcome_t out;
    uint32_t w = g_wall;
    TEST_ASSERT_EQUAL_UINT32(0u, obda_pipe_time_lower_bound(&g_pipe, g_now)); /* nothing signed seen yet */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED,
                          mqtt_in(mqtt_signed("STATUS", "a0000000-0000-4000-8000-000000000001", 1001u, "7f3a1", "{}"),
                                  &out));
    TEST_ASSERT_EQUAL_UINT32(w, g_mem.durable.time_floor); /* on flash with the counter */
    TEST_ASSERT_EQUAL_UINT32(w, obda_pipe_time_lower_bound(&g_pipe, g_now));
    /* The server signs LOCK 5 s later; someone holds it back for two minutes. */
    advance(5000u);
    size_t len = mqtt_signed("LOCK", "a0000000-0000-4000-8000-000000000002", 1002u, "7f3a1", "{}");
    advance(120000u);
    TEST_ASSERT_TRUE(obda_pipe_time_lower_bound(&g_pipe, g_now) > w + 35u);
    reset_outputs();
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, mqtt_in(len, &out));
    TEST_ASSERT_EQUAL_INT(OBDA_MQTT_EXPIRED, out.mqtt_result);
    EXPECT_REASON("EXPIRED", out);
    TEST_ASSERT_EQUAL_UINT(0u, g_exec_calls);
    TEST_ASSERT_NOT_NULL(strstr(last_pub(), "\"reason\":\"EXPIRED\",\"status\":\"DENIED\",\"ts\":0"));
    TEST_ASSERT_EQUAL_UINT32(1002u, g_mem.durable.mqtt_last_ctr); /* committed: never runs later */
    /* A command signed now still runs. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED,
                          mqtt_in(mqtt_signed("LOCK", "a0000000-0000-4000-8000-000000000003", 1003u, "7f3a1", "{}"),
                                  &out));
}

static void test_time_floor_survives_a_cold_boot(void)
{
    obda_pipe_outcome_t out;
    uint32_t w = g_wall;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED,
                          mqtt_in(mqtt_signed("STATUS", "b0000000-0000-4000-8000-000000000001", 1001u, "7f3a1", "{}"),
                                  &out));
    reboot(true); /* power loss: RAM and RTC gone, the monotonic clock restarts */
    TEST_ASSERT_EQUAL_UINT32(w, g_pipe.durable.time_floor);
    TEST_ASSERT_EQUAL_UINT32(w, obda_pipe_time_lower_bound(&g_pipe, g_now));
    /* A command that had expired before the floor was set never runs, even right after the boot. */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED,
                          mqtt_in(mqtt_signed_at("LOCK", "b0000000-0000-4000-8000-000000000002", 1002u, "7f3a1", "{}",
                                                 w - 100u, w - 70u),
                                  &out));
    EXPECT_REASON("EXPIRED", out);
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED,
                          mqtt_in(mqtt_signed("LOCK", "b0000000-0000-4000-8000-000000000003", 1003u, "7f3a1", "{}"),
                                  &out));
    TEST_ASSERT_EQUAL_UINT(2u, g_exec_calls); /* STATUS before the boot, this LOCK after */
}

static void test_time_floor_from_the_kid_table(void)
{
    obda_pipe_outcome_t out;
    /* UNLOCK signed now and held back ... */
    size_t len = mqtt_signed("UNLOCK", "c0000000-0000-4000-8000-000000000001", 1001u, "7f3a1", "{}");
    char withheld[2048];
    memcpy(withheld, g_text, len + 1u);
    /* ... while a kid table signed 100 s later (its own version counter, not the command counter)
     * moves the floor ... */
    advance(100000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN,
                          admin_in(admin_signed_at(g_device_id, 7u, KID_ROW, g_wall, g_wall + 300u), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_ACK_APPLIED, out.admin_ack);
    TEST_ASSERT_EQUAL_UINT32(g_wall, g_mem.durable.time_floor);
    /* ... so the command is refused, with no trusted clock. */
    reset_outputs();
    memcpy(g_text, withheld, len + 1u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, mqtt_in(len, &out));
    EXPECT_REASON("EXPIRED", out);
    TEST_ASSERT_EQUAL_UINT(0u, g_exec_calls);
    /* And a kid table that expired before a later command was signed is refused too. */
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED,
                          mqtt_in(mqtt_signed("STATUS", "c0000000-0000-4000-8000-000000000002", 1002u, "7f3a1", "{}"),
                                  &out));
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_ADMIN,
                          admin_in(admin_signed_at(g_device_id, 8u, KID_ROW, g_wall - 400u, g_wall - 100u), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_ADMIN_EXPIRED, out.admin_result);
    TEST_ASSERT_EQUAL_UINT32(7u, g_pipe.durable.kid_table_ver);
}

static void test_time_floor_ignores_a_far_future_issued_at_with_a_trusted_clock(void)
{
    obda_pipe_outcome_t out;
    g_wall_trusted = true;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED,
                          mqtt_in(mqtt_signed_at("STATUS", "d0000000-0000-4000-8000-000000000001", 1001u, "7f3a1", "{}",
                                                 g_wall + OBDA_CLOCK_FUTURE_S + 1u, g_wall + OBDA_CLOCK_FUTURE_S + 31u),
                                  &out));
    TEST_ASSERT_EQUAL_UINT32(0u, g_mem.durable.time_floor); /* a server clock gone wrong does not block the device */
    advance(2000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED,
                          mqtt_in(mqtt_signed_at("STATUS", "d0000000-0000-4000-8000-000000000002", 1002u, "7f3a1", "{}",
                                                 g_wall + OBDA_CLOCK_FUTURE_S, g_wall + OBDA_CLOCK_FUTURE_S + 30u),
                                  &out));
    TEST_ASSERT_EQUAL_UINT32(g_wall + OBDA_CLOCK_FUTURE_S, g_mem.durable.time_floor);
    /* Without a trusted clock a signed time is taken as it is. */
    g_wall_trusted = false;
    advance(2000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED,
                          mqtt_in(mqtt_signed_at("STATUS", "d0000000-0000-4000-8000-000000000003", 1003u, "7f3a1", "{}",
                                                 g_wall + 5000u, g_wall + 5030u),
                                  &out));
    TEST_ASSERT_EQUAL_UINT32(g_wall + 5000u, g_mem.durable.time_floor);
}

static void test_mqtt_unlock_and_start_need_a_trusted_clock(void)
{
    obda_pipe_outcome_t out;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED,
                          mqtt_in(mqtt_signed("UNLOCK", "e0000000-0000-4000-8000-000000000001", 1001u, "7f3a1", "{}"),
                                  &out));
    EXPECT_REASON("CLOCK_UNTRUSTED", out);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_PRECOND, out.status);
    TEST_ASSERT_EQUAL_UINT(2u, g_pub_out); /* ack, then the result */
    TEST_ASSERT_EQUAL_STRING(TOPIC_ACK, g_pub_topic[0]);
    TEST_ASSERT_NOT_NULL(strstr(last_pub(), "\"reason\":\"CLOCK_UNTRUSTED\",\"status\":\"PRECOND\""));
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED,
                          mqtt_in(mqtt_signed("ENGINE_START", "e0000000-0000-4000-8000-000000000002", 1002u, "7f3a1",
                                              "{\"garage_ack\":true}"),
                                  &out));
    EXPECT_REASON("CLOCK_UNTRUSTED", out);
    TEST_ASSERT_EQUAL_UINT(0u, g_exec_calls);
    /* Lower risk commands run on the floor check alone. */
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED,
                          mqtt_in(mqtt_signed("LOCK", "e0000000-0000-4000-8000-000000000003", 1003u, "7f3a1", "{}"),
                                  &out));
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED,
                          mqtt_in(mqtt_signed("STATUS", "e0000000-0000-4000-8000-000000000004", 1004u, "7f3a1", "{}"),
                                  &out));
    /* A trusted clock that lags the signed floor by more than the slack is not trusted. */
    g_wall_trusted = true;
    g_wall -= OBDA_CLOCK_SLACK_S + 5u;
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED,
                          mqtt_in(mqtt_signed_at("UNLOCK", "e0000000-0000-4000-8000-000000000005", 1005u, "7f3a1", "{}",
                                                 g_wall + OBDA_CLOCK_SLACK_S + 5u, g_wall + OBDA_CLOCK_SLACK_S + 35u),
                                  &out));
    EXPECT_REASON("CLOCK_UNTRUSTED", out);
    /* A good trusted clock: UNLOCK runs. */
    g_wall += OBDA_CLOCK_SLACK_S + 5u;
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED,
                          mqtt_in(mqtt_signed("UNLOCK", "e0000000-0000-4000-8000-000000000006", 1006u, "7f3a1", "{}"),
                                  &out));
    TEST_ASSERT_EQUAL_INT(OBDA_CMD_UNLOCK, g_exec_last);
}

static void test_sms_unlock_needs_ts_and_a_trusted_clock(void)
{
    obda_pipe_outcome_t out;
    /* ts = 0 on UNL / EST: EXPIRED whatever the clock, the counter is used up. */
    g_wall_trusted = true;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, sms_in(make_sms("UNL", 142u, 0u, g_k_user), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_EXPIRED, out.sms_result);
    expect_reply(0u, "UNL", 142u, "DENIED", "EXPIRED");
    g_wall_trusted = false;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, sms_in(make_sms("EST", 143u, 0u, g_k_user), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_EXPIRED, out.sms_result);
    TEST_ASSERT_EQUAL_UINT32(143u, g_mem.durable.kids[0].last_ctr);
    /* A real ts but no trusted clock: PRECOND/CLOCK_UNTRUSTED. */
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, sms_in(make_sms("UNL", 144u, g_wall, g_k_user), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_OK, out.sms_result);
    expect_reply(2u, "UNL", 144u, "PRECOND", "CLOCK_UNTRUSTED");
    /* A real ts outside the window of a trusted clock. */
    g_wall_trusted = true;
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED,
                          sms_in(make_sms("UNL", 145u, g_wall - OBDA_SMS_TS_WINDOW_S - 1u, g_k_user), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_EXPIRED, out.sms_result);
    /* In the window: runs. */
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(make_sms("UNL", 146u, g_wall - 10u, g_k_user), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_CMD_UNLOCK, g_exec_last);
    /* Other commands keep ts = 0 as "unknown". */
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(make_sms("LCK", 147u, 0u, g_k_user), &out));
    g_wall_trusted = false;
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, sms_in(make_sms("STA", 148u, 0u, g_k_user), &out));
    TEST_ASSERT_EQUAL_UINT(3u, g_exec_calls);
}

/* The server was told ERROR/STORAGE: after a warm restart the same command must still not run. */
static void test_mqtt_storage_failure_redelivery_after_restart_is_refused(void)
{
    obda_pipe_outcome_t out;
    g_mem.fail_parts = OBDA_PIPE_SAVE_MQTT;
    size_t len = mqtt_signed("LOCK", "f0000000-0000-4000-8000-000000000001", 1001u, "7f3a1", "{}");
    char envelope[2048];
    memcpy(envelope, g_text, len + 1u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, mqtt_in(len, &out));
    EXPECT_REASON("STORAGE", out);
    TEST_ASSERT_EQUAL_UINT32(1000u, g_mem.durable.mqtt_last_ctr); /* not on flash */
    TEST_ASSERT_EQUAL_UINT32(1001u, g_mem.vol.unsaved_mqtt_ctr);  /* noted in RTC memory */
    /* Restart while the store still fails: RAM takes the noted counter back. */
    reboot(false);
    TEST_ASSERT_EQUAL_UINT32(1001u, g_pipe.durable.mqtt_last_ctr);
    memcpy(g_text, envelope, len + 1u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, mqtt_in(len, &out));
    EXPECT_REASON("REPLAY", out);
    /* Restart with a working store: the counter reaches flash at init, the note is cleared. */
    g_mem.fail_parts = 0u;
    reboot(false);
    TEST_ASSERT_EQUAL_UINT32(1001u, g_mem.durable.mqtt_last_ctr);
    TEST_ASSERT_EQUAL_UINT32(0u, g_mem.vol.unsaved_mqtt_ctr);
    memcpy(g_text, envelope, len + 1u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, mqtt_in(len, &out));
    EXPECT_REASON("REPLAY", out);
    TEST_ASSERT_EQUAL_UINT(0u, g_exec_calls);
}

static void test_sms_storage_failure_redelivery_after_restart_is_refused(void)
{
    obda_pipe_outcome_t out;
    g_mem.fail_parts = OBDA_PIPE_SAVE_KIDS;
    const char *text = "1.LCK.7f3a1.142.1727600000.8pzbS0LaU3lMGvKVZPf5Cg";
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, sms_in(text, &out));
    expect_reply(0u, "LCK", 142u, "ERROR", "STORAGE");
    TEST_ASSERT_EQUAL_UINT32(141u, g_mem.durable.kids[0].last_ctr);
    TEST_ASSERT_EQUAL_UINT32(142u, g_mem.vol.unsaved_sms_ctr[0]);
    g_mem.fail_parts = 0u;
    reboot(false);
    TEST_ASSERT_EQUAL_UINT32(142u, g_mem.durable.kids[0].last_ctr);
    TEST_ASSERT_EQUAL_UINT32(0u, g_mem.vol.unsaved_sms_ctr[0]);
    advance(3000u);
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_DROPPED, sms_in(text, &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_REPLAY, out.sms_result);
    TEST_ASSERT_EQUAL_UINT(0u, g_exec_calls);
    /* A noted counter at or below the stored one changes nothing. */
    obda_pipe_deinit(&g_pipe);
    g_mem.vol.unsaved_sms_ctr[0] = 100u;
    unsigned saves = g_mem.durable_saves;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, start());
    TEST_ASSERT_EQUAL_UINT32(142u, g_pipe.durable.kids[0].last_ctr);
    TEST_ASSERT_EQUAL_UINT(saves, g_mem.durable_saves);
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_sms_helper_matches_the_vectors);
    RUN_TEST(test_sms_vectors_end_to_end);
    RUN_TEST(test_sms_lock_plan_reaches_the_executor);
    RUN_TEST(test_sms_replay_is_dropped_without_reply);
    RUN_TEST(test_sms_negative_vectors);
    RUN_TEST(test_sms_unauthenticated_messages_are_dropped);
    RUN_TEST(test_sms_bad_mac_lockout);
    RUN_TEST(test_sms_lockout_ends_with_a_cold_boot);
    RUN_TEST(test_sms_good_mac_resets_the_failure_run);
    RUN_TEST(test_sms_global_cap_spares_proven_senders);
    RUN_TEST(test_sms_expired_commits_the_counter_and_answers_denied);
    RUN_TEST(test_sms_rate_limit_per_kid);
    RUN_TEST(test_sms_role_is_checked);
    RUN_TEST(test_sms_interlock_denials);
    RUN_TEST(test_sms_counter_not_stored_means_nothing_runs);
    RUN_TEST(test_executor_results);
    RUN_TEST(test_mqtt_vectors_end_to_end);
    RUN_TEST(test_mqtt_redelivery_resends_the_cached_result);
    RUN_TEST(test_mqtt_same_cmd_id_with_a_new_counter_never_runs_twice);
    RUN_TEST(test_mqtt_replay_outside_the_cache_is_denied);
    RUN_TEST(test_mqtt_negative_vectors);
    RUN_TEST(test_mqtt_kid_checks);
    RUN_TEST(test_mqtt_engine_start_with_garage_ack);
    RUN_TEST(test_cold_boot_blocks_engine_start_and_stop);
    RUN_TEST(test_mqtt_bad_result_data_is_an_error);
    RUN_TEST(test_mqtt_locate_with_negative_coordinates);
    RUN_TEST(test_mqtt_counter_and_cache_are_saved_separately);
    RUN_TEST(test_mqtt_largest_result_fits_and_is_sorted);
    RUN_TEST(test_admin_sync_end_to_end);
    RUN_TEST(test_admin_kept_kid_keeps_its_limits);
    RUN_TEST(test_admin_revocation_is_final_and_kids_never_change);
    RUN_TEST(test_admin_lost_phone_new_generation);
    RUN_TEST(test_admin_floors_stop_replay_after_counters_were_lost);
    RUN_TEST(test_admin_floors_only_raise_counters);
    RUN_TEST(test_admin_mqtt_floor_store_failure_keeps_it_in_ram);
    RUN_TEST(test_store_v2_rows_convert_with_gen_zero);
    RUN_TEST(test_admin_storage_failures);
    RUN_TEST(test_admin_rejections_and_drops);
    RUN_TEST(test_tick_stops_an_overdue_remote_start);
    RUN_TEST(test_tick_ends_the_session_when_driven);
    RUN_TEST(test_other_topics_and_bad_input_are_dropped);
    RUN_TEST(test_init_fails_closed);
    RUN_TEST(test_first_boot_has_an_empty_kid_table);
    RUN_TEST(test_volatile_from_another_clock_counts_as_lost);
    RUN_TEST(test_deinit_wipes_keys);
    RUN_TEST(test_time_floor_expires_a_withheld_command);
    RUN_TEST(test_time_floor_survives_a_cold_boot);
    RUN_TEST(test_time_floor_from_the_kid_table);
    RUN_TEST(test_time_floor_ignores_a_far_future_issued_at_with_a_trusted_clock);
    RUN_TEST(test_mqtt_unlock_and_start_need_a_trusted_clock);
    RUN_TEST(test_sms_unlock_needs_ts_and_a_trusted_clock);
    RUN_TEST(test_mqtt_storage_failure_redelivery_after_restart_is_refused);
    RUN_TEST(test_sms_storage_failure_redelivery_after_restart_is_refused);
    RUN_TEST(test_role_table);
    return UNITY_END();
}
