#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "obda_modem.h"
#include "obda_modem_at.h"
#include "obda_modem_cmds.h"
#include "obda_modem_link.h"
#include "unity.h"

void setUp(void) {}
void tearDown(void) {}

static void expect_dbm(const char *line, int expected)
{
    int16_t dbm = 1;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_csq(line, &dbm));
    TEST_ASSERT_EQUAL_INT(expected, dbm);
}

static void expect_err(const char *line, obda_err_t expected)
{
    int16_t dbm = 7;
    TEST_ASSERT_EQUAL_INT(expected, obda_modem_parse_csq(line, &dbm));
    TEST_ASSERT_EQUAL_INT(7, dbm); /* untouched on error */
}

static void test_csq_maps_to_dbm(void)
{
    expect_dbm("+CSQ: 0,99", -113);
    expect_dbm("+CSQ: 1,0", -111);
    expect_dbm("+CSQ: 23,99", -67);
    expect_dbm("+CSQ: 31,7", -51);
    expect_dbm("+CSQ:15,99", -83);
    expect_dbm("+CSQ: 20,99\r\n", -73);
}

static void test_csq_unknown_signal(void)
{
    expect_err("+CSQ: 99,99", OBDA_ERR_NOT_FOUND);
}

static void test_csq_rejects_malformed_lines(void)
{
    expect_err("", OBDA_ERR_PARSE);
    expect_err("OK", OBDA_ERR_PARSE);
    expect_err("+CSQ: ", OBDA_ERR_PARSE);
    expect_err("+CSQ: 32,99", OBDA_ERR_PARSE);
    expect_err("+CSQ: 23", OBDA_ERR_PARSE);
    expect_err("+CSQ: 23,8", OBDA_ERR_PARSE);
    expect_err("+CSQ: -1,99", OBDA_ERR_PARSE);
    expect_err("+CSQ: 23,99 junk", OBDA_ERR_PARSE);
    expect_err("+CSQ: 0023,99", OBDA_ERR_PARSE);
    expect_err("+csq: 23,99", OBDA_ERR_PARSE);
}

static void test_csq_null_arguments(void)
{
    int16_t dbm;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_parse_csq(NULL, &dbm));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_parse_csq("+CSQ: 1,0", NULL));
}

/* ---- Registration ----------------------------------------------------------------------- */

static void test_reg_solicited_and_unsolicited(void)
{
    obda_modem_reg_t r;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_reg("+CEREG: 2,1,\"1A2B\",\"01A2B3C4\",7", true, &r));
    TEST_ASSERT_EQUAL_INT(OBDA_REG_DOMAIN_EPS, r.domain);
    TEST_ASSERT_EQUAL_INT(1, r.stat);
    TEST_ASSERT_EQUAL_INT(OBDA_RAT_LTE, r.rat);

    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_reg("+CEREG: 5,\"1A2B\",\"01A2B3C4\",7", false, &r));
    TEST_ASSERT_EQUAL_INT(5, r.stat);
    TEST_ASSERT_EQUAL_INT(OBDA_RAT_LTE, r.rat);

    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_reg("+CEREG: 0", false, &r));
    TEST_ASSERT_EQUAL_INT(0, r.stat);
    TEST_ASSERT_EQUAL_INT(OBDA_RAT_NONE, r.rat);

    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_reg("+CREG: 0,5", true, &r));
    TEST_ASSERT_EQUAL_INT(OBDA_REG_DOMAIN_CS, r.domain);
    TEST_ASSERT_EQUAL_INT(5, r.stat);

    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_reg("+CGREG: 2,1,\"00A1\",\"1234\",0,\"01\"", true, &r));
    TEST_ASSERT_EQUAL_INT(OBDA_REG_DOMAIN_GPRS, r.domain);
    TEST_ASSERT_EQUAL_INT(OBDA_RAT_GSM, r.rat);

    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_reg("+CGREG: 2,1,\"00A1\",\"1234\",2", true, &r));
    TEST_ASSERT_EQUAL_INT(OBDA_RAT_OTHER, r.rat);

    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_reg("+CEREG: 2,3,,,7\r\n", true, &r));
    TEST_ASSERT_EQUAL_INT(OBDA_REG_DENIED, r.stat);
    TEST_ASSERT_EQUAL_INT(OBDA_RAT_LTE, r.rat);
}

static void test_reg_rejects_malformed(void)
{
    static const char *const bad[] = {
        "+CEREG: 2",                         /* solicited needs <n>,<stat> */
        "+CEREG: 9,1",                       /* <n> out of range */
        "+CEREG: 2,11",                      /* <stat> out of range */
        "+CEREG: 2,1,\"XYZ\",\"01\",7",      /* not hex */
        "+CEREG: 2,1,\"1A2B\"",              /* area without cell */
        "+CEREG: 2,1,\"1A2B\",\"01\",x",     /* bad AcT */
        "+CEREG: 2,1,\"1A2B\",\"0123456789\",7", /* cell ID too long */
        "+CEREG: 2,\"1\"",                   /* quoted stat */
        "+CEREG: 2,1,\"1A2B",                /* unclosed quote */
        "+COPS: 0",                          /* other command */
        "",
    };
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        obda_modem_reg_t r = {OBDA_REG_DOMAIN_CS, 42u, OBDA_RAT_NONE};
        TEST_ASSERT_EQUAL_INT_MESSAGE(OBDA_ERR_PARSE, obda_modem_parse_reg(bad[i], true, &r), bad[i]);
        TEST_ASSERT_EQUAL_INT(42, r.stat);
    }
    obda_modem_reg_t r;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_parse_reg(NULL, true, &r));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_parse_reg("+CREG: 1", false, NULL));
}

static void test_reg_is_registered(void)
{
    TEST_ASSERT_TRUE(obda_modem_reg_is_registered(1u, false));
    TEST_ASSERT_TRUE(obda_modem_reg_is_registered(5u, true));
    TEST_ASSERT_FALSE(obda_modem_reg_is_registered(5u, false));
    TEST_ASSERT_FALSE(obda_modem_reg_is_registered(2u, true));
    TEST_ASSERT_FALSE(obda_modem_reg_is_registered(3u, true));
}

/* ---- SIM, operator ---------------------------------------------------------------------- */

static void test_cpin(void)
{
    obda_modem_sim_t s;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_cpin("+CPIN: READY", &s));
    TEST_ASSERT_EQUAL_INT(OBDA_SIM_READY, s);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_cpin("+CPIN: SIM PIN\r\n", &s));
    TEST_ASSERT_EQUAL_INT(OBDA_SIM_PIN_REQUIRED, s);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_cpin("+CPIN: SIM PUK2", &s));
    TEST_ASSERT_EQUAL_INT(OBDA_SIM_PUK_REQUIRED, s);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_cpin("+CPIN: NOT READY", &s));
    TEST_ASSERT_EQUAL_INT(OBDA_SIM_OTHER, s);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_modem_parse_cpin("+CPIN: ", &s));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_modem_parse_cpin("+CPIN READY", &s));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_parse_cpin(NULL, &s));
}

static void test_cops(void)
{
    obda_modem_cops_t c;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_cops("+COPS: 0,0,\"Unitel\",7", &c));
    TEST_ASSERT_EQUAL_INT(0, c.mode);
    TEST_ASSERT_TRUE(c.has_oper);
    TEST_ASSERT_EQUAL_STRING("Unitel", c.oper);
    TEST_ASSERT_EQUAL_INT(OBDA_RAT_LTE, c.rat);

    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_cops("+COPS: 0,2,\"42888\",0", &c));
    TEST_ASSERT_EQUAL_STRING("42888", c.oper);
    TEST_ASSERT_EQUAL_INT(OBDA_RAT_GSM, c.rat);

    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_cops("+COPS: 2", &c));
    TEST_ASSERT_FALSE(c.has_oper);

    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_modem_parse_cops("+COPS: 0,0", &c));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_modem_parse_cops("+COPS: 0,0,Unitel,7", &c));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_modem_parse_cops("+COPS: 0,0,\"An operator name too long\",7", &c));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_modem_parse_cops("+COPS: 5", &c));
}

/* ---- SMS headers ------------------------------------------------------------------------ */

static void test_cmgr_header(void)
{
    obda_modem_sms_header_t h;
    TEST_ASSERT_EQUAL_INT(OBDA_OK,
                          obda_modem_parse_cmgr("+CMGR: \"REC UNREAD\",\"+97699112233\",,\"24/12/17,10:00:00+32\","
                                                "145,4,0,0,\"+97695000000\",145,41",
                                                &h));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STAT_REC_UNREAD, h.stat);
    TEST_ASSERT_EQUAL_STRING("+97699112233", h.sender);
    TEST_ASSERT_EQUAL_INT(0, h.dcs);
    TEST_ASSERT_EQUAL_INT(41, h.length);

    /* AT+CSDH=0 form; an alphanumeric sender may contain a comma inside its quotes */
    TEST_ASSERT_EQUAL_INT(OBDA_OK,
                          obda_modem_parse_cmgr("+CMGR: \"REC READ\",\"Bank,Inc\",\"\",\"24/12/17,10:00:00+32\"", &h));
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STAT_REC_READ, h.stat);
    TEST_ASSERT_EQUAL_STRING("Bank,Inc", h.sender);
    TEST_ASSERT_EQUAL_INT(-1, h.dcs);
    TEST_ASSERT_EQUAL_INT(-1, h.length);

    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_modem_parse_cmgr("+CMGR: REC UNREAD,\"+976\",,\"t\"", &h));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE,
                          obda_modem_parse_cmgr("+CMGR: \"REC UNREAD\",\"+976991122334455667788990011223344\",,\"t\"", &h));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_modem_parse_cmgr("+CMGR: \"REC UNREAD\",\"+976\"", &h));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_modem_parse_cmgl("+CMGR: \"REC UNREAD\",\"+976\",,\"t\"", &h));
}

