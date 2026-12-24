/*
 * Vehicle-state service (obda_vstate.h), its CAN reader (obda_vread.h), vehicle identification
 * and profile selection (obda_vident.h), and the pipeline end to end with the service as its
 * vehicle port and STATUS/LOCATE executor (MQTT bytes against command-reply-v1.json).
 * Ids, requests and VINs are made up: nothing here describes a real car.
 */
#include <stdio.h>
#include <string.h>

#include "obda_cmd_pipeline.h"
#include "obda_cmd_store_mem.h"
#include "obda_profiles.h"
#include "obda_profiles_fixture.h"
#include "obda_vident.h"
#include "obda_vread.h"
#include "obda_vstate.h"
#include "profile_fixture.h"
#include "unity.h"
#include "vectors.h"

#define T0 1000000ull

/* ---- test entries --------------------------------------------------------------------------- */

static const uint8_t k_req_speed[] = {0x01u, 0x0Du};
static const uint8_t k_req_gear[] = {0x22u, 0xF0u, 0x10u};
static const uint8_t k_req_doors[] = {0x22u, 0xF0u, 0x20u};
static const uint8_t k_req_hood[] = {0x21u, 0x30u};
static const uint8_t k_req_ign[] = {0x01u, 0x1Fu};
static const uint8_t k_req_locked[] = {0x22u, 0xF0u, 0x30u};
static const uint8_t k_req_write[] = {0x2Fu, 0x00u, 0x01u, 0x03u};

#define SIG(kind, ecu, req, off, bit, dec) {(kind), (ecu), (req), (uint8_t)sizeof(req), (off), (bit), (dec), true}

static const obda_profile_signal_t k_signals[] = {
    SIG(OBDA_SIGNAL_GEAR_PARK, FIXTURE_ECU_ENGINE, k_req_gear, 3u, 0u, OBDA_SIGNAL_DECODE_FLAG_BIT),
    SIG(OBDA_SIGNAL_VEHICLE_SPEED, FIXTURE_ECU_ENGINE, k_req_speed, 2u, 0u, OBDA_SIGNAL_DECODE_U8_KMH),
    SIG(OBDA_SIGNAL_DOORS_CLOSED, FIXTURE_ECU_BODY, k_req_doors, 3u, 2u, OBDA_SIGNAL_DECODE_FLAG_BIT),
    SIG(OBDA_SIGNAL_HOOD_CLOSED, FIXTURE_ECU_BODY, k_req_hood, 2u, 7u, OBDA_SIGNAL_DECODE_FLAG_BIT),
    SIG(OBDA_SIGNAL_IGNITION_ON, FIXTURE_ECU_ENGINE, k_req_ign, 2u, 0u, OBDA_SIGNAL_DECODE_FLAG_BIT),
    SIG(OBDA_SIGNAL_LOCKED, FIXTURE_ECU_BODY, k_req_locked, 3u, 0u, OBDA_SIGNAL_DECODE_FLAG_BIT),
};
static const char *const k_wmi_a[] = {"TSA"};
static const char *const k_calid_a[] = {"CALA"};

static const obda_profile_entry_t k_entry = {
    &obda_fixture_profile, "aa", k_wmi_a, 1u, k_calid_a, 1u, k_signals, (uint8_t)(sizeof k_signals / sizeof k_signals[0]),
};

/* ---- fake reader ------------------------------------------------------------------------------ */

#define MAX_RULES 12u

typedef struct {
    uint8_t req[8];
    size_t req_len;
    uint8_t resp[160];
    size_t resp_len;
    obda_err_t err;
} rd_rule_t;

typedef struct {
    rd_rule_t rules[MAX_RULES];
    size_t n_rules;
    unsigned reads;
    unsigned begins, ends;
    bool fail_begin;
    uint32_t begin_ms; /* clock advance in begin (bus start) */
    uint32_t read_ms;  /* clock advance per read */
    uint8_t last_req[8];
    uint32_t last_tx;
} fake_reader_t;

static fake_reader_t R;
static uint64_t g_now;

static void rule(const uint8_t *req, size_t req_len, const uint8_t *resp, size_t resp_len, obda_err_t err)
{
    for (size_t i = 0u; i < R.n_rules; i++) {
        if (R.rules[i].req_len == req_len && memcmp(R.rules[i].req, req, req_len) == 0) {
            if (resp_len > 0u) {
                memcpy(R.rules[i].resp, resp, resp_len);
            }
            R.rules[i].resp_len = resp_len;
            R.rules[i].err = err;
            return;
        }
    }
    TEST_ASSERT_TRUE(R.n_rules < MAX_RULES);
    rd_rule_t *r = &R.rules[R.n_rules++];
    memcpy(r->req, req, req_len);
    r->req_len = req_len;
    if (resp_len > 0u) {
        memcpy(r->resp, resp, resp_len);
    }
    r->resp_len = resp_len;
    r->err = err;
}

static obda_err_t rd_begin(void *user)
{
    (void)user;
    R.begins++;
    if (R.fail_begin) {
        return OBDA_ERR_RATE_LIMITED;
    }
    g_now += R.begin_ms;
    return OBDA_OK;
}

static void rd_end(void *user)
{
    (void)user;
    R.ends++;
}

static obda_err_t rd_read(void *user, const obda_profile_ecu_t *ecu, const uint8_t *request, size_t request_len,
                          uint8_t *resp, size_t cap, size_t *resp_len)
{
    (void)user;
    R.reads++;
    R.last_tx = ecu->tx;
    memcpy(R.last_req, request, request_len < sizeof R.last_req ? request_len : sizeof R.last_req);
    g_now += R.read_ms;
    *resp_len = 0u;
    for (size_t i = 0u; i < R.n_rules; i++) {
        rd_rule_t *r = &R.rules[i];
        if (r->req_len == request_len && memcmp(r->req, request, request_len) == 0) {
            if (r->err != OBDA_OK) {
                return r->err;
            }
            TEST_ASSERT_TRUE(r->resp_len <= cap);
            memcpy(resp, r->resp, r->resp_len);
            *resp_len = r->resp_len;
            return OBDA_OK;
        }
    }
    return OBDA_ERR_NOT_FOUND; /* timeout */
}

static uint64_t rd_mono(void *user)
{
    (void)user;
    return g_now;
}

static const obda_vs_reader_t k_reader = {NULL, rd_begin, rd_end, rd_read, rd_mono};

/* ---- helpers ---------------------------------------------------------------------------------- */

static obda_vs_t V;

static void power(obda_power_state_t state, uint32_t mv, obda_tristate_t can)
{
    obda_vs_power_t s = {g_now, true, mv, can, state};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_on_power(&V, &s));
}

/* A car with the ignition on, standing, every signal answering. */
static void car_answers(uint8_t speed_kmh, bool park, bool doors, bool hood, bool ign, bool locked)
{
    const uint8_t speed[] = {0x41u, 0x0Du, speed_kmh};
    const uint8_t gear[] = {0x62u, 0xF0u, 0x10u, park ? 0x01u : 0x00u};
    const uint8_t door[] = {0x62u, 0xF0u, 0x20u, doors ? 0x04u : 0xFBu};
    const uint8_t hd[] = {0x61u, 0x30u, hood ? 0x80u : 0x7Fu};
    const uint8_t ig[] = {0x41u, 0x1Fu, ign ? 0x01u : 0x00u};
    const uint8_t lk[] = {0x62u, 0xF0u, 0x30u, locked ? 0x01u : 0x00u};
    rule(k_req_speed, sizeof k_req_speed, speed, sizeof speed, OBDA_OK);
    rule(k_req_gear, sizeof k_req_gear, gear, sizeof gear, OBDA_OK);
    rule(k_req_doors, sizeof k_req_doors, door, sizeof door, OBDA_OK);
    rule(k_req_hood, sizeof k_req_hood, hd, sizeof hd, OBDA_OK);
    rule(k_req_ign, sizeof k_req_ign, ig, sizeof ig, OBDA_OK);
    rule(k_req_locked, sizeof k_req_locked, lk, sizeof lk, OBDA_OK);
}

static obda_il_vehicle_t snap(void)
{
    obda_il_vehicle_t s;
    obda_vs_snapshot(&V, g_now, &s);
    return s;
}

static const obda_pipe_field_t *field(const obda_pipe_exec_result_t *r, const char *key)
{
    for (size_t i = 0u; i < r->field_count; i++) {
        if (strcmp(r->fields[i].key, key) == 0) {
            return &r->fields[i];
        }
    }
    return NULL;
}

/* ---- pipeline harness (end-to-end tests) ----------------------------------------------------- */

#define TOPIC_CMD "v1/dev/OBDA0000000001/cmd"

static vec_file_t g_sms;
static vec_file_t g_mqtt;
static vec_file_t g_reply;
static obda_store_mem_t g_mem;
static obda_pipe_t g_pipe;
static obda_il_config_t g_cfg;
static uint32_t g_wall;
static bool g_wall_trusted;
static char g_text[2048];
static char g_device_id[65];
static unsigned g_pub_out;
static char g_pub_payload[8][OBDA_PIPE_JSON_MAX];
static obda_cmd_id_t g_exec_last;

static uint64_t p_mono(void *user)
{
    (void)user;
    return g_now;
}

static bool p_wall(void *user, uint32_t *now)
{
    (void)user;
    *now = g_wall;
    return g_wall_trusted;
}

/* The device's vehicle port: read what is due, then the snapshot (obda_vehicle_service glue). */
static void p_vehicle(void *user, obda_il_vehicle_t *out)
{
    (void)user;
    (void)obda_vs_refresh(&V, &k_reader, g_now);
    obda_vs_snapshot(&V, g_now, out);
}

static void p_execute(void *user, const obda_pipe_exec_request_t *req, obda_pipe_exec_result_t *out)
{
    (void)user;
    g_exec_last = req->cmd->id;
    if (req->plan->kind == OBDA_PLAN_NONE) {
        obda_vs_report(&V, req->cmd->id, g_now, out);
        return;
    }
    out->status = OBDA_SMS_STATUS_OK; /* the CAN executor itself is tested in test_cmd_exec */
}

