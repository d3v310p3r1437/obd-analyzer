#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "obda_cmd.h"
#include "unity.h"

void setUp(void) {}
void tearDown(void) {}

#ifndef OBDA_TEST_VECTORS_DIR
#error "OBDA_TEST_VECTORS_DIR must point at docs/specs/test-vectors"
#endif

static const obda_cmd_def_t *sms(const char *code)
{
    return obda_cmd_by_sms_code(code, strlen(code));
}

static const obda_cmd_def_t *mqtt(const char *name)
{
    return obda_cmd_by_name(name, strlen(name));
}

/* Exactly the table in docs/specs/command-protocol.md section 1. */
static void test_whitelist_matches_spec(void)
{
    static const struct {
        const char *name;
        const char *sms;
        obda_cmd_risk_t risk;
    } spec[] = {
        {"STATUS", "STA", OBDA_CMD_RISK_LOW},
        {"LOCATE", "GPS", OBDA_CMD_RISK_LOW},
        {"LOCK", "LCK", OBDA_CMD_RISK_MEDIUM},
        {"UNLOCK", "UNL", OBDA_CMD_RISK_HIGH},
        {"MIRROR_FOLD", "MFD", OBDA_CMD_RISK_LOW},
        {"MIRROR_UNFOLD", "MUF", OBDA_CMD_RISK_LOW},
        {"ENGINE_START", "EST", OBDA_CMD_RISK_HIGH},
        {"ENGINE_STOP", "ESP", OBDA_CMD_RISK_MEDIUM},
    };
    TEST_ASSERT_EQUAL_UINT(sizeof spec / sizeof spec[0], (unsigned)OBDA_CMD_COUNT);
    for (size_t i = 0; i < sizeof spec / sizeof spec[0]; i++) {
        const obda_cmd_def_t *by_sms = sms(spec[i].sms);
        const obda_cmd_def_t *by_name = mqtt(spec[i].name);
        TEST_ASSERT_NOT_NULL(by_sms);
        TEST_ASSERT_EQUAL_PTR(by_sms, by_name);
        TEST_ASSERT_EQUAL_PTR(by_sms, obda_cmd_get(by_sms->id));
        TEST_ASSERT_EQUAL_STRING(spec[i].name, by_sms->name);
        TEST_ASSERT_EQUAL_INT(spec[i].risk, by_sms->risk);
    }
}

/* SECURITY.md section 2: every command that acts on the car needs a confirmed standstill. */
static void test_every_actuating_command_requires_standstill(void)
{
    for (unsigned i = 0; i < (unsigned)OBDA_CMD_COUNT; i++) {
        const obda_cmd_def_t *def = obda_cmd_get((obda_cmd_id_t)i);
        TEST_ASSERT_NOT_NULL(def);
        TEST_ASSERT_EQUAL_UINT(i, (unsigned)def->id);
        if (def->actuates) {
            TEST_ASSERT_TRUE(def->requires_standstill);
        }
    }
    TEST_ASSERT_FALSE(sms("STA")->actuates);
    TEST_ASSERT_FALSE(sms("GPS")->actuates);
    TEST_ASSERT_TRUE(sms("EST")->actuates);
    TEST_ASSERT_TRUE(sms("ESP")->actuates);
}

static void test_unknown_and_near_miss_codes_are_rejected(void)
{
    TEST_ASSERT_NULL(sms("RAW"));
    TEST_ASSERT_NULL(mqtt("RAW_CAN"));
    TEST_ASSERT_NULL(mqtt("UDS"));
    TEST_ASSERT_NULL(sms("lck"));
    TEST_ASSERT_NULL(mqtt("lock"));
    TEST_ASSERT_NULL(sms("LC"));
    TEST_ASSERT_NULL(sms("LCKX"));
    TEST_ASSERT_NULL(mqtt("LOCKED"));
    TEST_ASSERT_NULL(mqtt("ENGINE"));
    TEST_ASSERT_NULL(sms(""));
    TEST_ASSERT_NULL(obda_cmd_by_sms_code("LCK", 2u));
    TEST_ASSERT_NULL(obda_cmd_by_sms_code("LC\0", 3u));
    TEST_ASSERT_NULL(obda_cmd_by_sms_code(NULL, 3u));
    TEST_ASSERT_NULL(obda_cmd_by_name(NULL, 4u));
    /* SMS codes are not MQTT names and the other way round. */
    TEST_ASSERT_NULL(mqtt("LCK"));
    TEST_ASSERT_NULL(sms("LOCK"));
}

static void test_get_rejects_out_of_range_ids(void)
{
    TEST_ASSERT_NULL(obda_cmd_get(OBDA_CMD_COUNT));
    TEST_ASSERT_NULL(obda_cmd_get((obda_cmd_id_t)-1));
}

static char *read_file(const char *path)
{
    FILE *f = fopen(path, "rb");
    TEST_ASSERT_NOT_NULL_MESSAGE(f, path);
    TEST_ASSERT_EQUAL_INT(0, fseek(f, 0, SEEK_END));
    long size = ftell(f);
    TEST_ASSERT_TRUE(size > 0);
    TEST_ASSERT_EQUAL_INT(0, fseek(f, 0, SEEK_SET));
    char *buf = malloc((size_t)size + 1u);
    TEST_ASSERT_NOT_NULL(buf);
    TEST_ASSERT_EQUAL_UINT((size_t)size, fread(buf, 1u, (size_t)size, f));
    buf[size] = '\0';
    fclose(f);
    return buf;
}

/* Every SMS command in the shared golden vectors is whitelisted, and every entry is covered. */
static void test_sms_vectors_use_only_whitelisted_codes(void)
{
    char *json = read_file(OBDA_TEST_VECTORS_DIR "/sms-v1.json");
    unsigned seen[OBDA_CMD_COUNT] = {0};
    unsigned total = 0u;
    for (const char *p = strstr(json, "\"cmd\""); p != NULL; p = strstr(p + 1, "\"cmd\"")) {
        const char *q = p + 5;
        while (*q == ' ' || *q == ':') {
            q++;
        }
        TEST_ASSERT_EQUAL_CHAR('"', *q);
        q++;
        const char *end = strchr(q, '"');
        TEST_ASSERT_NOT_NULL(end);
        const obda_cmd_def_t *def = obda_cmd_by_sms_code(q, (size_t)(end - q));
        TEST_ASSERT_NOT_NULL_MESSAGE(def, "sms-v1.json uses a command that is not whitelisted");
        seen[def->id]++;
        total++;
    }
    TEST_ASSERT_TRUE(total > 0u);
    for (unsigned i = 0; i < (unsigned)OBDA_CMD_COUNT; i++) {
        TEST_ASSERT_TRUE_MESSAGE(seen[i] > 0u, obda_cmd_get((obda_cmd_id_t)i)->sms_code);
    }
    free(json);
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_whitelist_matches_spec);
    RUN_TEST(test_every_actuating_command_requires_standstill);
    RUN_TEST(test_unknown_and_near_miss_codes_are_rejected);
    RUN_TEST(test_get_rejects_out_of_range_ids);
    RUN_TEST(test_sms_vectors_use_only_whitelisted_codes);
    return UNITY_END();
}