static void test_cmgl_header(void)
{
    obda_modem_sms_header_t h;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_cmgl("+CMGL: 3,\"REC UNREAD\",\"+97699112233\",,"
                                                         "\"24/12/17,10:00:00+32\",145,22",
                                                         &h));
    TEST_ASSERT_EQUAL_INT(3, h.index);
    TEST_ASSERT_EQUAL_INT(22, h.length);
    TEST_ASSERT_EQUAL_STRING("+97699112233", h.sender);

    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_cmgl("+CMGL: 12,\"STO SENT\",\"+976\",,", &h));
    TEST_ASSERT_EQUAL_INT(12, h.index);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STAT_STO_SENT, h.stat);

    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_modem_parse_cmgl("+CMGL: 1000,\"REC READ\",\"+976\",,", &h));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_modem_parse_cmgl("+CMGL: x,\"REC READ\",\"+976\",,", &h));
}

static void test_cmti(void)
{
    uint16_t i = 0;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_cmti("+CMTI: \"SM\",4", &i));
    TEST_ASSERT_EQUAL_INT(4, i);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_parse_cmti("+CMTI: \"ME\",999\r\n", &i));
    TEST_ASSERT_EQUAL_INT(999, i);
    i = 7;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_modem_parse_cmti("+CMTI: \"SM\",1000", &i));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_modem_parse_cmti("+CMTI: SM,4", &i));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_modem_parse_cmti("+CMTI: \"SM\"", &i));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_modem_parse_cmti("+CMTI: \"SM\",4,5", &i));
    TEST_ASSERT_EQUAL_INT(7, i);
}

/* ---- Redaction (CLAUDE.md rule 6) ------------------------------------------------------- */

static void expect_redact(const char *in, const char *expected)
{
    char out[128];
    obda_modem_redact(in, out, sizeof out);
    TEST_ASSERT_EQUAL_STRING(expected, out);
}

static void test_redact_hides_identifiers(void)
{
    expect_redact("+CCID: 8997601234567890123F", "+CCID: ********************");      /* ICCID */
    expect_redact("+CIMI: 428991234567890", "+CIMI: ***************");                  /* IMSI */
    expect_redact("+CMTI: \"SM\",4", "+CMTI: \"SM\",4");
    expect_redact("+CMGR: \"REC UNREAD\",\"+97699112233\",,\"24/12/17,10:00:00+32\"",
                  "+CMGR: \"REC UNREAD\",\"+***********\",,\"24/12/17,10:00:00+32\"");
    expect_redact("+CEREG: 2,1,\"1A2B\",\"01A2B3C4\",7", "+CEREG: 2,1,\"1A2B\",\"********\",7"); /* cell ID */
    expect_redact("+CSQ: 23,99", "+CSQ: 23,99");
    expect_redact("AT+CMQTTCONNECT=0,\"tcp://mqtt.example.test:8883\",60,1",
                  "AT+CMQTTCONNECT=0,\"tcp://mqtt.example.test:8883\",60,1");
    expect_redact("key 00112233445566778899aabbccddeeff", "key ********************************");
    expect_redact("FACADE", "FACADE"); /* hex letters without a digit stay */
    expect_redact("a\tb\x01", "a.b.");
}

static void test_redact_bounds(void)
{
    char out[8];
    memset(out, 'X', sizeof out);
    obda_modem_redact("123456789012", out, sizeof out);
    TEST_ASSERT_EQUAL_STRING("*******", out);
    obda_modem_redact("abc", out, 1u);
    TEST_ASSERT_EQUAL_STRING("", out);
    out[0] = 'Z';
    obda_modem_redact("abc", out, 0u); /* nothing written */
    TEST_ASSERT_EQUAL_CHAR('Z', out[0]);
    obda_modem_redact(NULL, out, sizeof out);
    TEST_ASSERT_EQUAL_CHAR('Z', out[0]);
}

/* ---- RI wake, backoff ------------------------------------------------------------------- */

static void test_ri_decide(void)
{
    obda_modem_ri_timing_t t;
    obda_modem_ri_timing_defaults(&t);
    obda_modem_ri_event_t e = {0u, false, false, false};

    e.cmti_seen = true;
    e.data_urc_seen = true;
    e.ring_seen = true;
    TEST_ASSERT_EQUAL_INT(OBDA_RI_WAKE_SMS, obda_modem_ri_decide(&e, &t));
    e.cmti_seen = false;
    TEST_ASSERT_EQUAL_INT(OBDA_RI_WAKE_DATA, obda_modem_ri_decide(&e, &t));
    e.data_urc_seen = false;
    TEST_ASSERT_EQUAL_INT(OBDA_RI_WAKE_CALL, obda_modem_ri_decide(&e, &t));
    e.ring_seen = false;

    e.pulse_ms = 120u;
    TEST_ASSERT_EQUAL_INT(OBDA_RI_WAKE_SMS, obda_modem_ri_decide(&e, &t));
    e.pulse_ms = 60u; /* data pulse but no URC arrived: resync */
    TEST_ASSERT_EQUAL_INT(OBDA_RI_WAKE_UNKNOWN, obda_modem_ri_decide(&e, &t));
    e.pulse_ms = 2500u;
    TEST_ASSERT_EQUAL_INT(OBDA_RI_WAKE_CALL, obda_modem_ri_decide(&e, &t));
    e.pulse_ms = 500u;
    TEST_ASSERT_EQUAL_INT(OBDA_RI_WAKE_UNKNOWN, obda_modem_ri_decide(&e, &t));
    e.pulse_ms = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_RI_WAKE_UNKNOWN, obda_modem_ri_decide(&e, &t));
    TEST_ASSERT_EQUAL_INT(OBDA_RI_WAKE_UNKNOWN, obda_modem_ri_decide(NULL, &t));
    TEST_ASSERT_EQUAL_INT(OBDA_RI_WAKE_UNKNOWN, obda_modem_ri_decide(&e, NULL));
}

static void test_backoff(void)
{
    TEST_ASSERT_EQUAL_UINT32(2500u, obda_modem_backoff_ms(0u, 5000u, 300000u, 0u));
    TEST_ASSERT_EQUAL_UINT32(5000u, obda_modem_backoff_ms(0u, 5000u, 300000u, 2500u));
    TEST_ASSERT_EQUAL_UINT32(5000u, obda_modem_backoff_ms(1u, 5000u, 300000u, 0u));
    TEST_ASSERT_EQUAL_UINT32(20000u, obda_modem_backoff_ms(3u, 5000u, 300000u, 0u));
    TEST_ASSERT_EQUAL_UINT32(150000u, obda_modem_backoff_ms(10u, 5000u, 300000u, 0u)); /* capped */
    TEST_ASSERT_EQUAL_UINT32(150000u, obda_modem_backoff_ms(4000000000u, 5000u, 300000u, 0u));
    for (uint32_t r = 0u; r < 50000u; r += 777u) {
        uint32_t d = obda_modem_backoff_ms(2u, 5000u, 300000u, r * 2654435761u);
        TEST_ASSERT_TRUE(d >= 10000u && d <= 20000u);
    }
    uint32_t big = obda_modem_backoff_ms(40u, 0x80000000u, UINT32_MAX, UINT32_MAX);
    TEST_ASSERT_TRUE(big >= 0x7FFFFFFFu);
}

/* ---- Command templates ------------------------------------------------------------------ */

static void test_fmt(void)
{
    char out[64];
    obda_modem_vars_t v;
    memset(&v, 0, sizeof v);
    v.apn = "internet.example";
    v.len = "13";
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_fmt(out, sizeof out, "AT+CGDCONT=1,\"IP\",\"{apn}\"", &v));
    TEST_ASSERT_EQUAL_STRING("AT+CGDCONT=1,\"IP\",\"internet.example\"", out);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_fmt(out, sizeof out, "A{len}B{len}", &v));
    TEST_ASSERT_EQUAL_STRING("A13B13", out);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_fmt(out, sizeof out, "AT{nope}", &v));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_fmt(out, sizeof out, "AT{host}", &v)); /* unset */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_fmt(out, sizeof out, "AT{apn", &v));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_fmt(out, 10u, "AT+{apn}", &v));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_fmt(out, 4u, "ATAT", &v));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_fmt(out, 5u, "ATAT", &v));

    char n[11];
    TEST_ASSERT_EQUAL_STRING("0", obda_modem_u32_str(0u, n));
    TEST_ASSERT_EQUAL_STRING("4294967295", obda_modem_u32_str(UINT32_MAX, n));
}

static void test_a7670_table_is_mutual_tls(void)
{
    const obda_modem_cmdset_t *c = &obda_modem_cmdset_a7670;
    bool authmode2 = false;
    for (size_t i = 0; c->tls_setup[i] != NULL; i++) {
        if (strcmp(c->tls_setup[i], "AT+CSSLCFG=\"authmode\",0,2") == 0) {
            authmode2 = true;
        }
        TEST_ASSERT_NULL(strstr(c->tls_setup[i], "\"authmode\",0,0"));
        TEST_ASSERT_NULL(strstr(c->tls_setup[i], "ignorelocaltime"));
    }
    TEST_ASSERT_TRUE(authmode2);
    TEST_ASSERT_NOT_NULL(strstr(c->mqtt_acquire, "\",1")); /* server type 1 = SSL/TLS */
    TEST_ASSERT_TRUE(c->async_ok("+CMQTTCONNECT: 0,0"));
    TEST_ASSERT_TRUE(c->async_ok("+CMQTTSTART: 0"));
    TEST_ASSERT_FALSE(c->async_ok("+CMQTTCONNECT: 0,5"));
    TEST_ASSERT_FALSE(c->async_ok("+CMQTTSTART: 23"));
    TEST_ASSERT_FALSE(c->async_ok("+CMQTTSUB: 0,10"));
    TEST_ASSERT_FALSE(c->async_ok("garbage"));
}

/* ---- AT engine -------------------------------------------------------------------------- */

typedef struct {
    char lines[16][OBDA_AT_LINE_MAX];
    bool data[16];
    size_t n_lines;
    char urcs[16][OBDA_AT_LINE_MAX];
    size_t n_urcs;
    size_t raw_request;
    uint8_t raw[OBDA_AT_RAW_MAX];
    size_t raw_len;
    bool raw_truncated;
    size_t n_raw;
    char trace[4096];
} at_rec_t;

static at_rec_t AR;
static obda_at_t AT;

static void rec_line(void *ctx, const char *line, bool data)
{
    (void)ctx;
    if (AR.n_lines < 16u) {
        snprintf(AR.lines[AR.n_lines], OBDA_AT_LINE_MAX, "%s", line);
        AR.data[AR.n_lines++] = data;
    }
}