static obda_err_t p_sms(void *user, const obda_pipe_kid_t *kid, const char *text, size_t len)
{
    (void)user;
    (void)kid;
    (void)text;
    (void)len;
    return OBDA_OK;
}

static obda_err_t p_publish(void *user, const char *topic, const char *payload, size_t len)
{
    (void)user;
    (void)topic;
    TEST_ASSERT_TRUE(g_pub_out < 8u && len < OBDA_PIPE_JSON_MAX);
    memcpy(g_pub_payload[g_pub_out], payload, len);
    g_pub_payload[g_pub_out][len] = '\0';
    g_pub_out++;
    return OBDA_OK;
}

static void pipe_start(void)
{
    uint8_t k_dev[32];
    uint8_t pk[OBDA_CRYPTO_P256_PK_LEN];
    vec_load(&g_sms, "sms-v1.json");
    vec_load(&g_mqtt, "mqtt-v1.json");
    vec_load(&g_reply, "command-reply-v1.json");
    TEST_ASSERT_EQUAL_UINT(32u, vec_hex(&g_sms, 0u, "K_dev_hex", k_dev, sizeof k_dev));
    TEST_ASSERT_EQUAL_UINT(OBDA_CRYPTO_P256_PK_LEN, vec_hex(&g_mqtt, 0u, "server_pk_hex", pk, sizeof pk));
    vec_cstr(&g_sms, 0u, "device_id", g_device_id, sizeof g_device_id);

    obda_store_mem_init(&g_mem);
    g_mem.has_keys = true;
    memcpy(g_mem.keys.k_dev, k_dev, sizeof k_dev);
    memcpy(g_mem.keys.server_pks[0], pk, sizeof pk);
    g_mem.keys.server_pk_count = 1u;
    snprintf(g_mem.keys.device_id, sizeof g_mem.keys.device_id, "%s", g_device_id);
    g_mem.has_durable = true;
    g_mem.durable.version = OBDA_PIPE_STORE_VERSION;
    g_mem.durable.mqtt_last_ctr = 1000u;
    obda_pipe_kid_t *k = &g_mem.durable.kids[0];
    k->used = true;
    vec_cstr(&g_sms, 0u, "kid", k->kid, sizeof k->kid);
    vec_cstr(&g_sms, 0u, "user_id", k->user_id, sizeof k->user_id);
    k->epoch = (uint32_t)vec_int(&g_sms, 0u, "epoch");
    k->role = OBDA_ROLE_OWNER;
    k->last_ctr = 141u;

    obda_il_config_default(&g_cfg);
    g_wall = 1727600000u;
    g_wall_trusted = false;
    g_pub_out = 0u;
    g_exec_last = OBDA_CMD_COUNT;

    obda_pipe_config_t pc;
    memset(&pc, 0, sizeof pc);
    obda_store_mem_port(&g_mem, &pc.store);
    pc.platform = (obda_pipe_platform_t){NULL, p_mono, p_wall, p_vehicle};
    pc.executor = (obda_pipe_executor_t){NULL, p_execute};
    pc.reply = (obda_pipe_reply_t){NULL, p_sms, p_publish};
    pc.config = &g_cfg;
    pc.profile = NULL;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_pipe_init(&g_pipe, &pc));
}

static void pipe_stop(void)
{
    obda_pipe_deinit(&g_pipe);
    vec_free(&g_sms);
    vec_free(&g_mqtt);
    vec_free(&g_reply);
}

static size_t mqtt_vector(unsigned i)
{
    uint32_t list = vec_get(&g_mqtt, 0u, "vectors");
    uint32_t c = g_mqtt.doc.nodes[list].first_child;
    for (unsigned n = 0u; n < i; n++) {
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

static obda_pipe_disposition_t mqtt_in(size_t len, obda_pipe_outcome_t *out)
{
    return obda_pipe_handle_mqtt(&g_pipe, TOPIC_CMD, strlen(TOPIC_CMD), (const uint8_t *)g_text, len, out);
}

static void golden(const char *name, char *json, size_t cap)
{
    uint32_t list = vec_get(&g_reply, 0u, "replies");
    for (uint32_t c = g_reply.doc.nodes[list].first_child; c != OBDA_JSON_NONE; c = g_reply.doc.nodes[c].next) {
        size_t n;
        const char *entry = vec_str(&g_reply, c, "name", &n);
        if (n == strlen(name) && memcmp(entry, name, n) == 0) {
            vec_cstr(&g_reply, c, "json", json, cap);
            return;
        }
    }
    TEST_FAIL_MESSAGE(name);
}

/* ---- setUp ------------------------------------------------------------------------------------ */

void setUp(void)
{
    memset(&R, 0, sizeof R);
    g_now = T0;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_init(&V, NULL));
}

void tearDown(void) {}

/* ---- config and entries ----------------------------------------------------------------------- */

static void test_config_ranges(void)
{
    obda_vs_config_t c;
    obda_vs_config_default(&c);
    TEST_ASSERT_EQUAL_UINT32(500u, c.refresh_age_ms);
    TEST_ASSERT_TRUE(c.refresh_age_ms < OBDA_IL_DEFAULT_SPEED_MAX_AGE_MS);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_init(&V, &c));
    obda_vs_config_t bad = c;
    bad.refresh_age_ms = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_vs_init(&V, &bad));
    bad = c;
    bad.source_max_age_ms = OBDA_IL_MAX_AGE_CAP_MS + 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_vs_init(&V, &bad));
    bad = c;
    bad.fix_max_age_ms = 60001u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_vs_init(&V, &bad));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_vs_init(NULL, NULL));
}

static void test_entry_checks(void)
{
    TEST_ASSERT_TRUE(obda_vs_entry_ok(&k_entry));
    TEST_ASSERT_TRUE(obda_vs_entry_ok(&obda_profiles_fixture[0]));
    TEST_ASSERT_FALSE(obda_vs_entry_ok(NULL));

    obda_profile_signal_t s[2];
    obda_profile_entry_t e = k_entry;
    e.signals = s;
    e.signal_count = 1u;
    /* a write service never becomes a read */
    s[0] = (obda_profile_signal_t)SIG(OBDA_SIGNAL_GEAR_PARK, FIXTURE_ECU_ENGINE, k_req_write, 3u, 0u,
                                      OBDA_SIGNAL_DECODE_FLAG_BIT);
    TEST_ASSERT_FALSE(obda_vs_entry_ok(&e));
    /* unverified ECU, ECU out of range */
    s[0] = (obda_profile_signal_t)SIG(OBDA_SIGNAL_GEAR_PARK, FIXTURE_ECU_UNVERIFIED, k_req_gear, 3u, 0u,
                                      OBDA_SIGNAL_DECODE_FLAG_BIT);
    TEST_ASSERT_FALSE(obda_vs_entry_ok(&e));
    s[0].ecu = FIXTURE_ECU_COUNT;
    TEST_ASSERT_FALSE(obda_vs_entry_ok(&e));
    /* bit, offset, decode that does not fit the kind */
    s[0] = (obda_profile_signal_t)SIG(OBDA_SIGNAL_GEAR_PARK, FIXTURE_ECU_ENGINE, k_req_gear, 3u, 8u,
                                      OBDA_SIGNAL_DECODE_FLAG_BIT);
    TEST_ASSERT_FALSE(obda_vs_entry_ok(&e));
    s[0].bit = 0u;
    s[0].offset = OBDA_VS_RESP_MAX;
    TEST_ASSERT_FALSE(obda_vs_entry_ok(&e));
    s[0].offset = 3u;
    s[0].decode = OBDA_SIGNAL_DECODE_U8_KMH;
    TEST_ASSERT_FALSE(obda_vs_entry_ok(&e));
    s[0].decode = OBDA_SIGNAL_DECODE_FLAG_BIT;
    TEST_ASSERT_TRUE(obda_vs_entry_ok(&e));
    /* the signal itself not verified (review 2026-12-24): never read, even on a verified ECU */
    s[0].verified = false;
    TEST_ASSERT_FALSE(obda_vs_entry_ok(&e));
    s[0].verified = true;
    /* two signals of one kind */
    s[1] = s[0];
    e.signal_count = 2u;
    TEST_ASSERT_FALSE(obda_vs_entry_ok(&e));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_vs_set_profile(&V, &e));
    TEST_ASSERT_NULL(V.entry);

    TEST_ASSERT_FALSE(obda_vs_read_service_ok(k_req_write, sizeof k_req_write));
    TEST_ASSERT_TRUE(obda_vs_read_service_ok(k_req_hood, sizeof k_req_hood));
    TEST_ASSERT_FALSE(obda_vs_read_service_ok(k_req_hood, 0u));
}

/* ---- snapshot ------------------------------------------------------------------------------------ */

static void test_nothing_known_is_unknown(void)
{
    obda_il_vehicle_t s = snap();
    TEST_ASSERT_FALSE(s.vehicle_speed.valid);
    TEST_ASSERT_FALSE(s.gnss_speed.valid);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, s.ignition_on.value);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, s.engine_running.value);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, s.gear_park.value);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, s.doors_closed.value);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, s.hood_closed.value);
    TEST_ASSERT_FALSE(s.battery_valid);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_CUTOFF, s.power_state);
    obda_il_config_t il;
    obda_il_config_default(&il);
    TEST_ASSERT_EQUAL_INT(OBDA_IL_SPEED_STATE_UNKNOWN, obda_il_speed_state(&s, &il, g_now));
}