static size_t rec_urc(void *ctx, const char *line)
{
    (void)ctx;
    if (AR.n_urcs < 16u) {
        snprintf(AR.urcs[AR.n_urcs++], OBDA_AT_LINE_MAX, "%s", line);
    }
    return strncmp(line, "+CMQTTRXPAYLOAD:", 16u) == 0 ? AR.raw_request : 0u;
}

static void rec_raw(void *ctx, const uint8_t *data, size_t len, bool truncated)
{
    (void)ctx;
    memcpy(AR.raw, data, len);
    AR.raw_len = len;
    AR.raw_truncated = truncated;
    AR.n_raw++;
}

static void rec_trace(void *ctx, bool tx, const char *redacted)
{
    (void)ctx;
    size_t n = strlen(AR.trace);
    snprintf(AR.trace + n, sizeof AR.trace - n, "%s%s\n", tx ? ">" : "<", redacted);
}

static void at_setup(void)
{
    memset(&AR, 0, sizeof AR);
    obda_at_callbacks_t cb = {rec_line, rec_urc, rec_raw, rec_trace, NULL};
    obda_at_init(&AT, &cb, obda_modem_cmdset_a7670.urcs);
}

static void feed_str(const char *s)
{
    obda_at_feed(&AT, (const uint8_t *)s, strlen(s), 0u);
}

static void begin_cmd(const char *cmd, const char *body_prefix)
{
    obda_at_request_t req = {cmd, 1000u, NULL, 0u, body_prefix};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_at_begin(&AT, &req, 0u));
    size_t len = 0;
    const uint8_t *tx = obda_at_tx(&AT, &len);
    TEST_ASSERT_NOT_NULL(tx);
    TEST_ASSERT_EQUAL_UINT(strlen(cmd) + 1u, len);
    TEST_ASSERT_EQUAL_MEMORY(cmd, tx, len - 1u);
    TEST_ASSERT_EQUAL_CHAR('\r', (char)tx[len - 1u]);
    TEST_ASSERT_NULL(obda_at_tx(&AT, &len)); /* handed out once */
}

static void test_at_simple_command(void)
{
    at_setup();
    begin_cmd("AT+CSQ", NULL);
    TEST_ASSERT_EQUAL_INT(OBDA_AT_BUSY, obda_at_poll(&AT, 10u, NULL));
    feed_str("\r\n+CSQ: 23,99\r\n\r\nOK\r\n");
    TEST_ASSERT_EQUAL_UINT(1u, AR.n_lines);
    TEST_ASSERT_EQUAL_STRING("+CSQ: 23,99", AR.lines[0]);
    TEST_ASSERT_FALSE(AR.data[0]);
    int32_t code = 5;
    TEST_ASSERT_EQUAL_INT(OBDA_AT_OK, obda_at_poll(&AT, 20u, &code));
    TEST_ASSERT_EQUAL_INT(-1, code);
    TEST_ASSERT_EQUAL_INT(OBDA_AT_IDLE, obda_at_poll(&AT, 30u, NULL));
}

static void test_at_error_codes(void)
{
    int32_t code;
    at_setup();
    begin_cmd("AT+CPIN?", NULL);
    feed_str("\r\n+CME ERROR: 10\r\n");
    TEST_ASSERT_EQUAL_INT(OBDA_AT_CME_ERROR, obda_at_poll(&AT, 1u, &code));
    TEST_ASSERT_EQUAL_INT(10, code);
    begin_cmd("AT+CMGR=9", "+CMGR:");
    feed_str("\r\n+CMS ERROR: 321\r\n");
    TEST_ASSERT_EQUAL_INT(OBDA_AT_CMS_ERROR, obda_at_poll(&AT, 1u, &code));
    TEST_ASSERT_EQUAL_INT(321, code);
    begin_cmd("AT+CPIN?", NULL);
    feed_str("\r\n+CME ERROR: SIM not inserted\r\n");
    TEST_ASSERT_EQUAL_INT(OBDA_AT_CME_ERROR, obda_at_poll(&AT, 1u, &code));
    TEST_ASSERT_EQUAL_INT(-1, code);
    begin_cmd("AT+CGACT=1,1", NULL);
    feed_str("\r\nERROR\r\n");
    TEST_ASSERT_EQUAL_INT(OBDA_AT_ERROR, obda_at_poll(&AT, 1u, &code));
}

static void test_at_rejects_bad_requests(void)
{
    at_setup();
    obda_at_request_t req = {"AT+CSQ\rATD123;", 1000u, NULL, 0u, NULL};
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_at_begin(&AT, &req, 0u));
    req.cmd = "XX";
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_at_begin(&AT, &req, 0u));
    req.cmd = "AT";
    req.timeout_ms = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_at_begin(&AT, &req, 0u));
    req.timeout_ms = 10u;
    req.payload_len = 3u; /* length without payload */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_at_begin(&AT, &req, 0u));
    char longcmd[OBDA_AT_CMD_MAX + 2u];
    memset(longcmd, 'A', sizeof longcmd);
    longcmd[1] = 'T';
    longcmd[sizeof longcmd - 1u] = '\0';
    req.cmd = longcmd;
    req.payload_len = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_at_begin(&AT, &req, 0u));
    req.cmd = "AT";
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_at_begin(&AT, &req, 0u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_RATE_LIMITED, obda_at_begin(&AT, &req, 0u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_at_begin(&AT, NULL, 0u));
}

static void test_at_timeout_with_wraparound(void)
{
    at_setup();
    obda_at_request_t req = {"AT", 1000u, NULL, 0u, NULL};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_at_begin(&AT, &req, 0xFFFFFF00u));
    TEST_ASSERT_EQUAL_INT(OBDA_AT_BUSY, obda_at_poll(&AT, 0x00000100u, NULL)); /* 512 ms later */
    TEST_ASSERT_EQUAL_INT(OBDA_AT_TIMEOUT, obda_at_poll(&AT, 0x00000300u, NULL));
    TEST_ASSERT_EQUAL_INT(OBDA_AT_IDLE, obda_at_poll(&AT, 0x00000400u, NULL));
    feed_str("\r\nOK\r\n"); /* late OK while idle: ignored */
    TEST_ASSERT_EQUAL_UINT(0u, AR.n_urcs);
    TEST_ASSERT_EQUAL_INT(OBDA_AT_IDLE, obda_at_poll(&AT, 0x00000500u, NULL));
}

static void test_at_urc_vs_solicited(void)
{
    at_setup();
    feed_str("\r\n+CMTI: \"SM\",3\r\n"); /* idle */
    TEST_ASSERT_EQUAL_UINT(1u, AR.n_urcs);
    begin_cmd("AT+CSQ", NULL);
    feed_str("\r\n+CEREG: 1,\"1A2B\",\"01A2B3C4\",7\r\n\r\n+CSQ: 9,99\r\n\r\nOK\r\n");
    TEST_ASSERT_EQUAL_UINT(2u, AR.n_urcs); /* URC in the middle of a command */
    TEST_ASSERT_EQUAL_STRING("+CEREG: 1,\"1A2B\",\"01A2B3C4\",7", AR.urcs[1]);
    TEST_ASSERT_EQUAL_UINT(1u, AR.n_lines);
    TEST_ASSERT_EQUAL_INT(OBDA_AT_OK, obda_at_poll(&AT, 1u, NULL));

    begin_cmd("AT+CEREG?", NULL);
    feed_str("\r\n+CEREG: 2,1,\"1A2B\",\"01A2B3C4\",7\r\n\r\nOK\r\n");
    TEST_ASSERT_EQUAL_UINT(2u, AR.n_urcs); /* the answer is not a URC */
    TEST_ASSERT_EQUAL_UINT(2u, AR.n_lines);
    TEST_ASSERT_EQUAL_STRING("+CEREG: 2,1,\"1A2B\",\"01A2B3C4\",7", AR.lines[1]);
    TEST_ASSERT_EQUAL_INT(OBDA_AT_OK, obda_at_poll(&AT, 1u, NULL));
}

static void test_at_drops_echo(void)
{
    at_setup();
    begin_cmd("AT", NULL);
    feed_str("AT\r\r\nOK\r\n");
    TEST_ASSERT_EQUAL_UINT(0u, AR.n_lines);
    TEST_ASSERT_EQUAL_INT(OBDA_AT_OK, obda_at_poll(&AT, 1u, NULL));
}

/* SECURITY-REVIEW: SMS text that imitates modem output must stay data. */
static void test_at_sms_text_cannot_fake_codes(void)
{
    static const char *const texts[] = {"OK", "ERROR", "RING", "+CMQTTCONNLOST: 0,1", "+CMTI: \"SM\",1", ""};
    for (size_t i = 0; i < sizeof texts / sizeof texts[0]; i++) {
        char buf[256];
        at_setup();
        begin_cmd("AT+CMGR=1", "+CMGR:");
        snprintf(buf, sizeof buf, "\r\n+CMGR: \"REC UNREAD\",\"+97699112233\",,\"24/12/17,10:00:00+32\"\r\n%s\r\n", texts[i]);
        feed_str(buf);
        TEST_ASSERT_EQUAL_INT(OBDA_AT_BUSY, obda_at_poll(&AT, 1u, NULL));
        TEST_ASSERT_EQUAL_UINT(0u, AR.n_urcs);
        TEST_ASSERT_EQUAL_UINT(2u, AR.n_lines);
        TEST_ASSERT_FALSE(AR.data[0]);
        TEST_ASSERT_TRUE(AR.data[1]);
        TEST_ASSERT_EQUAL_STRING(texts[i], AR.lines[1]);
        feed_str("\r\nOK\r\n");
        TEST_ASSERT_EQUAL_INT(OBDA_AT_OK, obda_at_poll(&AT, 1u, NULL));
    }
}

static void test_at_cmgl_multiple_bodies(void)
{
    at_setup();
    begin_cmd("AT+CMGL=\"ALL\"", "+CMGL:");
    feed_str("\r\n+CMGL: 1,\"REC UNREAD\",\"+976\",,\"t\"\r\nfirst\r\n+CMGL: 2,\"REC READ\",\"+976\",,\"t\"\r\n"
             "line a\r\nline b\r\n\r\nOK\r\n");
    TEST_ASSERT_EQUAL_INT(OBDA_AT_OK, obda_at_poll(&AT, 1u, NULL));
    TEST_ASSERT_EQUAL_UINT(5u, AR.n_lines);
    TEST_ASSERT_FALSE(AR.data[0]);
    TEST_ASSERT_TRUE(AR.data[1]);
    TEST_ASSERT_EQUAL_STRING("first", AR.lines[1]);
    TEST_ASSERT_FALSE(AR.data[2]);
    TEST_ASSERT_TRUE(AR.data[3]);
    TEST_ASSERT_TRUE(AR.data[4]);
    TEST_ASSERT_EQUAL_STRING("line b", AR.lines[4]);
}

static void test_at_prompt_payload(void)
{
    static const uint8_t topic[] = "v1/dev/d1/ack";
    at_setup();
    obda_at_request_t req = {"AT+CMQTTTOPIC=0,13", 1000u, topic, 13u, NULL};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_at_begin(&AT, &req, 0u));
    size_t len;
    TEST_ASSERT_NOT_NULL(obda_at_tx(&AT, &len));
    TEST_ASSERT_NULL(obda_at_tx(&AT, &len)); /* payload waits for '>' */
    feed_str("\r\n> ");
    const uint8_t *p = obda_at_tx(&AT, &len);
    TEST_ASSERT_EQUAL_PTR(topic, p);
    TEST_ASSERT_EQUAL_UINT(13u, len);
    feed_str("\r\nOK\r\n");
    TEST_ASSERT_EQUAL_INT(OBDA_AT_OK, obda_at_poll(&AT, 1u, NULL));
    TEST_ASSERT_EQUAL_UINT(0u, AR.n_lines);
}

static void test_at_raw_block(void)
{
    at_setup();
    begin_cmd("AT+CSQ", NULL);
    AR.raw_request = 6u;
    feed_str("\r\n+CMQTTRXPAYLOAD: 0,6\r\nab\r\nOK\r\n"); /* "ab\r\nOK" is the payload */
    TEST_ASSERT_EQUAL_UINT(1u, AR.n_raw);
    TEST_ASSERT_EQUAL_UINT(6u, AR.raw_len);
    TEST_ASSERT_EQUAL_MEMORY("ab\r\nOK", AR.raw, 6u);
    TEST_ASSERT_FALSE(AR.raw_truncated);
    TEST_ASSERT_EQUAL_INT(OBDA_AT_BUSY, obda_at_poll(&AT, 1u, NULL)); /* the OK was data */
    feed_str("\r\nOK\r\n");
    TEST_ASSERT_EQUAL_INT(OBDA_AT_OK, obda_at_poll(&AT, 1u, NULL));

    static uint8_t big[OBDA_AT_RAW_MAX + 10u];
    memset(big, 'x', sizeof big);
    AR.raw_request = sizeof big;
    feed_str("+CMQTTRXPAYLOAD: 0,1034\r\n");
    obda_at_feed(&AT, big, sizeof big, 0u);
    TEST_ASSERT_EQUAL_UINT(2u, AR.n_raw);
    TEST_ASSERT_TRUE(AR.raw_truncated);
    TEST_ASSERT_EQUAL_UINT(OBDA_AT_RAW_MAX, AR.raw_len);
}

static void test_at_overlong_line_dropped(void)
{
    static char big[OBDA_AT_LINE_MAX + 50u];
    at_setup();
    memset(big, 'Z', sizeof big - 3u);
    big[sizeof big - 3u] = '\r';
    big[sizeof big - 2u] = '\n';
    big[sizeof big - 1u] = '\0';
    feed_str(big);
    TEST_ASSERT_EQUAL_UINT(0u, AR.n_urcs);
    TEST_ASSERT_EQUAL_UINT32(1u, AT.dropped_lines);
    feed_str("RING\r\n");
    TEST_ASSERT_EQUAL_UINT(1u, AR.n_urcs);
    TEST_ASSERT_EQUAL_STRING("RING", AR.urcs[0]);
}

static void test_at_late_sms_after_timeout_is_drained(void)
{
    at_setup();
    obda_at_request_t req = {"AT+CMGR=1", 100u, NULL, 0u, "+CMGR:"};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_at_begin(&AT, &req, 0u));
    TEST_ASSERT_EQUAL_INT(OBDA_AT_TIMEOUT, obda_at_poll(&AT, 200u, NULL));
    feed_str("\r\n+CMGR: \"REC UNREAD\",\"+976\",,\"t\"\r\nRING\r\n\r\nOK\r\n");
    TEST_ASSERT_EQUAL_UINT(0u, AR.n_urcs); /* the text "RING" is not taken for a call */
    feed_str("RING\r\n");                  /* after the final code URCs work again */
    TEST_ASSERT_EQUAL_UINT(1u, AR.n_urcs);
}

static void test_at_trace_is_redacted(void)
{
    at_setup();
    begin_cmd("AT+CMGR=1", "+CMGR:");
    feed_str("\r\n+CMGR: \"REC UNREAD\",\"+97699112233\",,\"24/12/17,10:00:00+32\"\r\n1.UL.k1.42.1734400000.secretmac\r\n"
             "\r\nOK\r\n");
    TEST_ASSERT_NULL(strstr(AR.trace, "97699112233"));
    TEST_ASSERT_NULL(strstr(AR.trace, "secretmac"));
    TEST_ASSERT_NOT_NULL(strstr(AR.trace, "<data 31>"));
    TEST_ASSERT_NOT_NULL(strstr(AR.trace, ">AT+CMGR=1"));
}

/* ---- Connection state machine against a scripted fake modem -------------------------------- */

#define FAKE_SMS 12

typedef struct {
    bool silent;
    const char *sim_reply;
    bool lte_ok, gsm_ok;
    int mode;
    int connect_rc;
    const char *fail_prefix; /* commands starting with this get ERROR */
    char log[512][OBDA_AT_CMD_MAX + 2u];
    size_t log_n;
    int await; /* 0 none, 1 subtopic, 2 pub topic, 3 pub payload */
    char subtopics[OBDA_MODEM_SUB_MAX][OBDA_MODEM_TOPIC_MAX + 1u];
    size_t sub_n;
    char pub_topic[OBDA_MODEM_TOPIC_MAX + 1u];
    uint8_t pub_payload[OBDA_MODEM_PAYLOAD_MAX];
    size_t pub_payload_len;
    struct {
        bool used;
        char text[400];
    } sms[FAKE_SMS];
    size_t deleted;
    /* AT+CMGS */
    bool cmgs_no_prompt;     /* never shows '>' */
    const char *cmgs_reply;  /* after the text; NULL = "+CMGS: 7" and OK */
    char cmgs_to[64];
    uint8_t cmgs_text[400];
    size_t cmgs_len;
    size_t cmgs_sent;
    size_t esc;
    char out[8192];
    size_t out_len;
} fake_t;

typedef struct {
    obda_modem_state_t states[256];
    size_t n_states;
    size_t pulses;
    char sms[16][OBDA_MODEM_SMS_TEXT_MAX + 1u];
    bool sms_truncated[16];
    char sms_sender[16][OBDA_MODEM_SENDER_MAX + 1u];
    size_t n_sms;
    size_t pub_done;
    bool pub_ok;
    char rx_topic[OBDA_MODEM_TOPIC_MAX + 1u];
    uint8_t rx_payload[OBDA_MODEM_PAYLOAD_MAX];
    size_t rx_len;
    size_t n_rx;
    size_t sms_done;
    bool sms_ok;
    int32_t sms_cms;
    char trace[65536];
} link_rec_t;

static fake_t F;
static link_rec_t LR;
static obda_modem_link_t LINK;
static obda_modem_cmdset_t CMDS;
static obda_modem_link_config_t CFG;
static uint32_t NOW;

static void fake_out(const char *s)
{
    size_t n = strlen(s);
    TEST_ASSERT_TRUE(F.out_len + n < sizeof F.out);
    memcpy(F.out + F.out_len, s, n);
    F.out_len += n;
}

static bool cmd_is(const char *cmd, const char *prefix)
{
    return strncmp(cmd, prefix, strlen(prefix)) == 0;
}

/* AT+CSDH=1 headers: +CMGR carries dcs and length, +CMGL tooa and length. */
static void fake_sms_reply(size_t i, bool list)
{
    char buf[700];
    unsigned len = (unsigned)strlen(F.sms[i].text);
    if (list) {
        snprintf(buf, sizeof buf, "\r\n+CMGL: %u,\"REC UNREAD\",\"+97699112233\",,\"24/12/17,10:00:00+32\",145,%u\r\n%s\r\n",
                 (unsigned)i, len, F.sms[i].text);
    } else {
        snprintf(buf, sizeof buf,
                 "\r\n+CMGR: \"REC UNREAD\",\"+97699112233\",,\"24/12/17,10:00:00+32\",145,4,0,0,\"+97695000000\",145,%u\r\n"
                 "%s\r\n",
                 len, F.sms[i].text);
    }
    fake_out(buf);
}