static void test_power_ignition_and_engine(void)
{
    /* DRIVING: ignition on; charging voltage: engine running */
    power(OBDA_POWER_DRIVING, 14100u, OBDA_YES);
    obda_il_vehicle_t s = snap();
    TEST_ASSERT_EQUAL_INT(OBDA_YES, s.ignition_on.value);
    TEST_ASSERT_EQUAL_INT(OBDA_YES, s.engine_running.value);
    TEST_ASSERT_EQUAL_UINT64(g_now, s.ignition_on.at_ms);
    TEST_ASSERT_TRUE(s.battery_valid);
    TEST_ASSERT_EQUAL_UINT32(14100u, s.battery_mv);
    TEST_ASSERT_EQUAL_INT(OBDA_POWER_DRIVING, s.power_state);

    /* DRIVING without charging (smart alternator / engine off): engine unknown */
    g_now += 1000u;
    power(OBDA_POWER_DRIVING, 12500u, OBDA_YES);
    s = snap();
    TEST_ASSERT_EQUAL_INT(OBDA_YES, s.ignition_on.value);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, s.engine_running.value);

    /* parked, CAN not monitored: ignition and engine unknown */
    g_now += 1000u;
    power(OBDA_POWER_STANDBY, 12500u, OBDA_UNKNOWN);
    s = snap();
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, s.ignition_on.value);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, s.engine_running.value);

    /* parked, CAN silent, no charging: ignition off and engine off */
    g_now += 1000u;
    power(OBDA_POWER_STANDBY, 12500u, OBDA_NO);
    s = snap();
    TEST_ASSERT_EQUAL_INT(OBDA_NO, s.ignition_on.value);
    TEST_ASSERT_EQUAL_INT(OBDA_NO, s.engine_running.value);
    TEST_ASSERT_TRUE(s.engine_off_since_valid);
    TEST_ASSERT_EQUAL_UINT64(g_now, s.engine_off_since_ms);

    /* parked, CAN silent but charging (a charger, or the engine): never "off" */
    g_now += 1000u;
    power(OBDA_POWER_STANDBY, 13800u, OBDA_NO);
    s = snap();
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, s.ignition_on.value);
    TEST_ASSERT_EQUAL_INT(OBDA_YES, s.engine_running.value);
    TEST_ASSERT_FALSE(s.engine_off_since_valid);

    /* CAN traffic while parked: ignition not proven off */
    g_now += 1000u;
    power(OBDA_POWER_STANDBY, 12500u, OBDA_YES);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, snap().ignition_on.value);

    /* an invalid ADC reading proves nothing */
    g_now += 1000u;
    obda_vs_power_t bad = {g_now, false, 0u, OBDA_NO, OBDA_POWER_STANDBY};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_on_power(&V, &bad));
    s = snap();
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, s.ignition_on.value);
    TEST_ASSERT_FALSE(s.battery_valid);

    /* time going backwards is refused */
    obda_vs_power_t old = {g_now - 1u, true, 12500u, OBDA_NO, OBDA_POWER_STANDBY};
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_vs_on_power(&V, &old));
}

static void test_staleness(void)
{
    power(OBDA_POWER_STANDBY, 12500u, OBDA_NO);
    TEST_ASSERT_EQUAL_INT(OBDA_NO, snap().ignition_on.value);
    g_now += OBDA_VS_DEFAULT_SOURCE_MAX_AGE_MS;
    TEST_ASSERT_EQUAL_INT(OBDA_NO, snap().ignition_on.value);
    g_now += 1u;
    obda_il_vehicle_t s = snap();
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, s.ignition_on.value);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, s.engine_running.value);
    TEST_ASSERT_FALSE(s.engine_off_since_valid);
    /* the battery keeps its reading time: the interlock applies its own max age */
    TEST_ASSERT_TRUE(s.battery_valid);
    TEST_ASSERT_EQUAL_UINT64(T0, s.battery_at_ms);
}

static void test_engine_off_since_needs_continuous_evidence(void)
{
    power(OBDA_POWER_STANDBY, 12500u, OBDA_NO);
    uint64_t start = g_now;
    for (int i = 0; i < 5; i++) {
        g_now += 1000u;
        power(OBDA_POWER_STANDBY, 12500u, OBDA_NO);
    }
    obda_il_vehicle_t s = snap();
    TEST_ASSERT_TRUE(s.engine_off_since_valid);
    TEST_ASSERT_EQUAL_UINT64(start, s.engine_off_since_ms);
    /* a gap longer than source_max_age_ms: the run starts again */
    g_now += 3000u;
    power(OBDA_POWER_STANDBY, 12500u, OBDA_NO);
    s = snap();
    TEST_ASSERT_EQUAL_UINT64(g_now, s.engine_off_since_ms);
    /* engine evidence in between ends the run */
    g_now += 1000u;
    power(OBDA_POWER_DRIVING, 14000u, OBDA_YES);
    g_now += 1000u;
    power(OBDA_POWER_STANDBY, 12500u, OBDA_NO);
    TEST_ASSERT_EQUAL_UINT64(g_now, snap().engine_off_since_ms);
}

static void test_gnss_speed_and_fix(void)
{
    obda_gnss_fix_t fix = {true, 479184000, 1069177000, true, 5u};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_on_gnss(&V, &fix, g_now));
    obda_il_vehicle_t s = snap();
    TEST_ASSERT_TRUE(s.gnss_speed.valid);
    TEST_ASSERT_EQUAL_UINT16(5u, s.gnss_speed.kmh_x10);
    TEST_ASSERT_EQUAL_UINT64(g_now, s.gnss_speed.at_ms);

    /* GNSS still + ignition fresh off = standstill (SECURITY.md section 2 proposal 1) */
    power(OBDA_POWER_STANDBY, 12500u, OBDA_NO);
    obda_il_config_t il;
    obda_il_config_default(&il);
    s = snap();
    TEST_ASSERT_EQUAL_INT(OBDA_IL_SPEED_STATE_STILL, obda_il_speed_state(&s, &il, g_now));

    /* a fix without speed, or no fix: no GNSS speed */
    fix.speed_valid = false;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_on_gnss(&V, &fix, g_now));
    TEST_ASSERT_FALSE(snap().gnss_speed.valid);
    obda_gnss_fix_t none = {false, 0, 0, true, 0u};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_on_gnss(&V, &none, g_now));
    s = snap();
    TEST_ASSERT_FALSE(s.gnss_speed.valid);
    TEST_ASSERT_EQUAL_INT(OBDA_IL_SPEED_STATE_UNKNOWN, obda_il_speed_state(&s, &il, g_now));
}

/* ---- reads -------------------------------------------------------------------------------------- */

static void test_no_reads_with_ignition_off_or_without_profile(void)
{
    car_answers(0u, true, true, true, true, true);
    /* no profile */
    power(OBDA_POWER_DRIVING, 14000u, OBDA_YES);
    TEST_ASSERT_EQUAL_UINT16(0u, obda_vs_refresh(&V, &k_reader, g_now));
    TEST_ASSERT_EQUAL_UINT(0u, R.begins);

    /* profile, but parked (rule 4): nothing on the bus */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_set_profile(&V, &k_entry));
    g_now += 100u;
    power(OBDA_POWER_STANDBY, 12500u, OBDA_NO);
    TEST_ASSERT_FALSE(obda_vs_reads_allowed(&V, g_now));
    TEST_ASSERT_EQUAL_UINT16(0u, obda_vs_refresh(&V, &k_reader, g_now));
    TEST_ASSERT_EQUAL_UINT(0u, R.begins);

    /* DRIVING, but the sample is stale */
    g_now += 100u;
    power(OBDA_POWER_DRIVING, 14000u, OBDA_YES);
    g_now += OBDA_VS_DEFAULT_SOURCE_MAX_AGE_MS + 1u;
    TEST_ASSERT_EQUAL_UINT16(0u, obda_vs_refresh(&V, &k_reader, g_now));
    TEST_ASSERT_EQUAL_UINT(0u, R.reads);
}

static void test_reads_decode_and_stamp(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_set_profile(&V, &k_entry));
    car_answers(0u, true, true, false, true, true);
    /* ignition on, engine off (no charging), standing */
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    R.begin_ms = 5u;
    R.read_ms = 20u;
    uint64_t t_begin = g_now;
    TEST_ASSERT_EQUAL_UINT16(6u, obda_vs_refresh(&V, &k_reader, g_now));
    TEST_ASSERT_EQUAL_UINT(1u, R.begins);
    TEST_ASSERT_EQUAL_UINT(1u, R.ends);
    obda_il_vehicle_t s = snap();
    TEST_ASSERT_TRUE(s.vehicle_speed.valid);
    TEST_ASSERT_EQUAL_UINT16(0u, s.vehicle_speed.kmh_x10);
    /* stamped when its request was sent: after the bus start, before the answer */
    TEST_ASSERT_EQUAL_UINT64(t_begin, s.vehicle_speed.at_ms);
    TEST_ASSERT_EQUAL_INT(OBDA_YES, s.gear_park.value);
    TEST_ASSERT_EQUAL_INT(OBDA_YES, s.doors_closed.value);
    TEST_ASSERT_EQUAL_INT(OBDA_NO, s.hood_closed.value); /* bit 7 clear */
    TEST_ASSERT_EQUAL_INT(OBDA_YES, s.ignition_on.value);
    TEST_ASSERT_TRUE(s.gear_park.at_ms > s.vehicle_speed.at_ms);
    obda_il_config_t il;
    obda_il_config_default(&il);
    TEST_ASSERT_EQUAL_INT(OBDA_IL_SPEED_STATE_STILL, obda_il_speed_state(&s, &il, g_now));

    /* fresh values are not read again */
    R.reads = 0u;
    TEST_ASSERT_EQUAL_UINT16(0u, obda_vs_refresh(&V, &k_reader, g_now));
    TEST_ASSERT_EQUAL_UINT(0u, R.reads);
    /* after refresh_age_ms they are */
    g_now = t_begin + OBDA_VS_DEFAULT_REFRESH_AGE_MS + 200u;
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    TEST_ASSERT_EQUAL_UINT16(6u, obda_vs_refresh(&V, &k_reader, g_now));

    /* speed in km/h -> 0.1 km/h */
    const uint8_t moving[] = {0x41u, 0x0Du, 87u};
    rule(k_req_speed, sizeof k_req_speed, moving, sizeof moving, OBDA_OK);
    g_now += 1000u;
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    (void)obda_vs_refresh(&V, &k_reader, g_now);
    TEST_ASSERT_EQUAL_UINT16(870u, snap().vehicle_speed.kmh_x10);
}