static void fake_command(const char *cmd)
{
    char buf[256];
    if (F.log_n < 512u) {
        snprintf(F.log[F.log_n++], sizeof F.log[0], "%s", cmd);
    }
    if (F.silent) {
        return;
    }
    if (F.fail_prefix != NULL && cmd_is(cmd, F.fail_prefix)) {
        fake_out("\r\nERROR\r\n");
    } else if (strcmp(cmd, "AT+CPIN?") == 0) {
        snprintf(buf, sizeof buf, "\r\n+CPIN: %s\r\n\r\nOK\r\n", F.sim_reply);
        fake_out(buf);
    } else if (strcmp(cmd, "AT+CNMP=38") == 0) {
        F.mode = 38;
        fake_out("\r\nOK\r\n");
    } else if (strcmp(cmd, "AT+CNMP=13") == 0) {
        F.mode = 13;
        fake_out("\r\nOK\r\n");
    } else if (strcmp(cmd, "AT+CEREG?") == 0) {
        fake_out(F.mode == 38 && F.lte_ok ? "\r\n+CEREG: 2,1,\"1A2B\",\"01A2B3C4\",7\r\n\r\nOK\r\n"
                                          : "\r\n+CEREG: 2,2\r\n\r\nOK\r\n");
    } else if (strcmp(cmd, "AT+CGREG?") == 0) {
        fake_out(F.mode == 13 && F.gsm_ok ? "\r\n+CGREG: 2,1,\"00A1\",\"1234\",0\r\n\r\nOK\r\n"
                                          : "\r\n+CGREG: 2,0\r\n\r\nOK\r\n");
    } else if (strcmp(cmd, "AT+CSQ") == 0) {
        fake_out("\r\n+CSQ: 20,99\r\n\r\nOK\r\n");
    } else if (strcmp(cmd, "AT+CMQTTSTART") == 0) {
        fake_out("\r\nOK\r\n\r\n+CMQTTSTART: 0\r\n");
    } else if (cmd_is(cmd, "AT+CMQTTCONNECT=")) {
        snprintf(buf, sizeof buf, "\r\nOK\r\n\r\n+CMQTTCONNECT: 0,%d\r\n", F.connect_rc);
        fake_out(buf);
    } else if (cmd_is(cmd, "AT+CMQTTSUBTOPIC=")) {
        F.await = 1;
        fake_out("\r\n> ");
    } else if (strcmp(cmd, "AT+CMQTTSUB=0") == 0) {
        fake_out("\r\nOK\r\n\r\n+CMQTTSUB: 0,0\r\n");
    } else if (cmd_is(cmd, "AT+CMQTTTOPIC=")) {
        F.await = 2;
        fake_out("\r\n> ");
    } else if (cmd_is(cmd, "AT+CMQTTPAYLOAD=")) {
        F.await = 3;
        fake_out("\r\n> ");
    } else if (cmd_is(cmd, "AT+CMQTTPUB=")) {
        fake_out("\r\nOK\r\n\r\n+CMQTTPUB: 0,0\r\n");
    } else if (cmd_is(cmd, "AT+CMGR=")) {
        size_t i = (size_t)(cmd[8] - '0');
        if (i < FAKE_SMS && F.sms[i].used) {
            fake_sms_reply(i, false);
            fake_out("\r\nOK\r\n");
        } else {
            fake_out("\r\n+CMS ERROR: 321\r\n");
        }
    } else if (strcmp(cmd, "AT+CMGL=\"ALL\"") == 0) {
        for (size_t i = 0; i < FAKE_SMS; i++) {
            if (F.sms[i].used) {
                fake_sms_reply(i, true);
            }
        }
        fake_out("\r\nOK\r\n");
    } else if (cmd_is(cmd, "AT+CMGS=")) {
        snprintf(F.cmgs_to, sizeof F.cmgs_to, "%s", cmd + 8);
        if (!F.cmgs_no_prompt) {
            F.await = 4;
            fake_out("\r\n> ");
        }
    } else if (cmd_is(cmd, "AT+CMGD=")) {
        size_t i = (size_t)(cmd[8] - '0');
        if (i < FAKE_SMS && F.sms[i].used) {
            F.sms[i].used = false;
            F.deleted++;
        }
        fake_out("\r\nOK\r\n");
    } else {
        fake_out("\r\nOK\r\n");
    }
}

static void fake_rx(const uint8_t *data, size_t len)
{
    if (len == 1u && data[0] == 0x1Bu) {
        F.esc++; /* prompt cancelled */
        F.await = 0;
        return;
    }
    if (F.await == 4) {
        TEST_ASSERT_TRUE(len >= 1u && len <= sizeof F.cmgs_text);
        TEST_ASSERT_EQUAL_HEX8(0x1A, data[len - 1u]);
        memcpy(F.cmgs_text, data, len - 1u);
        F.cmgs_len = len - 1u;
        F.await = 0;
        if (F.cmgs_reply == NULL) {
            F.cmgs_sent++;
            fake_out("\r\n+CMGS: 7\r\n\r\nOK\r\n");
        } else {
            fake_out(F.cmgs_reply);
        }
        return;
    }
    if (F.await != 0) {
        if (F.await == 1 && F.sub_n < OBDA_MODEM_SUB_MAX) {
            memcpy(F.subtopics[F.sub_n], data, len);
            F.subtopics[F.sub_n++][len] = '\0';
        } else if (F.await == 2) {
            memcpy(F.pub_topic, data, len);
            F.pub_topic[len] = '\0';
        } else if (F.await == 3) {
            memcpy(F.pub_payload, data, len);
            F.pub_payload_len = len;
        }
        F.await = 0;
        fake_out("\r\nOK\r\n");
        return;
    }
    char cmd[OBDA_AT_CMD_MAX + 2u];
    TEST_ASSERT_TRUE(len >= 2u && len < sizeof cmd);
    TEST_ASSERT_EQUAL_CHAR('\r', (char)data[len - 1u]);
    memcpy(cmd, data, len - 1u);
    cmd[len - 1u] = '\0';
    fake_command(cmd);
}

static void on_sms(void *ctx, const obda_modem_sms_t *sms)
{
    (void)ctx;
    if (LR.n_sms < 16u) {
        snprintf(LR.sms[LR.n_sms], sizeof LR.sms[0], "%s", sms->text);
        snprintf(LR.sms_sender[LR.n_sms], sizeof LR.sms_sender[0], "%s", sms->sender);
        TEST_ASSERT_EQUAL_UINT(strlen(sms->text), sms->text_len);
        LR.sms_truncated[LR.n_sms++] = sms->truncated;
    }
}

static void on_mqtt(void *ctx, const char *topic, const uint8_t *payload, size_t len)
{
    (void)ctx;
    snprintf(LR.rx_topic, sizeof LR.rx_topic, "%s", topic);
    memcpy(LR.rx_payload, payload, len);
    LR.rx_len = len;
    LR.n_rx++;
}

static void on_pub(void *ctx, bool ok)
{
    (void)ctx;
    LR.pub_done++;
    LR.pub_ok = ok;
}

static void on_sms_sent(void *ctx, bool ok, int32_t cms_error)
{
    (void)ctx;
    LR.sms_done++;
    LR.sms_ok = ok;
    LR.sms_cms = cms_error;
}

static void on_state(void *ctx, obda_modem_state_t st)
{
    (void)ctx;
    if (LR.n_states < 256u) {
        LR.states[LR.n_states++] = st;
    }
}

static void on_trace(void *ctx, bool tx, const char *redacted)
{
    (void)ctx;
    size_t n = strlen(LR.trace);
    if (n + 300u < sizeof LR.trace) {
        snprintf(LR.trace + n, sizeof LR.trace - n, "%s%s\n", tx ? ">" : "<", redacted);
    }
}

static void tick(void)
{
    obda_modem_io_t io;
    obda_modem_link_step(&LINK, NOW, &io);
    if (io.pwrkey_pulse_ms > 0u) {
        LR.pulses++;
    }
    if (io.tx_len > 0u) {
        fake_rx(io.tx, io.tx_len);
    }
    if (F.out_len > 0u) {
        size_t n = F.out_len;
        F.out_len = 0u;
        obda_modem_link_feed(&LINK, (const uint8_t *)F.out, n, NOW);
    }
    NOW += 10u;
}

static void pump(uint32_t ms)
{
    uint32_t end = NOW + ms;
    while ((int32_t)(end - NOW) > 0) {
        tick();
    }
}

static bool run_until(obda_modem_state_t st, uint32_t max_ms)
{
    uint32_t end = NOW + max_ms;
    while ((int32_t)(end - NOW) > 0) {
        tick();
        if (obda_modem_link_state(&LINK) == st) {
            return true;
        }
    }
    return false;
}

static void inject(const char *s)
{
    obda_modem_link_feed(&LINK, (const uint8_t *)s, strlen(s), NOW);
}

static size_t count_cmd(const char *prefix)
{
    size_t n = 0;
    for (size_t i = 0; i < F.log_n; i++) {
        if (cmd_is(F.log[i], prefix)) {
            n++;
        }
    }
    return n;
}

static size_t count_exact(const char *cmd)
{
    size_t n = 0;
    for (size_t i = 0; i < F.log_n; i++) {
        if (strcmp(F.log[i], cmd) == 0) {
            n++;
        }
    }
    return n;
}

static bool saw_state(obda_modem_state_t st)
{
    for (size_t i = 0; i < LR.n_states; i++) {
        if (LR.states[i] == st) {
            return true;
        }
    }
    return false;
}

static void link_setup(void)
{
    static const obda_modem_link_callbacks_t cb = {on_sms, on_mqtt, on_pub, on_state, on_trace, NULL, NULL, on_sms_sent};
    memset(&F, 0, sizeof F);
    memset(&LR, 0, sizeof LR);
    F.sim_reply = "READY";
    F.lte_ok = true;
    F.gsm_ok = true;
    CMDS = obda_modem_cmdset_a7670;
    CMDS.boot_ms = 100u;
    CMDS.off_wait_ms = 100u;
    obda_modem_link_config_defaults(&CFG);
    CFG.apn = "test.apn";
    CFG.mqtt_host = "mqtt.example.test";
    CFG.client_id = "dev-0001";
    CFG.ca_cert = "ca.pem";
    CFG.client_cert = "dev.crt";
    CFG.client_key = "dev.key";
    CFG.topics[0] = "v1/dev/dev-0001/cmd";
    CFG.topics[1] = "v1/dev/dev-0001/admin";
    CFG.topic_count = 2u;
    CFG.sync_interval_ms = 100u;
    CFG.sync_tries = 3u;
    CFG.lte_register_ms = 3000u;
    CFG.gsm_register_ms = 3000u;
    CFG.reg_poll_ms = 200u;
    CFG.reg_loss_grace_ms = 1000u;
    CFG.lte_retry_ms = 20000u;
    CFG.online_poll_ms = 2000u;
    CFG.cmd_timeout_ms = 300u;
    CFG.slow_timeout_ms = 1000u;
    CFG.backoff_base_ms = 100u;
    CFG.backoff_max_ms = 400u;
    CFG.max_failures = 3u;
    NOW = 0xFFFFF000u; /* exercise tick wrap-around too */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_link_init(&LINK, &CFG, &CMDS, &cb));
}

static void start_online(void)
{
    obda_modem_link_start(&LINK, NOW);
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_ONLINE, 20000u));
}

static void test_link_config_validation(void)
{
    link_setup();
    obda_modem_link_config_t c = CFG;
    c.apn = NULL;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_link_init(&LINK, &c, &CMDS, NULL));
    c = CFG;
    c.apn = "inter\"net\";AT+CPOF";
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_link_init(&LINK, &c, &CMDS, NULL));
    c = CFG;
    c.mqtt_host = "mqtt example";
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_link_init(&LINK, &c, &CMDS, NULL));
    c = CFG;
    c.client_id = "dev\r\nAT";
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_link_init(&LINK, &c, &CMDS, NULL));
    c = CFG;
    c.client_key = "../key";
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_link_init(&LINK, &c, &CMDS, NULL));
    c = CFG;
    c.topics[1] = "v1/dev/+/cmd";
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_link_init(&LINK, &c, &CMDS, NULL));
    c = CFG;
    c.topic_count = OBDA_MODEM_SUB_MAX + 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_link_init(&LINK, &c, &CMDS, NULL));
    c = CFG;
    c.mqtt_port = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_link_init(&LINK, &c, &CMDS, NULL));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_link_init(&LINK, &CFG, NULL, NULL));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_link_init(&LINK, &CFG, &CMDS, NULL));
    TEST_ASSERT_EQUAL_INT(OBDA_MODEM_OFF, obda_modem_link_state(&LINK));
    TEST_ASSERT_EQUAL_STRING("ONLINE", obda_modem_state_name(OBDA_MODEM_ONLINE));
    TEST_ASSERT_EQUAL_STRING("?", obda_modem_state_name((obda_modem_state_t)99));
}

static void test_link_happy_path_lte(void)
{
    link_setup();
    start_online();
    TEST_ASSERT_EQUAL_UINT(1u, LR.pulses);
    TEST_ASSERT_EQUAL_INT(OBDA_RAT_LTE, obda_modem_link_rat(&LINK));
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CGDCONT=1,\"IP\",\"test.apn\""));
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CSSLCFG=\"authmode\",0,2"));
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CSSLCFG=\"cacert\",0,\"ca.pem\""));
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CMQTTACCQ=0,\"dev-0001\",1"));
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CMQTTCONNECT=0,\"tcp://mqtt.example.test:8883\",60,1"));
    TEST_ASSERT_EQUAL_UINT(0u, count_cmd("AT+CNMP=13"));
    TEST_ASSERT_EQUAL_UINT(2u, F.sub_n);
    TEST_ASSERT_EQUAL_STRING("v1/dev/dev-0001/cmd", F.subtopics[0]);
    TEST_ASSERT_EQUAL_STRING("v1/dev/dev-0001/admin", F.subtopics[1]);
    TEST_ASSERT_TRUE(saw_state(OBDA_MODEM_SIM));
    TEST_ASSERT_TRUE(saw_state(OBDA_MODEM_REGISTERING));
    TEST_ASSERT_FALSE(saw_state(OBDA_MODEM_BACKOFF));
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CMGL=\"ALL\"")); /* boot sweep of stored SMS */

    /* online: periodic registration and signal polls */
    size_t polls = count_cmd("AT+CSQ");
    pump(4500u);
    TEST_ASSERT_TRUE(count_cmd("AT+CSQ") >= polls + 2u);
    TEST_ASSERT_EQUAL_INT(OBDA_MODEM_ONLINE, obda_modem_link_state(&LINK));
}

static void test_link_gsm_fallback_and_lte_return(void)
{
    link_setup();
    F.lte_ok = false;
    start_online();
    TEST_ASSERT_EQUAL_INT(OBDA_RAT_GSM, obda_modem_link_rat(&LINK));
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CNMP=38"));
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CNMP=13"));
    TEST_ASSERT_FALSE(saw_state(OBDA_MODEM_BACKOFF)); /* falling back is not a failure */

    /* LTE comes back: nothing changes before lte_retry_ms (hysteresis) */
    F.lte_ok = true;
    pump(15000u);
    TEST_ASSERT_EQUAL_INT(OBDA_RAT_GSM, obda_modem_link_rat(&LINK));
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CNMP=38"));
    /* ...then the probe tears MQTT down and moves to LTE */
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_TEARDOWN, 10000u));
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_ONLINE, 20000u));
    TEST_ASSERT_EQUAL_INT(OBDA_RAT_LTE, obda_modem_link_rat(&LINK));
    TEST_ASSERT_EQUAL_UINT(2u, count_cmd("AT+CNMP=38"));
    TEST_ASSERT_TRUE(count_cmd("AT+CMQTTDISC=0,60") >= 1u);
}

static void test_link_lte_probe_fails_back_to_gsm(void)
{
    link_setup();
    F.lte_ok = false;
    start_online();
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_SET_RAT, 30000u)); /* the LTE probe */
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_ONLINE, 20000u));
    TEST_ASSERT_EQUAL_INT(OBDA_RAT_GSM, obda_modem_link_rat(&LINK));
    TEST_ASSERT_EQUAL_UINT(2u, count_cmd("AT+CNMP=13"));
}

static void test_link_lte_loss_hysteresis(void)
{
    link_setup();
    start_online();
    /* a short drop inside the grace time changes nothing */
    inject("\r\n+CEREG: 2\r\n");
    pump(500u);
    inject("\r\n+CEREG: 1,\"1A2B\",\"01A2B3C4\",7\r\n");
    pump(1500u);
    TEST_ASSERT_EQUAL_INT(OBDA_MODEM_ONLINE, obda_modem_link_state(&LINK));
    TEST_ASSERT_EQUAL_UINT(0u, count_cmd("AT+CNMP=13"));
    /* a long loss moves to GSM */
    F.lte_ok = false;
    inject("\r\n+CEREG: 2\r\n");
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_SET_RAT, 5000u));
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_ONLINE, 20000u));
    TEST_ASSERT_EQUAL_INT(OBDA_RAT_GSM, obda_modem_link_rat(&LINK));
}

static void test_link_no_network_backs_off_then_power_cycles(void)
{
    link_setup();
    F.lte_ok = false;
    F.gsm_ok = false;
    obda_modem_link_start(&LINK, NOW);
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_BACKOFF, 20000u));
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_POWER_CYCLE, 60000u));
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_POWERING_ON, 5000u));
    TEST_ASSERT_EQUAL_UINT(2u, LR.pulses);
    TEST_ASSERT_TRUE(count_cmd("AT+CPOF") >= 1u);
    /* the network returns: it recovers by itself */
    F.lte_ok = true;
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_ONLINE, 30000u));
}

static void test_link_sim_pin_locks(void)
{
    link_setup();
    F.sim_reply = "SIM PIN";
    obda_modem_link_start(&LINK, NOW);
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_SIM_LOCKED, 20000u));
    size_t n = F.log_n;
    pump(5000u);
    TEST_ASSERT_EQUAL_UINT(n, F.log_n); /* no PIN guessing, nothing else sent */
    TEST_ASSERT_EQUAL_UINT(0u, count_cmd("AT+CPIN="));
    F.sim_reply = "READY";
    obda_modem_link_start(&LINK, NOW);
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_ONLINE, 20000u));
}

static void test_link_silent_modem_power_cycles(void)
{
    link_setup();
    F.silent = true;
    obda_modem_link_start(&LINK, NOW);
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_POWER_CYCLE, 20000u));
    TEST_ASSERT_EQUAL_UINT(3u, count_exact("AT"));
    F.silent = false;
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_ONLINE, 30000u));
}

static void test_link_mqtt_refused_then_recovers(void)
{
    link_setup();
    F.connect_rc = 5; /* not authorised */
    obda_modem_link_start(&LINK, NOW);
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_TEARDOWN, 20000u));
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_BACKOFF, 5000u));
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CMQTTSTOP"));
    F.connect_rc = 0;
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_ONLINE, 20000u));
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CGDCONT")); /* resumed at MQTT, not from scratch */
}

static void test_link_pdp_error_retries(void)
{
    link_setup();
    F.fail_prefix = "AT+CGACT";
    obda_modem_link_start(&LINK, NOW);
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_BACKOFF, 20000u));
    F.fail_prefix = NULL;
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_ONLINE, 20000u));
    TEST_ASSERT_EQUAL_UINT(2u, count_cmd("AT+CGACT=1,1"));
}

static void test_link_connection_lost(void)
{
    link_setup();
    start_online();
    inject("\r\n+CMQTTCONNLOST: 0,1\r\n");
    TEST_ASSERT_TRUE(obda_modem_link_state(&LINK) == OBDA_MODEM_TEARDOWN);
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_ONLINE, 20000u));
    TEST_ASSERT_EQUAL_UINT(2u, count_cmd("AT+CMQTTCONNECT"));
}

static void test_link_publish(void)
{
    static const uint8_t payload[] = "{\"ok\":true}";
    link_setup();
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_RATE_LIMITED,
                          obda_modem_link_publish(&LINK, "v1/dev/dev-0001/ack", payload, 11u, 1u));
    start_online();
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_link_publish(&LINK, "v1/#", payload, 11u, 1u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_link_publish(&LINK, "a b", payload, 11u, 1u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG,
                          obda_modem_link_publish(&LINK, "v1/dev/dev-0001/ack", payload, 11u, 2u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG,
                          obda_modem_link_publish(&LINK, "v1/dev/dev-0001/ack", payload, OBDA_MODEM_PAYLOAD_MAX + 1u, 1u));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_link_publish(&LINK, "v1/dev/dev-0001/ack", payload, 11u, 1u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_RATE_LIMITED,
                          obda_modem_link_publish(&LINK, "v1/dev/dev-0001/ack", payload, 11u, 1u));
    pump(500u);
    TEST_ASSERT_EQUAL_UINT(1u, LR.pub_done);
    TEST_ASSERT_TRUE(LR.pub_ok);
    TEST_ASSERT_EQUAL_STRING("v1/dev/dev-0001/ack", F.pub_topic);
    TEST_ASSERT_EQUAL_UINT(11u, F.pub_payload_len);
    TEST_ASSERT_EQUAL_MEMORY(payload, F.pub_payload, 11u);
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CMQTTPUB=0,1,60"));

    /* a failing publish reports false and reconnects */
    F.fail_prefix = "AT+CMQTTPUB";
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_link_publish(&LINK, "v1/dev/dev-0001/ack", payload, 11u, 0u));
    pump(500u);
    TEST_ASSERT_EQUAL_UINT(2u, LR.pub_done);
    TEST_ASSERT_FALSE(LR.pub_ok);
    F.fail_prefix = NULL;
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_ONLINE, 20000u));
}