static void test_failed_reads_are_unknown(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_set_profile(&V, &k_entry));
    car_answers(0u, true, true, true, true, true);
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    (void)obda_vs_refresh(&V, &k_reader, g_now);
    TEST_ASSERT_EQUAL_INT(OBDA_YES, snap().gear_park.value);

    /* negative response, wrong DID echo, too short, timeout */
    const uint8_t nrc[] = {0x7Fu, 0x22u, 0x31u};
    const uint8_t other_did[] = {0x62u, 0xF0u, 0x11u, 0x01u};
    const uint8_t short_doors[] = {0x62u, 0xF0u, 0x20u};
    rule(k_req_gear, sizeof k_req_gear, nrc, sizeof nrc, OBDA_OK);
    rule(k_req_locked, sizeof k_req_locked, other_did, sizeof other_did, OBDA_OK);
    rule(k_req_doors, sizeof k_req_doors, short_doors, sizeof short_doors, OBDA_OK);
    rule(k_req_hood, sizeof k_req_hood, NULL, 0u, OBDA_ERR_NOT_FOUND);
    rule(k_req_speed, sizeof k_req_speed, NULL, 0u, OBDA_ERR_NOT_FOUND);
    g_now += 1000u;
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    (void)obda_vs_refresh(&V, &k_reader, g_now);
    obda_il_vehicle_t s = snap();
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, s.gear_park.value);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, s.doors_closed.value);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, s.hood_closed.value);
    TEST_ASSERT_FALSE(s.vehicle_speed.valid);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, V.sig[OBDA_SIGNAL_LOCKED].value);

    /* not retried before retry_ms */
    car_answers(0u, true, true, true, true, true);
    R.reads = 0u;
    g_now += OBDA_VS_DEFAULT_RETRY_MS - 1u;
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    (void)obda_vs_refresh(&V, &k_reader, g_now);
    TEST_ASSERT_EQUAL_UINT(1u, R.reads); /* only ignition_on, which answered */
    g_now += 1u;
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    (void)obda_vs_refresh(&V, &k_reader, g_now);
    TEST_ASSERT_EQUAL_INT(OBDA_YES, snap().gear_park.value);

    /* bus busy: nothing read, the old readings keep their times */
    uint64_t gear_at = V.sig[OBDA_SIGNAL_GEAR_PARK].at_ms;
    R.fail_begin = true;
    R.ends = 0u;
    g_now += 2000u;
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    TEST_ASSERT_EQUAL_UINT16(0u, obda_vs_refresh(&V, &k_reader, g_now));
    TEST_ASSERT_EQUAL_UINT(0u, R.ends);
    TEST_ASSERT_EQUAL_UINT64(gear_at, V.sig[OBDA_SIGNAL_GEAR_PARK].at_ms);
}

static void test_only_standard_obd_while_engine_runs_or_moving(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_set_profile(&V, &k_entry));
    car_answers(0u, true, true, true, true, true);
    /* engine running (charging): only 01 / 09 requests */
    power(OBDA_POWER_DRIVING, 14200u, OBDA_YES);
    TEST_ASSERT_EQUAL_UINT16(2u, obda_vs_refresh(&V, &k_reader, g_now)); /* speed, ignition */
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, snap().gear_park.value);

    /* engine off but the car moves: the speed read stops the rest */
    obda_vs_t fresh_vs;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_init(&fresh_vs, NULL));
    V = fresh_vs;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_set_profile(&V, &k_entry));
    car_answers(12u, true, true, true, true, true);
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    TEST_ASSERT_EQUAL_UINT16(2u, obda_vs_refresh(&V, &k_reader, g_now));
    TEST_ASSERT_EQUAL_UINT16(120u, snap().vehicle_speed.kmh_x10);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, snap().doors_closed.value);
}

/* ---- wired inputs of a remote-start install (no OBD) ---- */

static void wired(obda_vs_wired_t in, obda_tristate_t v)
{
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_on_wired(&V, in, v, g_now));
}

static void test_wired_no_obd_engine_off_needs_ignition_wire_and_no_charge(void)
{
    /* parked, CAN not monitored, no profile: voltage alone says nothing */
    power(OBDA_POWER_STANDBY, 12500u, OBDA_UNKNOWN);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, snap().engine_running.value);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, snap().ignition_on.value);
    wired(OBDA_VS_WIRED_IGNITION, OBDA_NO);
    TEST_ASSERT_EQUAL_INT(OBDA_NO, snap().ignition_on.value);
    TEST_ASSERT_EQUAL_INT(OBDA_NO, snap().engine_running.value);
    /* charging voltage wins (engine YES), ignition wire off notwithstanding */
    power(OBDA_POWER_DRIVING, 14100u, OBDA_UNKNOWN);
    TEST_ASSERT_EQUAL_INT(OBDA_YES, snap().engine_running.value);
    /* ignition wire on: ignition YES, engine not NO */
    power(OBDA_POWER_STANDBY, 12500u, OBDA_UNKNOWN);
    wired(OBDA_VS_WIRED_IGNITION, OBDA_YES);
    TEST_ASSERT_EQUAL_INT(OBDA_YES, snap().ignition_on.value);
    TEST_ASSERT_NOT_EQUAL(OBDA_NO, snap().engine_running.value);
    /* a stale ignition wire sample says nothing */
    wired(OBDA_VS_WIRED_IGNITION, OBDA_NO);
    g_now += V.cfg.source_max_age_ms + 1u;
    power(OBDA_POWER_STANDBY, 12500u, OBDA_UNKNOWN);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, snap().engine_running.value);
}

static void test_wired_module_status_says_running_only(void)
{
    power(OBDA_POWER_STANDBY, 12500u, OBDA_UNKNOWN);
    wired(OBDA_VS_WIRED_IGNITION, OBDA_NO);
    wired(OBDA_VS_WIRED_MODULE_RUNNING, OBDA_YES); /* smart alternator: no charging voltage */
    TEST_ASSERT_EQUAL_INT(OBDA_YES, snap().engine_running.value);
    wired(OBDA_VS_WIRED_MODULE_RUNNING, OBDA_NO); /* says nothing on its own */
    TEST_ASSERT_EQUAL_INT(OBDA_NO, snap().engine_running.value); /* ignition wire + voltage do */
    wired(OBDA_VS_WIRED_IGNITION, OBDA_UNKNOWN);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, snap().engine_running.value);
}

static void test_wired_doors_hood_open_wins_and_handbrake(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, snap().handbrake_on.value);
    wired(OBDA_VS_WIRED_HANDBRAKE, OBDA_YES);
    TEST_ASSERT_EQUAL_INT(OBDA_YES, snap().handbrake_on.value);
    wired(OBDA_VS_WIRED_DOORS_CLOSED, OBDA_YES);
    TEST_ASSERT_EQUAL_INT(OBDA_YES, snap().doors_closed.value);
    /* the profile says a door is open: open wins */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_set_profile(&V, &k_entry));
    car_answers(0u, true, false, true, true, true);
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    (void)obda_vs_refresh(&V, &k_reader, g_now);
    TEST_ASSERT_EQUAL_INT(OBDA_NO, snap().doors_closed.value);
    /* and the wire wins the other way too */
    car_answers(0u, true, true, true, true, true);
    g_now += V.cfg.refresh_age_ms + 1u;
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    (void)obda_vs_refresh(&V, &k_reader, g_now);
    wired(OBDA_VS_WIRED_DOORS_CLOSED, OBDA_NO);
    wired(OBDA_VS_WIRED_HOOD_CLOSED, OBDA_NO);
    TEST_ASSERT_EQUAL_INT(OBDA_NO, snap().doors_closed.value);
    TEST_ASSERT_EQUAL_INT(OBDA_NO, snap().hood_closed.value);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_vs_on_wired(&V, OBDA_VS_WIRED_COUNT, OBDA_YES, g_now));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_vs_on_wired(NULL, OBDA_VS_WIRED_HANDBRAKE, OBDA_YES, g_now));
}

/* Brake switch: pressed now, a latched press between samples, and the standstill sources the
 * interlock uses to decide whether a start could ever be stopped again (finding A). */
static void test_wired_brake_latch_module_status_and_sources(void)
{
    TEST_ASSERT_EQUAL_UINT8(0u, snap().sources);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, snap().brake_pressed.value);
    TEST_ASSERT_FALSE(snap().brake_press_seen);
    wired(OBDA_VS_WIRED_BRAKE, OBDA_NO);
    TEST_ASSERT_EQUAL_INT(OBDA_NO, snap().brake_pressed.value);
    TEST_ASSERT_EQUAL_UINT8(OBDA_IL_SRC_BRAKE, snap().sources);
    uint64_t pressed_at = g_now;
    wired(OBDA_VS_WIRED_BRAKE, OBDA_YES); /* e.g. the edge interrupt */
    g_now += 100u;
    wired(OBDA_VS_WIRED_BRAKE, OBDA_NO); /* released before the next sample */
    obda_il_vehicle_t v = snap();
    TEST_ASSERT_EQUAL_INT(OBDA_NO, v.brake_pressed.value);
    TEST_ASSERT_TRUE(v.brake_press_seen);
    TEST_ASSERT_EQUAL_UINT64(pressed_at, v.brake_press_ms);
    /* an older press never moves the latch back */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_on_wired(&V, OBDA_VS_WIRED_BRAKE, OBDA_YES, pressed_at - 5u));
    TEST_ASSERT_EQUAL_UINT64(pressed_at, snap().brake_press_ms);
    wired(OBDA_VS_WIRED_BRAKE, OBDA_NO);
    /* the module status output is passed on as it is (finding D) */
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, snap().module_running.value);
    wired(OBDA_VS_WIRED_MODULE_RUNNING, OBDA_NO);
    TEST_ASSERT_EQUAL_INT(OBDA_NO, snap().module_running.value);
    /* GNSS: once the receiver sent anything */
    obda_gnss_fix_t nofix;
    memset(&nofix, 0, sizeof nofix);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_on_gnss(&V, &nofix, g_now));
    TEST_ASSERT_EQUAL_UINT8(OBDA_IL_SRC_BRAKE | OBDA_IL_SRC_GNSS, snap().sources);
    /* car speed: only with CAN reads on and a speed signal in the selected profile */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_set_profile(&V, &k_entry));
    TEST_ASSERT_EQUAL_UINT8(0u, snap().sources & OBDA_IL_SRC_CAR_SPEED);
    obda_vs_config_t c;
    obda_vs_config_default(&c);
    TEST_ASSERT_FALSE(c.can_reads);
    c.can_reads = true;
    obda_vs_t with_reads;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_init(&with_reads, &c));
    obda_il_vehicle_t out;
    obda_vs_snapshot(&with_reads, g_now, &out);
    TEST_ASSERT_EQUAL_UINT8(0u, out.sources); /* no profile yet */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_set_profile(&with_reads, &k_entry));
    obda_vs_snapshot(&with_reads, g_now, &out);
    TEST_ASSERT_EQUAL_UINT8(OBDA_IL_SRC_CAR_SPEED, out.sources);
}

static void test_profile_change_clears_readings(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_set_profile(&V, &k_entry));
    car_answers(0u, true, true, true, true, true);
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    (void)obda_vs_refresh(&V, &k_reader, g_now);
    TEST_ASSERT_EQUAL_INT(OBDA_YES, snap().gear_park.value);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_set_profile(&V, NULL));
    obda_il_vehicle_t s = snap();
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, s.gear_park.value);
    TEST_ASSERT_FALSE(s.vehicle_speed.valid);
    TEST_ASSERT_EQUAL_INT(OBDA_YES, s.ignition_on.value); /* power evidence stays */
}

/* ---- STATUS / LOCATE ------------------------------------------------------------------------ */

static void test_status_data(void)
{
    obda_pipe_exec_result_t r;
    /* no source since boot */
    obda_vs_report(&V, OBDA_CMD_STATUS, g_now, &r);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_UNSUPPORTED, r.status);

    /* locked read with the ignition on, then the car is switched off */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_set_profile(&V, &k_entry));
    /* the ignition signal already reads off (switched off right after this read) */
    car_answers(0u, true, true, true, false, true);
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    (void)obda_vs_refresh(&V, &k_reader, g_now);
    g_now += 1000u;
    power(OBDA_POWER_STANDBY, 12600u, OBDA_NO);
    g_now += 500u;
    obda_vs_report(&V, OBDA_CMD_STATUS, g_now, &r);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_OK, r.status);
    TEST_ASSERT_EQUAL_STRING("v12.6,L1,E0", r.data); /* command-protocol.md section 3 example */
    TEST_ASSERT_EQUAL_UINT8(4u, r.field_count);
    TEST_ASSERT_FALSE(field(&r, "vbat_mv")->is_bool);
    TEST_ASSERT_EQUAL_INT64(12600, field(&r, "vbat_mv")->value);
    TEST_ASSERT_TRUE(field(&r, "locked")->is_bool);
    TEST_ASSERT_EQUAL_INT64(1, field(&r, "locked")->value);
    TEST_ASSERT_EQUAL_INT64(0, field(&r, "engine")->value);
    TEST_ASSERT_EQUAL_INT64(0, field(&r, "ignition")->value);

    /* engine running, ignition on; locked too old: left out, never guessed */
    g_now += OBDA_VS_DEFAULT_REPORT_MAX_AGE_MS;
    power(OBDA_POWER_DRIVING, 14049u, OBDA_YES);
    R.fail_begin = true;
    obda_vs_report(&V, OBDA_CMD_STATUS, g_now, &r);
    TEST_ASSERT_EQUAL_STRING("v14.0,E1", r.data);
    TEST_ASSERT_NULL(field(&r, "locked"));
    TEST_ASSERT_EQUAL_INT64(1, field(&r, "ignition")->value);

    /* a voltage outside the API range is left out; nothing fresh at all = BUSY */
    g_now += 1000u;
    power(OBDA_POWER_STANDBY, 60001u, OBDA_UNKNOWN);
    obda_vs_report(&V, OBDA_CMD_STATUS, g_now, &r);
    TEST_ASSERT_NULL(field(&r, "vbat_mv"));
    g_now += OBDA_VS_DEFAULT_REPORT_MAX_AGE_MS + 1u;
    obda_vs_report(&V, OBDA_CMD_STATUS, g_now, &r);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_BUSY, r.status);
    TEST_ASSERT_EQUAL_UINT8(0u, r.field_count);
    TEST_ASSERT_EQUAL_STRING("", r.data);

    /* not a query command */
    obda_vs_report(&V, OBDA_CMD_LOCK, g_now, &r);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_UNSUPPORTED, r.status);
    obda_vs_report(NULL, OBDA_CMD_STATUS, g_now, &r);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_UNSUPPORTED, r.status);
}

static void test_status_conflicting_sources_fail_safe(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_set_profile(&V, &k_entry));
    car_answers(0u, true, true, true, true, true);
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    (void)obda_vs_refresh(&V, &k_reader, g_now);
    g_now += 1000u;
    power(OBDA_POWER_STANDBY, 12600u, OBDA_NO); /* power: ignition off; the signal read 1 s ago: on */

    /* YES wins (the fail-safe side): ignition on, engine unknown, so STATUS leaves the engine out */
    obda_pipe_exec_result_t r;
    obda_vs_report(&V, OBDA_CMD_STATUS, g_now, &r);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_OK, r.status);
    TEST_ASSERT_EQUAL_STRING("v12.6,L1", r.data);
    TEST_ASSERT_NULL(field(&r, "engine"));
    TEST_ASSERT_EQUAL_INT64(1, field(&r, "ignition")->value);
    obda_il_vehicle_t s = snap();
    TEST_ASSERT_EQUAL_INT(OBDA_YES, s.ignition_on.value);
    TEST_ASSERT_EQUAL_INT(OBDA_UNKNOWN, s.engine_running.value);

    /* once the signal is older than source_max_age_ms the power sample alone decides */
    g_now += OBDA_VS_DEFAULT_SOURCE_MAX_AGE_MS;
    power(OBDA_POWER_STANDBY, 12600u, OBDA_NO);
    s = snap();
    TEST_ASSERT_EQUAL_INT(OBDA_NO, s.ignition_on.value);
    TEST_ASSERT_EQUAL_INT(OBDA_NO, s.engine_running.value);
}

static void expect_locate(int32_t lat, int32_t lon, const char *sms)
{
    obda_gnss_fix_t fix = {true, lat, lon, true, 0u};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_on_gnss(&V, &fix, g_now));
    obda_pipe_exec_result_t r;
    obda_vs_report(&V, OBDA_CMD_LOCATE, g_now, &r);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_OK, r.status);
    TEST_ASSERT_EQUAL_STRING(sms, r.data);
    TEST_ASSERT_EQUAL_UINT8(2u, r.field_count);
    TEST_ASSERT_EQUAL_INT64(lat, field(&r, "lat_e7")->value);
    TEST_ASSERT_EQUAL_INT64(lon, field(&r, "lon_e7")->value);
    TEST_ASSERT_FALSE(field(&r, "lon_e7")->is_bool);
}

static void test_locate_data(void)
{
    obda_pipe_exec_result_t r;
    obda_vs_report(&V, OBDA_CMD_LOCATE, g_now, &r);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_UNSUPPORTED, r.status); /* no GNSS since boot */

    expect_locate(479184000, 1069177000, "47.9184,106.9177"); /* section 3 example */
    expect_locate(479184000, -1069177000, "47.9184,-106.9177");
    expect_locate(-338688499, -1512100500, "-33.8688,-151.2101"); /* half away from zero */
    expect_locate(-499, 900000000, "0.0000,90.0000");             /* no "-0.0000" */
    expect_locate(-900000000, -1800000000, "-90.0000,-180.0000");

    /* an old fix or no fix: no position, never the last known one */
    g_now += OBDA_VS_DEFAULT_FIX_MAX_AGE_MS + 1u;
    obda_vs_report(&V, OBDA_CMD_LOCATE, g_now, &r);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_BUSY, r.status);
    TEST_ASSERT_EQUAL_UINT8(0u, r.field_count);
    obda_gnss_fix_t none = {false, 0, 0, false, 0u};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_on_gnss(&V, &none, g_now));
    obda_vs_report(&V, OBDA_CMD_LOCATE, g_now, &r);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_BUSY, r.status);
}

/* The data keys and value types are exactly those of command-reply-v1.json (section 8.2). */
static void test_status_locate_keys_match_reply_vectors(void)
{
    vec_load(&g_reply, "command-reply-v1.json");
    char json[OBDA_PIPE_JSON_MAX];
    golden("status_result", json, sizeof json);
    obda_json_node_t nodes[64];
    char strbuf[OBDA_PIPE_JSON_MAX];
    obda_json_doc_t doc = {nodes, 64u, 0u, strbuf, sizeof strbuf, 0u, 8u};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_json_parse(&doc, json, strlen(json)));
    uint32_t data = obda_json_get(&doc, 0u, "data");
    TEST_ASSERT_TRUE(data != OBDA_JSON_NONE);

    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_set_profile(&V, &k_entry));
    /* the ignition signal already reads off (switched off right after this read) */
    car_answers(0u, true, true, true, false, true);
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    (void)obda_vs_refresh(&V, &k_reader, g_now);
    g_now += 1000u;
    power(OBDA_POWER_STANDBY, 12600u, OBDA_NO);
    obda_pipe_exec_result_t r;
    obda_vs_report(&V, OBDA_CMD_STATUS, g_now, &r);
    /* every key of the vector, with its type and value; ignition is the one key more */
    for (uint32_t c = doc.nodes[data].first_child; c != OBDA_JSON_NONE; c = doc.nodes[c].next) {
        char key[OBDA_PIPE_FIELD_KEY_MAX + 1u];
        snprintf(key, sizeof key, "%.*s", (int)doc.nodes[c].key_len, doc.nodes[c].key);
        const obda_pipe_field_t *f = field(&r, key);
        TEST_ASSERT_NOT_NULL_MESSAGE(f, key);
        TEST_ASSERT_EQUAL_MESSAGE(doc.nodes[c].type == OBDA_JSON_BOOL, f->is_bool, key);
        TEST_ASSERT_EQUAL_INT64_MESSAGE(doc.nodes[c].i, f->value, key);
    }
    TEST_ASSERT_EQUAL_UINT8(doc.nodes[data].count + 1u, r.field_count);
    TEST_ASSERT_NOT_NULL(field(&r, "ignition"));
    vec_free(&g_reply);
}