static void test_link_mqtt_receive(void)
{
    link_setup();
    start_online();
    inject("\r\n+CMQTTRXSTART: 0,19,6\r\n+CMQTTRXTOPIC: 0,19\r\nv1/dev/dev-0001/cmd\r\n"
           "+CMQTTRXPAYLOAD: 0,6\r\n{\r\nOK}\r\n+CMQTTRXEND: 0\r\n");
    TEST_ASSERT_EQUAL_UINT(1u, LR.n_rx);
    TEST_ASSERT_EQUAL_STRING("v1/dev/dev-0001/cmd", LR.rx_topic);
    TEST_ASSERT_EQUAL_UINT(6u, LR.rx_len);
    TEST_ASSERT_EQUAL_MEMORY("{\r\nOK}", LR.rx_payload, 6u);

    /* payload in two chunks */
    inject("+CMQTTRXSTART: 0,19,4\r\n+CMQTTRXTOPIC: 0,19\r\nv1/dev/dev-0001/cmd\r\n"
           "+CMQTTRXPAYLOAD: 0,2\r\nab\r\n+CMQTTRXPAYLOAD: 0,2\r\ncd\r\n+CMQTTRXEND: 0\r\n");
    TEST_ASSERT_EQUAL_UINT(2u, LR.n_rx);
    TEST_ASSERT_EQUAL_MEMORY("abcd", LR.rx_payload, 4u);

    /* lengths that do not add up, or too large: dropped, never delivered cut */
    inject("+CMQTTRXSTART: 0,19,9\r\n+CMQTTRXTOPIC: 0,19\r\nv1/dev/dev-0001/cmd\r\n"
           "+CMQTTRXPAYLOAD: 0,2\r\nab\r\n+CMQTTRXEND: 0\r\n");
    inject("+CMQTTRXSTART: 0,19,5000\r\n+CMQTTRXTOPIC: 0,19\r\nv1/dev/dev-0001/cmd\r\n+CMQTTRXEND: 0\r\n");
    TEST_ASSERT_EQUAL_UINT(2u, LR.n_rx);
    pump(200u);
    TEST_ASSERT_EQUAL_INT(OBDA_MODEM_ONLINE, obda_modem_link_state(&LINK));
}

static void test_link_sms_intake(void)
{
    link_setup();
    F.sms[1].used = true;
    snprintf(F.sms[1].text, sizeof F.sms[1].text, "  1.UL.k1.42.1734400000.AAAAAAAAAAAAAAAAAAAAAA ");
    F.sms[2].used = true;
    snprintf(F.sms[2].text, sizeof F.sms[2].text, "hello, not a command");
    start_online();
    pump(500u);
    /* boot sweep: both handed over raw (trimmed) and deleted */
    TEST_ASSERT_EQUAL_UINT(2u, LR.n_sms);
    TEST_ASSERT_EQUAL_STRING("1.UL.k1.42.1734400000.AAAAAAAAAAAAAAAAAAAAAA", LR.sms[0]);
    TEST_ASSERT_EQUAL_STRING("hello, not a command", LR.sms[1]);
    TEST_ASSERT_EQUAL_STRING("+97699112233", LR.sms_sender[0]);
    TEST_ASSERT_EQUAL_UINT(2u, F.deleted);

    /* new SMS while online: +CMTI -> read -> callback -> delete; text imitating URCs stays text */
    F.sms[3].used = true;
    snprintf(F.sms[3].text, sizeof F.sms[3].text, "+CMQTTCONNLOST: 0,1");
    F.sms[4].used = true;
    snprintf(F.sms[4].text, sizeof F.sms[4].text, "OK");
    inject("\r\n+CMTI: \"SM\",3\r\n\r\n+CMTI: \"SM\",4\r\n\r\n+CMTI: \"SM\",4\r\n");
    pump(500u);
    TEST_ASSERT_EQUAL_UINT(4u, LR.n_sms);
    TEST_ASSERT_EQUAL_STRING("+CMQTTCONNLOST: 0,1", LR.sms[2]);
    TEST_ASSERT_EQUAL_STRING("OK", LR.sms[3]);
    TEST_ASSERT_EQUAL_UINT(4u, F.deleted);
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CMGR=4")); /* duplicate +CMTI ignored */
    TEST_ASSERT_EQUAL_INT(OBDA_MODEM_ONLINE, obda_modem_link_state(&LINK));
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CMQTTCONNECT"));

    /* an index that is already gone: error, nothing delivered */
    inject("\r\n+CMTI: \"SM\",7\r\n");
    pump(300u);
    TEST_ASSERT_EQUAL_UINT(4u, LR.n_sms);

    /* long text: cut and flagged */
    F.sms[5].used = true;
    memset(F.sms[5].text, 'x', 399u);
    F.sms[5].text[399] = '\0';
    inject("\r\n+CMTI: \"SM\",5\r\n");
    pump(300u);
    TEST_ASSERT_EQUAL_UINT(5u, LR.n_sms);
    TEST_ASSERT_TRUE(LR.sms_truncated[4]);
    TEST_ASSERT_EQUAL_UINT(OBDA_MODEM_SMS_TEXT_MAX, strlen(LR.sms[4]));
    TEST_ASSERT_EQUAL_UINT(5u, F.deleted);

    /* privacy: neither the sender number nor any SMS text reached the trace */
    TEST_ASSERT_NULL(strstr(LR.trace, "97699112233"));
    TEST_ASSERT_NULL(strstr(LR.trace, "1734400000"));
    TEST_ASSERT_NULL(strstr(LR.trace, "hello"));
    TEST_ASSERT_NOT_NULL(strstr(LR.trace, ">AT+CMGD=3"));
}

static void test_link_ri_wake_and_calls(void)
{
    link_setup();
    start_online();
    pump(300u);
    size_t sweeps = count_cmd("AT+CMGL");
    obda_modem_link_ri_wake(&LINK, OBDA_RI_WAKE_SMS, NOW);
    pump(300u);
    TEST_ASSERT_EQUAL_UINT(sweeps + 1u, count_cmd("AT+CMGL"));
    obda_modem_link_ri_wake(&LINK, OBDA_RI_WAKE_DATA, NOW);
    pump(300u);
    TEST_ASSERT_EQUAL_UINT(sweeps + 1u, count_cmd("AT+CMGL"));
    obda_modem_link_ri_wake(&LINK, OBDA_RI_WAKE_CALL, NOW);
    pump(300u);
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CHUP"));
    inject("\r\nRING\r\n");
    pump(300u);
    TEST_ASSERT_EQUAL_UINT(2u, count_cmd("AT+CHUP"));
    TEST_ASSERT_EQUAL_UINT(0u, count_cmd("ATA")); /* never answers */
    obda_modem_link_ri_wake(&LINK, OBDA_RI_WAKE_UNKNOWN, NOW);
    pump(300u);
    TEST_ASSERT_EQUAL_UINT(sweeps + 2u, count_cmd("AT+CMGL"));
}

static void test_link_sim_removed(void)
{
    link_setup();
    start_online();
    inject("\r\n+CPIN: NOT READY\r\n");
    TEST_ASSERT_TRUE(obda_modem_link_state(&LINK) != OBDA_MODEM_ONLINE);
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_SIM, 5000u));
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_ONLINE, 20000u));
}

static void test_link_stop(void)
{
    link_setup();
    start_online();
    obda_modem_link_stop(&LINK, NOW);
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_OFF, 5000u));
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CMQTTDISC"));
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CPOF"));
    size_t n = F.log_n;
    pump(2000u);
    TEST_ASSERT_EQUAL_UINT(n, F.log_n);
}


static void test_sms_text_and_number_checks(void)
{
    TEST_ASSERT_TRUE(obda_modem_sms_text_ok("1.R.LCK.142.OK.-.8pzbS0LaU3lMGvKVZPf5Cg", 39u));
    TEST_ASSERT_TRUE(obda_modem_sms_text_ok("Hello, world! 1+1=2 (ok) #$%&'*/:;<=>?_\"", 40u));
    char max[OBDA_MODEM_SMS_SEND_MAX + 1u];
    memset(max, 'a', sizeof max);
    TEST_ASSERT_TRUE(obda_modem_sms_text_ok(max, OBDA_MODEM_SMS_SEND_MAX));
    TEST_ASSERT_FALSE(obda_modem_sms_text_ok(max, OBDA_MODEM_SMS_SEND_MAX + 1u)); /* too long */
    TEST_ASSERT_FALSE(obda_modem_sms_text_ok("", 0u));
    TEST_ASSERT_FALSE(obda_modem_sms_text_ok(NULL, 3u));
    static const char *const bad[] = {"a[b", "a]b", "a\\b", "a^b", "a{b", "a}b", "a|b", "a~b", "a`b", "a@b",
                                      "a\rb", "a\nb", "a\x1a" "b", "a\x1b" "b", "a\x7f" "b", "\xd0\xb0"};
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        TEST_ASSERT_FALSE_MESSAGE(obda_modem_sms_text_ok(bad[i], strlen(bad[i])), bad[i]);
    }
    TEST_ASSERT_FALSE(obda_modem_sms_text_ok("ab\0c", 4u)); /* embedded NUL */

    TEST_ASSERT_TRUE(obda_modem_phone_ok("+97699112233"));
    TEST_ASSERT_TRUE(obda_modem_phone_ok("99112233"));
    TEST_ASSERT_TRUE(obda_modem_phone_ok("12345"));
    TEST_ASSERT_TRUE(obda_modem_phone_ok("+123456789012345"));
    TEST_ASSERT_FALSE(obda_modem_phone_ok("+1234567890123456")); /* 16 digits */
    TEST_ASSERT_FALSE(obda_modem_phone_ok("1234"));              /* would not be masked */
    TEST_ASSERT_FALSE(obda_modem_phone_ok("+"));
    TEST_ASSERT_FALSE(obda_modem_phone_ok(""));
    TEST_ASSERT_FALSE(obda_modem_phone_ok(NULL));
    TEST_ASSERT_FALSE(obda_modem_phone_ok("9911\",\"2233"));
    TEST_ASSERT_FALSE(obda_modem_phone_ok("++97699112233"));
    TEST_ASSERT_FALSE(obda_modem_phone_ok("9911 2233"));

    link_setup();
    obda_modem_link_config_t c = CFG;
    c.sms_send_ttl_ms = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_link_init(&LINK, &c, &CMDS, NULL));
    obda_modem_cmdset_t m = CMDS;
    m.sms_send = NULL;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_link_init(&LINK, &CFG, &m, NULL));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_link_send_sms(NULL, "99112233", "a", 1u, 0u));
}