/* ---- vehicle identification and profile selection ------------------------------------------ */

static size_t vin_resp(uint8_t *out, const char *vin, size_t pad_front, size_t pad_back)
{
    size_t n = 0u;
    out[n++] = 0x49u;
    out[n++] = 0x02u;
    out[n++] = 0x01u;
    for (size_t i = 0u; i < pad_front; i++) {
        out[n++] = 0x00u;
    }
    memcpy(out + n, vin, strlen(vin));
    n += strlen(vin);
    for (size_t i = 0u; i < pad_back; i++) {
        out[n++] = (uint8_t)' ';
    }
    return n;
}

static void test_vin_parse_keeps_only_the_wmi(void)
{
    uint8_t b[40];
    obda_vident_t id;
    memset(&id, 0, sizeof id);
    /* synthetic 17-character VINs (valid charset, not real vehicles) */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vident_parse_vin(b, vin_resp(b, "TSTAB12C3D4567890", 0u, 0u), &id));
    TEST_ASSERT_TRUE(id.has_wmi);
    TEST_ASSERT_EQUAL_STRING("TST", id.wmi);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vident_parse_vin(b, vin_resp(b, "ts1ab12c3d4567890", 2u, 1u), &id));
    TEST_ASSERT_EQUAL_STRING("TS1", id.wmi);
    /* I, O, Q are not VIN characters; a chassis number has no WMI */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vident_parse_vin(b, vin_resp(b, "TSTAB12C3D456789I", 0u, 0u), &id));
    TEST_ASSERT_FALSE(id.has_wmi);
    TEST_ASSERT_EQUAL_STRING("", id.wmi);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vident_parse_vin(b, vin_resp(b, "ZVW30-1234567", 0u, 0u), &id));
    TEST_ASSERT_FALSE(id.has_wmi);
    /* not a 49 02 answer */
    const uint8_t calid_answer[] = {0x49u, 0x04u, 0x01u};
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_vident_parse_vin(calid_answer, sizeof calid_answer, &id));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_vident_parse_vin(NULL, 0u, &id));
    /* the struct has no room for a full VIN */
    TEST_ASSERT_TRUE(sizeof id.wmi < 17u);
}

static void test_calid_parse(void)
{
    uint8_t b[3u + 3u * 16u];
    memset(b, 0, sizeof b);
    b[0] = 0x49u;
    b[1] = 0x04u;
    b[2] = 0x03u;
    memcpy(b + 3, "tstcal0123", 10u);
    /* block 2: empty; block 3: space padded */
    memcpy(b + 3 + 32, "  XYZ-9         ", 16u);
    obda_vident_t id;
    memset(&id, 0, sizeof id);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vident_parse_calid(b, sizeof b, &id));
    TEST_ASSERT_EQUAL_UINT8(2u, id.calid_count);
    TEST_ASSERT_EQUAL_STRING("TSTCAL0123", id.calid[0]);
    TEST_ASSERT_EQUAL_STRING("XYZ-9", id.calid[1]);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_vident_parse_calid(b, sizeof b - 1u, &id));
    b[1] = 0x02u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_vident_parse_calid(b, sizeof b, &id));
}

static void test_vident_read(void)
{
    const obda_profile_ecu_t obd = {"obd", 0x7E0u, 0x7E8u, false, true};
    const uint8_t req_vin[] = {0x09u, 0x02u};
    const uint8_t req_calid[] = {0x09u, 0x04u};
    uint8_t v[40];
    uint8_t c[3u + 16u];
    memset(c, 0, sizeof c);
    c[0] = 0x49u;
    c[1] = 0x04u;
    c[2] = 0x01u;
    memcpy(c + 3, "TSTCAL77", 8u);
    rule(req_vin, sizeof req_vin, v, vin_resp(v, "TSTAB12C3D4567890", 0u, 0u), OBDA_OK);
    rule(req_calid, sizeof req_calid, c, sizeof c, OBDA_OK);
    obda_vident_t id;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vident_read(&k_reader, &obd, &id));
    TEST_ASSERT_EQUAL_STRING("TST", id.wmi);
    TEST_ASSERT_EQUAL_UINT8(1u, id.calid_count);
    TEST_ASSERT_EQUAL_STRING("TSTCAL77", id.calid[0]);
    TEST_ASSERT_EQUAL_UINT(2u, R.reads);
    TEST_ASSERT_EQUAL_UINT(1u, R.ends);
    TEST_ASSERT_EQUAL_UINT32(0x7E0u, R.last_tx);

    /* the selection with what was read */
    obda_vsel_t sel = obda_vsel_select(obda_profiles_fixture, &id, true);
    TEST_ASSERT_EQUAL_INT(OBDA_VSEL_SELECTED, sel.status);
    TEST_ASSERT_EQUAL_PTR(&obda_profiles_fixture[0], sel.entry);
    TEST_ASSERT_TRUE(sel.by_calid && sel.by_wmi);

    /* nothing answers */
    memset(&R, 0, sizeof R);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_NOT_FOUND, obda_vident_read(&k_reader, &obd, &id));
    TEST_ASSERT_EQUAL_UINT(1u, R.ends);
    R.reads = 0u;
    R.fail_begin = true;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_RATE_LIMITED, obda_vident_read(&k_reader, &obd, &id));
    TEST_ASSERT_EQUAL_UINT(0u, R.reads);
}

static obda_vident_t ident(const char *wmi, const char *calid)
{
    obda_vident_t id;
    memset(&id, 0, sizeof id);
    if (wmi != NULL) {
        id.has_wmi = true;
        snprintf(id.wmi, sizeof id.wmi, "%s", wmi);
    }
    if (calid != NULL) {
        id.calid_count = 1u;
        snprintf(id.calid[0], sizeof id.calid[0], "%s", calid);
    }
    return id;
}

static void test_profile_selection(void)
{
    obda_vident_t id = ident("TS1", "TSTCAL0001");
    obda_vsel_t sel = obda_vsel_select(obda_profiles_fixture, &id, true);
    TEST_ASSERT_EQUAL_INT(OBDA_VSEL_SELECTED, sel.status);
    TEST_ASSERT_EQUAL_STRING("test-cgen", sel.entry->profile->id);
    TEST_ASSERT_EQUAL_UINT(0u, sel.index);
    TEST_ASSERT_EQUAL_STRING("SELECTED", obda_vsel_status_name(sel.status));

    /* CALID alone is enough; WMI alone only without require_calid */
    id = ident(NULL, "tstcal");
    TEST_ASSERT_EQUAL_INT(OBDA_VSEL_SELECTED, obda_vsel_select(obda_profiles_fixture, &id, true).status);
    id = ident("TST", NULL);
    sel = obda_vsel_select(obda_profiles_fixture, &id, true);
    TEST_ASSERT_EQUAL_INT(OBDA_VSEL_NEEDS_CALID, sel.status);
    TEST_ASSERT_NULL(sel.entry);
    TEST_ASSERT_EQUAL_INT(OBDA_VSEL_SELECTED, obda_vsel_select(obda_profiles_fixture, &id, false).status);
    /* no match; the real (empty) set never selects */
    id = ident("ABC", "OTHER");
    TEST_ASSERT_EQUAL_INT(OBDA_VSEL_NONE, obda_vsel_select(obda_profiles_fixture, &id, false).status);
    id = ident("TST", "TSTCAL");
    TEST_ASSERT_EQUAL_INT(OBDA_VSEL_NONE, obda_vsel_select(obda_profiles, &id, false).status);
    TEST_ASSERT_EQUAL_INT(OBDA_VSEL_NONE, obda_vsel_select(NULL, &id, false).status);
}

static void test_profile_selection_ties_and_bad_entries(void)
{
    static const char *const wmi[] = {"TSA"};
    static const char *const cal_short[] = {"CAL"};
    static const char *const cal_long[] = {"CALA1"};
    obda_profile_entry_t set[4];
    memset(set, 0, sizeof set);
    set[0] = k_entry; /* TSA, CALA */
    set[1] = k_entry;
    set[1].calid_prefix = cal_short;
    set[2] = k_entry;
    set[2].calid_prefix = cal_long;

    /* the longer CALID prefix wins */
    obda_vident_t id = ident("TSA", "CALA1XYZ");
    obda_vsel_t sel = obda_vsel_select(set, &id, true);
    TEST_ASSERT_EQUAL_INT(OBDA_VSEL_SELECTED, sel.status);
    TEST_ASSERT_EQUAL_UINT(2u, sel.index);
    /* CALA2: entries 0 (CALA) wins over 1 (CAL) */
    id = ident("TSA", "CALA2");
    TEST_ASSERT_EQUAL_UINT(0u, obda_vsel_select(set, &id, true).index);
    /* two profiles tie: none */
    set[1].calid_prefix = k_calid_a;
    TEST_ASSERT_EQUAL_INT(OBDA_VSEL_AMBIGUOUS, obda_vsel_select(set, &id, true).status);
    /* WMI-only tie */
    id = ident("TSA", NULL);
    TEST_ASSERT_EQUAL_INT(OBDA_VSEL_AMBIGUOUS, obda_vsel_select(set, &id, false).status);

    /* an entry the vehicle-state service would refuse is never selected */
    static const obda_profile_signal_t bad_sig[] = {
        SIG(OBDA_SIGNAL_GEAR_PARK, FIXTURE_ECU_UNVERIFIED, k_req_gear, 3u, 0u, OBDA_SIGNAL_DECODE_FLAG_BIT),
    };
    memset(set, 0, sizeof set);
    set[0] = k_entry;
    set[0].signals = bad_sig;
    set[0].signal_count = 1u;
    set[0].vin_wmi = wmi;
    id = ident("TSA", "CALA");
    TEST_ASSERT_EQUAL_INT(OBDA_VSEL_NONE, obda_vsel_select(set, &id, false).status);
}

static void test_reidentification_keeps_or_drops(void)
{
    const obda_profile_entry_t *a = &obda_profiles_fixture[0];
    obda_vsel_t selected = {OBDA_VSEL_SELECTED, &k_entry, 3u, true, true};
    obda_vsel_t none = {OBDA_VSEL_NONE, NULL, 0u, false, false};
    obda_vsel_t tie = {OBDA_VSEL_AMBIGUOUS, NULL, 0u, true, false};
    obda_vsel_t wmi_only = {OBDA_VSEL_NEEDS_CALID, NULL, 0u, false, true};
    /* read: whatever was selected now, also replacing a kept profile */
    TEST_ASSERT_EQUAL_PTR(&k_entry, obda_vsel_after_ident(a, OBDA_OK, &selected, false));
    TEST_ASSERT_EQUAL_PTR(&k_entry, obda_vsel_after_ident(NULL, OBDA_OK, &selected, true));
    /* read but no match (another car), a tie or a WMI alone: the kept profile is dropped */
    TEST_ASSERT_NULL(obda_vsel_after_ident(a, OBDA_OK, &none, false));
    TEST_ASSERT_NULL(obda_vsel_after_ident(a, OBDA_OK, &tie, false));
    TEST_ASSERT_NULL(obda_vsel_after_ident(a, OBDA_OK, &wmi_only, false));
    TEST_ASSERT_NULL(obda_vsel_after_ident(a, OBDA_OK, NULL, false));
    /* not read: kept while tries are left, dropped after the last one */
    TEST_ASSERT_EQUAL_PTR(a, obda_vsel_after_ident(a, OBDA_ERR_NOT_FOUND, &selected, false));
    TEST_ASSERT_EQUAL_PTR(a, obda_vsel_after_ident(a, OBDA_ERR_RATE_LIMITED, NULL, false));
    TEST_ASSERT_NULL(obda_vsel_after_ident(a, OBDA_ERR_NOT_FOUND, &selected, true));
    TEST_ASSERT_NULL(obda_vsel_after_ident(NULL, OBDA_ERR_NOT_FOUND, NULL, false));
}

static void test_selection_restore(void)
{
    const char *sha = obda_profiles_fixture[0].content_sha256;
    TEST_ASSERT_EQUAL_PTR(&obda_profiles_fixture[0], obda_vsel_find(obda_profiles_fixture, 0u, sha));
    TEST_ASSERT_NULL(obda_vsel_find(obda_profiles_fixture, 0u, "00"));
    TEST_ASSERT_NULL(obda_vsel_find(obda_profiles_fixture, 1u, sha)); /* past the end */
    TEST_ASSERT_NULL(obda_vsel_find(obda_profiles, 0u, sha));
    TEST_ASSERT_NULL(obda_vsel_find(obda_profiles_fixture, 0u, NULL));
}

/* ---- CAN reader ------------------------------------------------------------------------------- */

typedef struct {
    uint32_t now;
    bool begun;
    unsigned begins, ends;
    obda_can_frame_t sent[16];
    uint32_t sent_t[16];
    size_t n_sent;
    obda_can_frame_t q[16];
    size_t n_q;
    size_t q_pos;
    /* answers to the next request, queued when it is sent */
    uint8_t ans[3][32];
    size_t ans_len[3];
    size_t n_ans;
    uint32_t ans_id;
} fake_bus_t;

static fake_bus_t FB;

static void fb_queue(uint32_t id, const uint8_t *d, size_t n)
{
    TEST_ASSERT_TRUE(FB.n_q < 16u);
    obda_can_frame_t *f = &FB.q[FB.n_q++];
    memset(f, 0xAA, sizeof *f);
    f->id = id;
    f->extended = false;
    f->dlc = 8u;
    memcpy(f->data, d, n);
}

/* Queues one ISO-TP message: a single frame, or a first frame (the rest follows our FC). */
static void fb_answer(uint32_t id, const uint8_t *data, size_t len)
{
    uint8_t b[8];
    if (len <= 7u) {
        b[0] = (uint8_t)len;
        memcpy(b + 1, data, len);
        fb_queue(id, b, len + 1u);
        return;
    }
    b[0] = (uint8_t)(0x10u | (len >> 8));
    b[1] = (uint8_t)len;
    memcpy(b + 2, data, 6u);
    fb_queue(id, b, 8u);
    uint8_t sn = 1u;
    for (size_t off = 6u; off < len; off += 7u) {
        size_t n = len - off < 7u ? len - off : 7u;
        b[0] = (uint8_t)(0x20u | sn);
        memcpy(b + 1, data + off, n);
        fb_queue(id, b, n + 1u);
        sn = (uint8_t)((sn + 1u) & 0x0Fu);
    }
}

static obda_err_t fb_begin(void *u)
{
    (void)u;
    FB.begins++;
    FB.begun = true;
    return OBDA_OK;
}

static void fb_end(void *u)
{
    (void)u;
    FB.ends++;
    FB.begun = false;
}

static obda_err_t fb_send(void *u, const obda_can_frame_t *f)
{
    (void)u;
    TEST_ASSERT_TRUE(FB.begun);
    TEST_ASSERT_TRUE(FB.n_sent < 16u);
    FB.sent_t[FB.n_sent] = FB.now;
    FB.sent[FB.n_sent++] = *f;
    if ((f->data[0] & 0xF0u) == 0x00u) { /* a request (single frame): release the answers */
        for (size_t i = 0u; i < FB.n_ans; i++) {
            fb_answer(FB.ans_id, FB.ans[i], FB.ans_len[i]);
        }
        FB.n_ans = 0u;
    }
    return OBDA_OK;
}

static obda_err_t fb_recv(void *u, obda_can_frame_t *f, uint32_t timeout_ms)
{
    (void)u;
    if (FB.q_pos < FB.n_q) {
        *f = FB.q[FB.q_pos++];
        FB.now += 1u;
        return OBDA_OK;
    }
    FB.now += timeout_ms;
    return OBDA_ERR_NOT_FOUND;
}

static uint32_t fb_now(void *u)
{
    (void)u;
    return FB.now;
}

static void fb_sleep(void *u, uint32_t ms)
{
    (void)u;
    FB.now += ms;
}

static void fb_will_answer(uint32_t id, const uint8_t *d, size_t n)
{
    TEST_ASSERT_TRUE(FB.n_ans < 3u);
    FB.ans_id = id;
    memcpy(FB.ans[FB.n_ans], d, n);
    FB.ans_len[FB.n_ans++] = n;
}

static obda_vread_t RD;
static obda_vs_reader_t RP;

static void reader_setup(obda_can_rate_t *shared)
{
    memset(&FB, 0, sizeof FB);
    FB.now = 5000u;
    obda_can_bus_t bus = {NULL, fb_begin, fb_end, fb_send, fb_recv, fb_now, fb_sleep};
    obda_vread_config_t cfg;
    obda_vread_config_default(&cfg);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vread_init(&RD, &bus, &cfg, shared, rd_mono, NULL));
    obda_vread_port(&RD, &RP);
}

static const obda_profile_ecu_t k_engine = {"engine", 0x7E0u, 0x7E8u, false, true};

static void test_vread_request_and_answer(void)
{
    reader_setup(NULL);
    uint8_t resp[64];
    size_t n = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, RP.read(RP.user, &k_engine, k_req_speed, 2u, resp, sizeof resp, &n));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, RP.begin(RP.user));

    /* another id and another service are skipped; the positive answer is returned */
    const uint8_t other[] = {0x62u, 0x11u, 0x22u, 0x00u};
    const uint8_t ok[] = {0x41u, 0x0Du, 0x00u};
    fb_will_answer(0x7E9u, other, sizeof other);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_NOT_FOUND, RP.read(RP.user, &k_engine, k_req_speed, 2u, resp, sizeof resp, &n));
    TEST_ASSERT_EQUAL_UINT(0u, n); /* timed out: only the 0x7E9 frame came */
    fb_will_answer(0x7E8u, other, sizeof other);
    fb_will_answer(0x7E8u, ok, sizeof ok);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, RP.read(RP.user, &k_engine, k_req_speed, 2u, resp, sizeof resp, &n));
    TEST_ASSERT_EQUAL_UINT(3u, n);
    TEST_ASSERT_EQUAL_MEMORY(ok, resp, 3u);
    /* the request went to the ECU's own tx id, padded single frame */
    obda_can_frame_t *f = &FB.sent[FB.n_sent - 1u];
    TEST_ASSERT_EQUAL_UINT32(0x7E0u, f->id);
    TEST_ASSERT_EQUAL_UINT8(8u, f->dlc);
    TEST_ASSERT_EQUAL_UINT8(0x02u, f->data[0]);
    TEST_ASSERT_EQUAL_UINT8(0x01u, f->data[1]);
    TEST_ASSERT_EQUAL_UINT8(0x0Du, f->data[2]);
    RP.end(RP.user);
    TEST_ASSERT_EQUAL_UINT(1u, FB.ends);
}

static void test_vread_pending_negative_and_multiframe(void)
{
    reader_setup(NULL);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, RP.begin(RP.user));
    uint8_t resp[64];
    size_t n = 0u;
    const uint8_t pending[] = {0x7Fu, 0x22u, 0x78u};
    const uint8_t ok[] = {0x62u, 0xF0u, 0x10u, 0x01u};
    fb_will_answer(0x7E8u, pending, sizeof pending);
    fb_will_answer(0x7E8u, ok, sizeof ok);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, RP.read(RP.user, &k_engine, k_req_gear, 3u, resp, sizeof resp, &n));
    TEST_ASSERT_EQUAL_UINT(4u, n);

    /* too many "response pending": no answer */
    fb_will_answer(0x7E8u, pending, sizeof pending);
    fb_will_answer(0x7E8u, pending, sizeof pending);
    fb_will_answer(0x7E8u, pending, sizeof pending);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_NOT_FOUND, RP.read(RP.user, &k_engine, k_req_gear, 3u, resp, sizeof resp, &n));

    /* another negative answer is returned as is */
    const uint8_t nrc[] = {0x7Fu, 0x22u, 0x31u};
    fb_will_answer(0x7E8u, nrc, sizeof nrc);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, RP.read(RP.user, &k_engine, k_req_gear, 3u, resp, sizeof resp, &n));
    TEST_ASSERT_EQUAL_UINT8(0x7Fu, resp[0]);

    /* a 20-byte VIN answer (multi-frame, with our flow control) */
    uint8_t vin[24];
    size_t vlen = vin_resp(vin, "TSTAB12C3D4567890", 0u, 0u);
    const uint8_t req_vin[] = {0x09u, 0x02u};
    fb_will_answer(0x7E8u, vin, vlen);
    size_t sent_before = FB.n_sent;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, RP.read(RP.user, &k_engine, req_vin, 2u, resp, sizeof resp, &n));
    TEST_ASSERT_EQUAL_UINT(vlen, n);
    TEST_ASSERT_EQUAL_MEMORY(vin, resp, vlen);
    TEST_ASSERT_EQUAL_UINT(sent_before + 2u, FB.n_sent); /* request + flow control */
    TEST_ASSERT_EQUAL_UINT8(0x30u, FB.sent[FB.n_sent - 1u].data[0]);
    RP.end(RP.user);
}