static void test_link_sms_send(void)
{
    static const char reply[] = "1.R.LCK.142.OK.-.8pzbS0LaU3lMGvKVZPf5Cg";
    link_setup();
    /* not started: refused */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_RATE_LIMITED, obda_modem_link_send_sms(&LINK, "+97699112233", reply, strlen(reply), NOW));
    start_online();
    pump(500u);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_link_send_sms(&LINK, "99\"", reply, strlen(reply), NOW));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_modem_link_send_sms(&LINK, "+97699112233", "a~b", 3u, NOW));

    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_link_send_sms(&LINK, "+97699112233", reply, strlen(reply), NOW));
    pump(500u);
    TEST_ASSERT_EQUAL_UINT(1u, LR.sms_done);
    TEST_ASSERT_TRUE(LR.sms_ok);
    TEST_ASSERT_EQUAL_INT(-1, LR.sms_cms);
    TEST_ASSERT_EQUAL_STRING("\"+97699112233\"", F.cmgs_to);
    TEST_ASSERT_EQUAL_UINT(strlen(reply), F.cmgs_len);
    TEST_ASSERT_EQUAL_MEMORY(reply, F.cmgs_text, strlen(reply));
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CSMP=17,167,0,0"));
    /* privacy: neither the number nor the text reached the trace */
    TEST_ASSERT_NULL(strstr(LR.trace, "97699112233"));
    TEST_ASSERT_NULL(strstr(LR.trace, "8pzbS0"));
    TEST_ASSERT_NOT_NULL(strstr(LR.trace, ">AT+CMGS=\"+***********\""));
    TEST_ASSERT_EQUAL_INT(OBDA_MODEM_ONLINE, obda_modem_link_state(&LINK));

    /* queue depth 2; a third is refused */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_link_send_sms(&LINK, "99112233", "a", 1u, NOW));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_link_send_sms(&LINK, "99112234", "b", 1u, NOW));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_RATE_LIMITED, obda_modem_link_send_sms(&LINK, "99112235", "c", 1u, NOW));
    pump(500u);
    TEST_ASSERT_EQUAL_UINT(3u, LR.sms_done);
    TEST_ASSERT_EQUAL_UINT(3u, F.cmgs_sent);
    TEST_ASSERT_EQUAL_STRING("\"99112234\"", F.cmgs_to);
}

static void test_link_sms_send_errors(void)
{
    link_setup();
    start_online();
    pump(500u);

    /* +CMS ERROR: reported with its code, no retry, link stays online */
    F.cmgs_reply = "\r\n+CMS ERROR: 500\r\n";
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_link_send_sms(&LINK, "99112233", "x", 1u, NOW));
    pump(500u);
    TEST_ASSERT_EQUAL_UINT(1u, LR.sms_done);
    TEST_ASSERT_FALSE(LR.sms_ok);
    TEST_ASSERT_EQUAL_INT(500, LR.sms_cms);
    TEST_ASSERT_EQUAL_UINT(1u, count_cmd("AT+CMGS="));
    TEST_ASSERT_EQUAL_INT(OBDA_MODEM_ONLINE, obda_modem_link_state(&LINK));

    /* no prompt: timeout, ESC cancels the prompt, then a quiet pause, then normal traffic */
    F.cmgs_reply = NULL;
    F.cmgs_no_prompt = true;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_link_send_sms(&LINK, "99112233", "y", 1u, NOW));
    pump(CFG.slow_timeout_ms + 100u);
    TEST_ASSERT_EQUAL_UINT(2u, LR.sms_done);
    TEST_ASSERT_FALSE(LR.sms_ok);
    TEST_ASSERT_EQUAL_INT(-1, LR.sms_cms);
    TEST_ASSERT_EQUAL_UINT(1u, F.esc);
    F.cmgs_no_prompt = false;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_link_send_sms(&LINK, "99112233", "z", 1u, NOW));
    pump(1000u);
    TEST_ASSERT_EQUAL_UINT(3u, LR.sms_done);
    TEST_ASSERT_TRUE(LR.sms_ok);
    TEST_ASSERT_EQUAL_UINT(1u, F.esc);

    /* not registered: waits, then is dropped after the TTL */
    link_setup();
    CFG.sms_send_ttl_ms = 2000u;
    static const obda_modem_link_callbacks_t cb = {NULL, NULL, NULL, NULL, NULL, NULL, NULL, on_sms_sent};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_link_init(&LINK, &CFG, &CMDS, &cb));
    F.lte_ok = false;
    F.gsm_ok = false;
    obda_modem_link_start(&LINK, NOW);
    pump(300u);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_link_send_sms(&LINK, "99112233", "w", 1u, NOW));
    pump(2500u);
    TEST_ASSERT_EQUAL_UINT(1u, LR.sms_done);
    TEST_ASSERT_FALSE(LR.sms_ok);
    TEST_ASSERT_EQUAL_UINT(0u, count_cmd("AT+CMGS="));

    /* queued when the link stops: reported as failed */
    link_setup();
    start_online();
    F.cmgs_no_prompt = true;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_link_send_sms(&LINK, "99112233", "v", 1u, NOW));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_link_send_sms(&LINK, "99112233", "u", 1u, NOW));
    pump(100u);
    obda_modem_link_stop(&LINK, NOW);
    TEST_ASSERT_TRUE(run_until(OBDA_MODEM_OFF, 10000u));
    TEST_ASSERT_EQUAL_UINT(2u, LR.sms_done);
    TEST_ASSERT_FALSE(LR.sms_ok);
}

static void test_link_sms_send_between_mqtt(void)
{
    static const uint8_t payload[] = "{\"ok\":true}";
    link_setup();
    start_online();
    pump(500u);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_link_publish(&LINK, "v1/dev/dev-0001/result", payload, 11u, 1u));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_modem_link_send_sms(&LINK, "99112233", "1.R.STA.1.OK.v12.6.AAAA", 23u, NOW));
    pump(1000u);
    TEST_ASSERT_EQUAL_UINT(1u, LR.pub_done);
    TEST_ASSERT_TRUE(LR.pub_ok);
    TEST_ASSERT_EQUAL_UINT(11u, F.pub_payload_len);
    TEST_ASSERT_EQUAL_MEMORY(payload, F.pub_payload, 11u);
    TEST_ASSERT_EQUAL_UINT(1u, LR.sms_done);
    TEST_ASSERT_TRUE(LR.sms_ok);
    TEST_ASSERT_EQUAL_MEMORY("1.R.STA.1.OK.v12.6.AAAA", F.cmgs_text, 23u);
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_csq_maps_to_dbm);
    RUN_TEST(test_csq_unknown_signal);
    RUN_TEST(test_csq_rejects_malformed_lines);
    RUN_TEST(test_csq_null_arguments);
    RUN_TEST(test_reg_solicited_and_unsolicited);
    RUN_TEST(test_reg_rejects_malformed);
    RUN_TEST(test_reg_is_registered);
    RUN_TEST(test_cpin);
    RUN_TEST(test_cops);
    RUN_TEST(test_cmgr_header);
    RUN_TEST(test_cmgl_header);
    RUN_TEST(test_cmti);
    RUN_TEST(test_redact_hides_identifiers);
    RUN_TEST(test_redact_bounds);
    RUN_TEST(test_ri_decide);
    RUN_TEST(test_backoff);
    RUN_TEST(test_fmt);
    RUN_TEST(test_a7670_table_is_mutual_tls);
    RUN_TEST(test_at_simple_command);
    RUN_TEST(test_at_error_codes);
    RUN_TEST(test_at_rejects_bad_requests);
    RUN_TEST(test_at_timeout_with_wraparound);
    RUN_TEST(test_at_urc_vs_solicited);
    RUN_TEST(test_at_drops_echo);
    RUN_TEST(test_at_sms_text_cannot_fake_codes);
    RUN_TEST(test_at_cmgl_multiple_bodies);
    RUN_TEST(test_at_prompt_payload);
    RUN_TEST(test_at_raw_block);
    RUN_TEST(test_at_overlong_line_dropped);
    RUN_TEST(test_at_late_sms_after_timeout_is_drained);
    RUN_TEST(test_at_trace_is_redacted);
    RUN_TEST(test_link_config_validation);
    RUN_TEST(test_link_happy_path_lte);
    RUN_TEST(test_link_gsm_fallback_and_lte_return);
    RUN_TEST(test_link_lte_probe_fails_back_to_gsm);
    RUN_TEST(test_link_lte_loss_hysteresis);
    RUN_TEST(test_link_no_network_backs_off_then_power_cycles);
    RUN_TEST(test_link_sim_pin_locks);
    RUN_TEST(test_link_silent_modem_power_cycles);
    RUN_TEST(test_link_mqtt_refused_then_recovers);
    RUN_TEST(test_link_pdp_error_retries);
    RUN_TEST(test_link_connection_lost);
    RUN_TEST(test_link_publish);
    RUN_TEST(test_link_mqtt_receive);
    RUN_TEST(test_link_sms_intake);
    RUN_TEST(test_link_ri_wake_and_calls);
    RUN_TEST(test_link_sim_removed);
    RUN_TEST(test_link_stop);
    RUN_TEST(test_sms_text_and_number_checks);
    RUN_TEST(test_link_sms_send);
    RUN_TEST(test_link_sms_send_errors);
    RUN_TEST(test_link_sms_send_between_mqtt);
    return UNITY_END();
}