static void test_vread_refuses_writes_and_unverified_ecus(void)
{
    reader_setup(NULL);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, RP.begin(RP.user));
    uint8_t resp[64];
    size_t n = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG,
                          RP.read(RP.user, &k_engine, k_req_write, sizeof k_req_write, resp, sizeof resp, &n));
    const uint8_t clear_dtc[] = {0x14u, 0xFFu, 0xFFu, 0xFFu};
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG,
                          RP.read(RP.user, &k_engine, clear_dtc, sizeof clear_dtc, resp, sizeof resp, &n));
    const obda_profile_ecu_t guess = {"guess", 0x7E3u, 0x7EBu, false, false};
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, RP.read(RP.user, &guess, k_req_speed, 2u, resp, sizeof resp, &n));
    const obda_profile_ecu_t wide = {"wide", 0x800u, 0x7E8u, false, true};
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, RP.read(RP.user, &wide, k_req_speed, 2u, resp, sizeof resp, &n));
    TEST_ASSERT_EQUAL_UINT(0u, FB.n_sent);
    RP.end(RP.user);
}

static void test_vread_rate_is_shared(void)
{
    obda_can_rate_t shared;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_can_rate_init(&shared, 10u));
    reader_setup(&shared);
    /* the executor sent a request just now */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_can_rate_try(&shared, FB.now));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, RP.begin(RP.user));
    uint8_t resp[64];
    size_t n = 0u;
    uint32_t t0 = FB.now;
    (void)RP.read(RP.user, &k_engine, k_req_speed, 2u, resp, sizeof resp, &n);
    (void)RP.read(RP.user, &k_engine, k_req_speed, 2u, resp, sizeof resp, &n);
    TEST_ASSERT_TRUE(FB.sent_t[0] - t0 >= 100u);
    TEST_ASSERT_TRUE(FB.sent_t[1] - FB.sent_t[0] >= 100u);
    RP.end(RP.user);

    /* a shared rate looser than 10/s, or uninitialised, is refused */
    obda_can_rate_t loose = {50u, 0u, false};
    obda_can_bus_t bus = {NULL, fb_begin, fb_end, fb_send, fb_recv, fb_now, fb_sleep};
    obda_vread_config_t cfg;
    obda_vread_config_default(&cfg);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_vread_init(&RD, &bus, &cfg, &loose, rd_mono, NULL));
    cfg.max_per_sec = 11u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_vread_init(&RD, &bus, &cfg, NULL, rd_mono, NULL));
}

/* ---- pipeline end to end ---------------------------------------------------------------------- */

/* The readings taken inside the vehicle port are judged after it returns (not "from the future"). */
static void test_pipeline_lock_with_readings_from_the_port(void)
{
    pipe_start();
    obda_pipe_set_profile(&g_pipe, &obda_fixture_profile);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_set_profile(&V, &k_entry));
    car_answers(0u, true, true, true, true, true);
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    R.begin_ms = 5u; /* the bus start takes time: every reading is newer than the message */
    R.read_ms = 30u;
    g_wall = 1727600000u;
    g_wall_trusted = true;
    obda_pipe_outcome_t out;
    /* mqtt-v1.json vector 0 is LOCK, ctr 1024 */
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, mqtt_in(mqtt_vector(0u), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_IL_ALLOW, out.il_reason);
    TEST_ASSERT_EQUAL_INT(OBDA_CMD_LOCK, g_exec_last);
    TEST_ASSERT_TRUE(R.reads >= 1u);

    /* no profile in the pipeline: UNSUPPORTED, nothing runs */
    obda_pipe_set_profile(&g_pipe, NULL);
    g_now += 3000u;
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    g_exec_last = OBDA_CMD_COUNT;
    obda_pipe_outcome_t out2;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_REJECTED, mqtt_in(mqtt_vector(1u), &out2)); /* ENGINE_START */
    TEST_ASSERT_EQUAL_INT(OBDA_IL_UNSUPPORTED_PROFILE, out2.il_reason);
    TEST_ASSERT_EQUAL_INT(OBDA_CMD_COUNT, g_exec_last);
    pipe_stop();
}

static void test_pipeline_status_and_locate_bytes(void)
{
    pipe_start();
    char json[OBDA_PIPE_JSON_MAX];
    char expect[OBDA_PIPE_JSON_MAX];
    obda_pipe_outcome_t out;

    /* LOCATE, ctr 1001: exactly the golden bytes */
    obda_gnss_fix_t fix = {true, 479184000, -1069177000, true, 0u};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_on_gnss(&V, &fix, g_now));
    g_mem.durable.mqtt_last_ctr = 1000u;
    obda_pipe_deinit(&g_pipe);
    {
        obda_pipe_config_t pc;
        memset(&pc, 0, sizeof pc);
        obda_store_mem_port(&g_mem, &pc.store);
        pc.platform = (obda_pipe_platform_t){NULL, p_mono, p_wall, p_vehicle};
        pc.executor = (obda_pipe_executor_t){NULL, p_execute};
        pc.reply = (obda_pipe_reply_t){NULL, p_sms, p_publish};
        pc.config = &g_cfg;
        TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_pipe_init(&g_pipe, &pc));
    }
    /* the LOCATE of the reply vectors is signed by the test with ctr 1001 (test_cmd_pipeline) */
    uint32_t list = vec_get(&g_mqtt, 0u, "vectors");
    (void)list;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, mqtt_in(mqtt_vector(2u), &out)); /* STATUS, ctr 1026 */
    TEST_ASSERT_EQUAL_UINT(2u, g_pub_out);

    /* STATUS: no power sample yet -> UNSUPPORTED (no data source) */
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_UNSUPPORTED, out.status);
    pipe_stop();

    /* STATUS with battery, locked, engine and ignition: the golden bytes plus "ignition" */
    pipe_start();
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_vs_set_profile(&V, &k_entry));
    /* the ignition signal already reads off (switched off right after this read) */
    car_answers(0u, true, true, true, false, true);
    power(OBDA_POWER_DRIVING, 12400u, OBDA_YES);
    (void)obda_vs_refresh(&V, &k_reader, g_now);
    g_now += 1000u;
    power(OBDA_POWER_STANDBY, 12600u, OBDA_NO);
    g_wall = 1727600100u; /* the STATUS vector's issued_at: the golden ts */
    g_wall_trusted = true;
    TEST_ASSERT_EQUAL_INT(OBDA_PIPE_EXECUTED, mqtt_in(mqtt_vector(2u), &out));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_OK, out.status);
    golden("status_result", json, sizeof json);
    const char *engine = "\"engine\":false,";
    char *at = strstr(json, engine);
    TEST_ASSERT_NOT_NULL(at);
    size_t head = (size_t)(at - json) + strlen(engine);
    snprintf(expect, sizeof expect, "%.*s\"ignition\":false,%s", (int)head, json, json + head);
    TEST_ASSERT_EQUAL_STRING(expect, g_pub_payload[1]);
    pipe_stop();
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_config_ranges);
    RUN_TEST(test_entry_checks);
    RUN_TEST(test_nothing_known_is_unknown);
    RUN_TEST(test_power_ignition_and_engine);
    RUN_TEST(test_staleness);
    RUN_TEST(test_engine_off_since_needs_continuous_evidence);
    RUN_TEST(test_gnss_speed_and_fix);
    RUN_TEST(test_no_reads_with_ignition_off_or_without_profile);
    RUN_TEST(test_reads_decode_and_stamp);
    RUN_TEST(test_failed_reads_are_unknown);
    RUN_TEST(test_only_standard_obd_while_engine_runs_or_moving);
    RUN_TEST(test_wired_brake_latch_module_status_and_sources);
    RUN_TEST(test_profile_change_clears_readings);
    RUN_TEST(test_wired_no_obd_engine_off_needs_ignition_wire_and_no_charge);
    RUN_TEST(test_wired_module_status_says_running_only);
    RUN_TEST(test_wired_doors_hood_open_wins_and_handbrake);
    RUN_TEST(test_status_data);
    RUN_TEST(test_status_conflicting_sources_fail_safe);
    RUN_TEST(test_locate_data);
    RUN_TEST(test_status_locate_keys_match_reply_vectors);
    RUN_TEST(test_vin_parse_keeps_only_the_wmi);
    RUN_TEST(test_calid_parse);
    RUN_TEST(test_vident_read);
    RUN_TEST(test_profile_selection);
    RUN_TEST(test_profile_selection_ties_and_bad_entries);
    RUN_TEST(test_selection_restore);
    RUN_TEST(test_reidentification_keeps_or_drops);
    RUN_TEST(test_vread_request_and_answer);
    RUN_TEST(test_vread_pending_negative_and_multiframe);
    RUN_TEST(test_vread_refuses_writes_and_unverified_ecus);
    RUN_TEST(test_vread_rate_is_shared);
    RUN_TEST(test_pipeline_lock_with_readings_from_the_port);
    RUN_TEST(test_pipeline_status_and_locate_bytes);
    return UNITY_END();
}
