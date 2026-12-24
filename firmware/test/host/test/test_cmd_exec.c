/*
 * CAN executor (obda_cmd_exec.h) and ISO-TP (obda_isotp.h) against a fake bus with a fake clock
 * and a scripted ECU. Ids and requests are made up; nothing here describes a real car.
 */
#include <stdio.h>
#include <string.h>

#include "obda_cmd_exec.h"
#include "unity.h"

/* ---- fake bus + ECU ---------------------------------------------------------------------- */

#define MAX_LOG 128u
#define MAX_Q 64u
#define MAX_RULES 8u
#define MAX_ANSWERS 4u

typedef struct {
    uint32_t delay_ms; /* after the request was complete */
    uint8_t data[300];
    size_t len;
} answer_t;

typedef struct {
    uint8_t req[64];
    size_t req_len;
    answer_t answers[MAX_ANSWERS];
    size_t n_answers;
    size_t hits;
} rule_t;

typedef struct {
    uint32_t t;
    obda_can_frame_t f;
} queued_t;

typedef struct {
    uint32_t now;
    bool busy;     /* begin -> RATE_LIMITED */
    bool begun;
    size_t begins, ends;
    bool fail_send;

    obda_can_frame_t log[MAX_LOG];
    uint32_t log_t[MAX_LOG];
    size_t n_log;

    queued_t q[MAX_Q];
    size_t n_q;

    /* ECU */
    uint32_t ecu_tx, ecu_rx; /* tester tx id = ECU listens; ECU answers on ecu_rx */
    bool ecu_ext;
    uint8_t ecu_bs;          /* block size the ECU asks for when we send multi-frame */
    uint8_t ecu_stmin;
    bool ecu_fc_overflow;
    uint8_t asm_buf[300];
    size_t asm_len, asm_total;
    uint8_t asm_sn;
    uint8_t asm_in_block;
    rule_t rules[MAX_RULES];
    size_t n_rules;
    uint8_t last_req[300];
    size_t last_req_len;
    size_t n_reqs;
    /* multi-frame answer waiting for our flow control */
    uint8_t pend[300];
    size_t pend_len;
    bool pend_wait_fc;
    uint8_t got_fc[3];
    size_t n_fc_from_tester;
} fake_bus_t;

static fake_bus_t B;

static void enqueue(uint32_t t, uint32_t id, bool ext, const uint8_t *d, uint8_t dlc)
{
    TEST_ASSERT_TRUE(B.n_q < MAX_Q);
    queued_t *e = &B.q[B.n_q++];
    memset(e, 0, sizeof *e);
    e->t = t;
    e->f.id = id;
    e->f.extended = ext;
    e->f.dlc = dlc;
    memcpy(e->f.data, d, dlc);
}

static void ecu_frame(uint32_t t, const uint8_t *bytes, size_t n)
{
    uint8_t d[8];
    memset(d, 0x55, sizeof d);
    memcpy(d, bytes, n);
    enqueue(t, B.ecu_rx, B.ecu_ext, d, 8u);
}

/* The ECU answers with a single frame, or a first frame and the rest after our flow control. */
static void ecu_answer(uint32_t t, const uint8_t *data, size_t len)
{
    uint8_t b[8];
    if (len <= 7u) {
        b[0] = (uint8_t)len;
        memcpy(b + 1, data, len);
        ecu_frame(t, b, len + 1u);
        return;
    }
    b[0] = (uint8_t)(0x10u | (len >> 8));
    b[1] = (uint8_t)(len & 0xFFu);
    memcpy(b + 2, data, 6u);
    ecu_frame(t, b, 8u);
    memcpy(B.pend, data, len);
    B.pend_len = len;
    B.pend_wait_fc = true;
}

static void ecu_release_cfs(uint32_t t)
{
    size_t off = 6u;
    uint8_t sn = 1u;
    uint8_t b[8];
    while (off < B.pend_len) {
        size_t n = B.pend_len - off < 7u ? B.pend_len - off : 7u;
        b[0] = (uint8_t)(0x20u | sn);
        memcpy(b + 1, B.pend + off, n);
        ecu_frame(t, b, n + 1u);
        off += n;
        sn = (uint8_t)((sn + 1u) & 0x0Fu);
        t++;
    }
    B.pend_wait_fc = false;
}

static void ecu_request_done(void)
{
    B.n_reqs++;
    memcpy(B.last_req, B.asm_buf, B.asm_total);
    B.last_req_len = B.asm_total;
    for (size_t i = 0; i < B.n_rules; i++) {
        rule_t *r = &B.rules[i];
        if (r->req_len == B.asm_total && memcmp(r->req, B.asm_buf, r->req_len) == 0) {
            r->hits++;
            for (size_t a = 0; a < r->n_answers; a++) {
                ecu_answer(B.now + r->answers[a].delay_ms, r->answers[a].data, r->answers[a].len);
            }
            return;
        }
    }
}

static void ecu_rx_frame(const obda_can_frame_t *f)
{
    if (f->id != B.ecu_tx || f->extended != B.ecu_ext) {
        return;
    }
    uint8_t pci = (uint8_t)(f->data[0] >> 4);
    if (pci == 0u) {
        B.asm_total = f->data[0] & 0x0Fu;
        memcpy(B.asm_buf, f->data + 1, B.asm_total);
        ecu_request_done();
    } else if (pci == 1u) {
        B.asm_total = ((size_t)(f->data[0] & 0x0Fu) << 8) | f->data[1];
        memcpy(B.asm_buf, f->data + 2, 6u);
        B.asm_len = 6u;
        B.asm_sn = 1u;
        B.asm_in_block = 0u;
        uint8_t fc[3] = {B.ecu_fc_overflow ? 0x32u : 0x30u, B.ecu_bs, B.ecu_stmin};
        ecu_frame(B.now + 1u, fc, 3u);
    } else if (pci == 2u) {
        TEST_ASSERT_EQUAL_UINT(B.asm_sn, f->data[0] & 0x0Fu);
        size_t n = B.asm_total - B.asm_len < 7u ? B.asm_total - B.asm_len : 7u;
        memcpy(B.asm_buf + B.asm_len, f->data + 1, n);
        B.asm_len += n;
        B.asm_sn = (uint8_t)((B.asm_sn + 1u) & 0x0Fu);
        if (B.asm_len >= B.asm_total) {
            ecu_request_done();
        } else if (B.ecu_bs > 0u && ++B.asm_in_block == B.ecu_bs) {
            B.asm_in_block = 0u;
            uint8_t fc[3] = {0x30u, B.ecu_bs, B.ecu_stmin};
            ecu_frame(B.now + 1u, fc, 3u);
        }
    } else if (pci == 3u) {
        memcpy(B.got_fc, f->data, 3u);
        B.n_fc_from_tester++;
        if (B.pend_wait_fc && (f->data[0] & 0x0Fu) == 0u) {
            ecu_release_cfs(B.now + 1u);
        } else {
            B.pend_wait_fc = false;
        }
    }
}

static obda_err_t bus_begin(void *u)
{
    (void)u;
    if (B.busy) {
        return OBDA_ERR_RATE_LIMITED;
    }
    TEST_ASSERT_FALSE(B.begun);
    B.begun = true;
    B.begins++;
    return OBDA_OK;
}

static void bus_end(void *u)
{
    (void)u;
    TEST_ASSERT_TRUE(B.begun);
    B.begun = false;
    B.ends++;
}

static obda_err_t bus_send(void *u, const obda_can_frame_t *f)
{
    (void)u;
    TEST_ASSERT_TRUE(B.begun); /* nothing is sent outside begin/end */
    if (B.fail_send) {
        return OBDA_ERR_RATE_LIMITED;
    }
    TEST_ASSERT_TRUE(B.n_log < MAX_LOG);
    B.log[B.n_log] = *f;
    B.log_t[B.n_log++] = B.now;
    ecu_rx_frame(f);
    return OBDA_OK;
}

static obda_err_t bus_recv(void *u, obda_can_frame_t *f, uint32_t timeout_ms)
{
    (void)u;
    size_t best = MAX_Q;
    for (size_t i = 0; i < B.n_q; i++) {
        if ((int32_t)(B.q[i].t - (B.now + timeout_ms)) <= 0 &&
            (best == MAX_Q || (int32_t)(B.q[i].t - B.q[best].t) < 0)) {
            best = i;
        }
    }
    if (best == MAX_Q) {
        B.now += timeout_ms;
        return OBDA_ERR_NOT_FOUND;
    }
    if ((int32_t)(B.q[best].t - B.now) > 0) {
        B.now = B.q[best].t;
    }
    *f = B.q[best].f;
    memmove(&B.q[best], &B.q[best + 1u], (B.n_q - best - 1u) * sizeof B.q[0]);
    B.n_q--;
    return OBDA_OK;
}

static uint32_t bus_now(void *u)
{
    (void)u;
    return B.now;
}

static void bus_sleep(void *u, uint32_t ms)
{
    (void)u;
    B.now += ms;
}

static const obda_can_bus_t BUS = {NULL, bus_begin, bus_end, bus_send, bus_recv, bus_now, bus_sleep};

static void hex(const char *s, uint8_t *out, size_t *len)
{
    size_t n = 0;
    for (const char *p = s; p[0] != '\0' && p[1] != '\0'; p += 2) {
        unsigned v;
        TEST_ASSERT_EQUAL_INT(1, sscanf(p, "%2x", &v));
        out[n++] = (uint8_t)v;
    }
    *len = n;
}

static rule_t *rule(const char *req)
{
    TEST_ASSERT_TRUE(B.n_rules < MAX_RULES);
    rule_t *r = &B.rules[B.n_rules++];
    memset(r, 0, sizeof *r);
    hex(req, r->req, &r->req_len);
    return r;
}

static void answer(rule_t *r, uint32_t delay_ms, const char *resp)
{
    TEST_ASSERT_TRUE(r->n_answers < MAX_ANSWERS);
    answer_t *a = &r->answers[r->n_answers++];
    a->delay_ms = delay_ms;
    hex(resp, a->data, &a->len);
}

static obda_cmd_exec_t EX;
static obda_exec_config_t CFG;

/* Request/expect storage for plans (plans point at it, like at a compiled profile). */
static uint8_t REQ[OBDA_PLAN_MAX_STEPS][64];
static uint8_t EXP[OBDA_PLAN_MAX_STEPS][64];

static void setup(void)
{
    memset(&B, 0, sizeof B);
    B.now = 0xFFFFFF00u; /* clock wrap during the run */
    B.ecu_tx = 0x750u;
    B.ecu_rx = 0x758u;
    obda_exec_config_default(&CFG);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_cmd_exec_init(&EX, &BUS, &CFG));
}

static void plan_init(obda_cmd_plan_t *p)
{
    memset(p, 0, sizeof *p);
    p->kind = OBDA_PLAN_CAN_STEPS;
    p->cmd = OBDA_CMD_LOCK;
}

static void plan_step(obda_cmd_plan_t *p, uint32_t tx, uint32_t rx, bool ext, const char *req, const char *exp,
                      uint16_t delay)
{
    uint8_t i = p->step_count++;
    size_t n;
    hex(req, REQ[i], &n);
    p->steps[i].request = REQ[i];
    p->steps[i].request_len = (uint8_t)n;
    hex(exp, EXP[i], &n);
    p->steps[i].expect = EXP[i];
    p->steps[i].expect_len = (uint8_t)n;
    p->steps[i].tx = tx;
    p->steps[i].rx = rx;
    p->steps[i].extended = ext;
    p->steps[i].delay_ms = delay;
}

static size_t frames_to(uint32_t id)
{
    size_t n = 0;
    for (size_t i = 0; i < B.n_log; i++) {
        if (B.log[i].id == id) {
            n++;
        }
    }
    return n;
}

void setUp(void) {}
void tearDown(void) {}

/* ---- tests ------------------------------------------------------------------------------- */

static void test_single_frame_step(void)
{
    setup();
    answer(rule("2F0101030001"), 20u, "6F01010300");
    obda_cmd_plan_t p;
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "2F0101030001", "6F010103", 0u);
    obda_exec_report_t rep;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_OK, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_EQUAL_UINT(1u, rep.steps_done);
    TEST_ASSERT_EQUAL_UINT(OBDA_EXEC_NO_STEP, rep.failed_step);
    TEST_ASSERT_EQUAL_UINT(1u, rep.requests);
    TEST_ASSERT_FALSE(rep.woke);
    TEST_ASSERT_EQUAL_UINT(1u, B.n_log);
    /* single frame, DLC 8, padded */
    static const uint8_t sf[8] = {0x06, 0x2F, 0x01, 0x01, 0x03, 0x00, 0x01, 0xAA};
    TEST_ASSERT_EQUAL_UINT32(0x750u, B.log[0].id);
    TEST_ASSERT_FALSE(B.log[0].extended);
    TEST_ASSERT_EQUAL_UINT(8u, B.log[0].dlc);
    TEST_ASSERT_EQUAL_MEMORY(sf, B.log[0].data, 8u);
    TEST_ASSERT_EQUAL_UINT(1u, B.begins);
    TEST_ASSERT_EQUAL_UINT(1u, B.ends);
}

static void test_multi_frame_request_and_response_29bit(void)
{
    setup();
    B.ecu_tx = 0x18DA40F1u;
    B.ecu_rx = 0x18DAF140u;
    B.ecu_ext = true;
    B.ecu_bs = 2u;
    B.ecu_stmin = 5u;
    /* 23-byte request (FF + 3 CF, a second flow control after 2), 18-byte answer */
    answer(rule("31010A01112233445566778899AABBCCDDEEFF00112233"), 10u, "71010A01000102030405060708090A0B0C0D");
    obda_cmd_plan_t p;
    plan_init(&p);
    plan_step(&p, 0x18DA40F1u, 0x18DAF140u, true, "31010A01112233445566778899AABBCCDDEEFF00112233", "71010A01", 0u);
    obda_exec_report_t rep;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_OK, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_EQUAL_UINT(1u, B.n_reqs);
    TEST_ASSERT_EQUAL_UINT(23u, B.last_req_len);
    /* FF + CF1 + CF2 (block) + CF3 + our flow control for the answer = 5 frames, all on tx, 29-bit */
    TEST_ASSERT_EQUAL_UINT(5u, B.n_log);
    for (size_t i = 0; i < B.n_log; i++) {
        TEST_ASSERT_EQUAL_UINT32(0x18DA40F1u, B.log[i].id);
        TEST_ASSERT_TRUE(B.log[i].extended);
    }
    TEST_ASSERT_EQUAL_HEX8(0x10, B.log[0].data[0]);
    TEST_ASSERT_EQUAL_HEX8(23, B.log[0].data[1]);
    TEST_ASSERT_EQUAL_HEX8(0x21, B.log[1].data[0]);
    TEST_ASSERT_EQUAL_HEX8(0x22, B.log[2].data[0]);
    TEST_ASSERT_EQUAL_HEX8(0x23, B.log[3].data[0]);
    TEST_ASSERT_TRUE(B.log_t[2] - B.log_t[1] >= 5u); /* STmin kept */
    TEST_ASSERT_EQUAL_UINT(1u, B.n_fc_from_tester);
    TEST_ASSERT_EQUAL_HEX8(0x30, B.got_fc[0]);
}

static void test_timeout(void)
{
    setup();
    obda_cmd_plan_t p;
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "2F0101030001", "6F", 0u);
    plan_step(&p, 0x750u, 0x758u, false, "2F0102030001", "6F", 0u);
    uint32_t t0 = B.now;
    obda_exec_report_t rep;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_TIMEOUT, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_EQUAL_UINT(0u, rep.failed_step);
    TEST_ASSERT_EQUAL_UINT(0u, rep.steps_done);
    TEST_ASSERT_EQUAL_UINT(1u, B.n_log); /* the second step never ran */
    TEST_ASSERT_EQUAL_UINT32(CFG.p2_ms, B.now - t0);
    TEST_ASSERT_EQUAL_UINT(1u, B.ends);
}

static void test_response_pending_then_positive(void)
{
    setup();
    rule_t *r = rule("3101AB1200");
    answer(r, 30u, "7F3178");
    answer(r, 3000u, "7F3178"); /* 2970 ms after the first 0x78: inside p2* */
    answer(r, 6000u, "7101AB1201");
    obda_cmd_plan_t p;
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "3101AB1200", "7101AB12", 0u);
    obda_exec_report_t rep;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_OK, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_EQUAL_UINT(1u, rep.steps_done);

    /* too many 0x78: stops */
    setup();
    CFG.max_pending = 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_cmd_exec_init(&EX, &BUS, &CFG));
    r = rule("3101AB1200");
    answer(r, 30u, "7F3178");
    answer(r, 60u, "7F3178");
    answer(r, 90u, "7101AB12");
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_PENDING_LIMIT, obda_cmd_exec_run(&EX, &p, &rep));

    /* 0x78 and then nothing within p2*: timeout */
    setup();
    answer(rule("3101AB1200"), 30u, "7F3178");
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_TIMEOUT, obda_cmd_exec_run(&EX, &p, &rep));
}

static void test_negative_response_stops_plan(void)
{
    setup();
    answer(rule("2F0101030001"), 10u, "6F010103");
    answer(rule("2F0102030001"), 10u, "7F2F31");
    answer(rule("2F0103030001"), 10u, "6F010303");
    obda_cmd_plan_t p;
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "2F0101030001", "6F010103", 50u);
    plan_step(&p, 0x750u, 0x758u, false, "2F0102030001", "6F010203", 0u);
    plan_step(&p, 0x750u, 0x758u, false, "2F0103030001", "6F010303", 0u);
    obda_exec_report_t rep;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_NEGATIVE, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_EQUAL_UINT(1u, rep.failed_step);
    TEST_ASSERT_EQUAL_UINT(1u, rep.steps_done);
    TEST_ASSERT_EQUAL_HEX8(0x31, rep.nrc);
    TEST_ASSERT_EQUAL_UINT(2u, B.n_reqs);
    TEST_ASSERT_FALSE(rep.cleanup);
    TEST_ASSERT_EQUAL_STRING("NEGATIVE", obda_exec_status_name(EX.last.status));
}

static void test_unexpected_positive_response(void)
{
    setup();
    answer(rule("2F0101030001"), 10u, "6F010199");
    obda_cmd_plan_t p;
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "2F0101030001", "6F010103", 0u);
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_UNEXPECTED, obda_cmd_exec_run(&EX, &p, NULL));
}

static void test_wrong_id_and_other_service_ignored(void)
{
    setup();
    answer(rule("2F0101030001"), 50u, "6F010103");
    /* before the real answer: same bytes from another ECU id (11-bit and 29-bit), a 29-bit frame
     * with the right numeric id, and an answer to another service on the right id */
    uint8_t fake[8] = {0x04, 0x6F, 0x01, 0x01, 0x03, 0, 0, 0};
    enqueue(B.now + 5u, 0x759u, false, fake, 8u);
    enqueue(B.now + 6u, 0x758u, true, fake, 8u);
    uint8_t other[8] = {0x03, 0x7F, 0x22, 0x31, 0, 0, 0, 0};
    enqueue(B.now + 7u, 0x758u, false, other, 8u);
    uint8_t stray_cf[8] = {0x21, 1, 2, 3, 4, 5, 6, 7};
    enqueue(B.now + 8u, 0x758u, false, stray_cf, 8u);
    obda_cmd_plan_t p;
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "2F0101030001", "6F010103", 0u);
    obda_exec_report_t rep;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_OK, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_EQUAL_UINT(0u, B.n_q);
    TEST_ASSERT_EQUAL_UINT(1u, B.n_log); /* nothing was answered */

    /* a wrong-id "answer" alone is never taken: timeout */
    setup();
    enqueue(B.now + 5u, 0x759u, false, fake, 8u);
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_TIMEOUT, obda_cmd_exec_run(&EX, &p, NULL));
}

static void test_rate_limit_across_steps_and_runs(void)
{
    setup();
    for (int i = 0; i < 4; i++) {
        char req[16];
        char exp[16];
        snprintf(req, sizeof req, "2F01%02X0300", i);
        snprintf(exp, sizeof exp, "6F01%02X03", i);
        answer(rule(req), 1u, exp);
    }
    obda_cmd_plan_t p;
    plan_init(&p);
    for (int i = 0; i < 4; i++) {
        char req[16];
        char exp[16];
        snprintf(req, sizeof req, "2F01%02X0300", i);
        snprintf(exp, sizeof exp, "6F01%02X03", i);
        plan_step(&p, 0x750u, 0x758u, false, req, exp, 0u);
    }
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_OK, obda_cmd_exec_run(&EX, &p, NULL));
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_OK, obda_cmd_exec_run(&EX, &p, NULL));
    TEST_ASSERT_EQUAL_UINT(8u, B.n_log);
    for (size_t i = 1; i < B.n_log; i++) {
        TEST_ASSERT_TRUE(B.log_t[i] - B.log_t[i - 1u] >= 100u); /* <= 10 requests per second */
    }

    /* a slower configured rate */
    setup();
    CFG.max_per_sec = 4u;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_cmd_exec_init(&EX, &BUS, &CFG));
    for (int i = 0; i < 4; i++) {
        char req[16];
        char exp[16];
        snprintf(req, sizeof req, "2F01%02X0300", i);
        snprintf(exp, sizeof exp, "6F01%02X03", i);
        answer(rule(req), 1u, exp);
    }
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_OK, obda_cmd_exec_run(&EX, &p, NULL));
    for (size_t i = 1; i < B.n_log; i++) {
        TEST_ASSERT_TRUE(B.log_t[i] - B.log_t[i - 1u] >= 250u);
    }
    CFG.max_per_sec = 11u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_cmd_exec_init(&EX, &BUS, &CFG));
}

static void test_wake_only_when_planned(void)
{
    setup();
    answer(rule("2F0101030001"), 10u, "6F010103");
    obda_cmd_plan_t p;
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "2F0101030001", "6F010103", 0u);
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_OK, obda_cmd_exec_run(&EX, &p, NULL));
    TEST_ASSERT_EQUAL_UINT(0u, frames_to(0x5A0u));

    setup();
    answer(rule("2F0101030001"), 10u, "6F010103");
    p.has_wake = true;
    p.wake.id = 0x5A0u;
    p.wake.dlc = 2u;
    p.wake.data[0] = 0x01;
    p.wake.data[1] = 0x02;
    obda_exec_report_t rep;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_OK, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_TRUE(rep.woke);
    TEST_ASSERT_EQUAL_UINT(2u, B.n_log);
    TEST_ASSERT_EQUAL_UINT32(0x5A0u, B.log[0].id);
    TEST_ASSERT_EQUAL_UINT(2u, B.log[0].dlc); /* sent exactly as the profile has it */
    TEST_ASSERT_TRUE(B.log_t[1] - B.log_t[0] >= CFG.wake_settle_ms);
}

static void test_session_cleanup_after_failure(void)
{
    setup();
    answer(rule("1003"), 10u, "500300320190");
    answer(rule("2F0101030001"), 10u, "7F2F22");
    answer(rule("1001"), 10u, "500100320190");
    obda_cmd_plan_t p;
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "1003", "5003", 0u);
    plan_step(&p, 0x750u, 0x758u, false, "2F0101030001", "6F010103", 0u);
    plan_step(&p, 0x750u, 0x758u, false, "1001", "5001", 0u);
    obda_exec_report_t rep;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_NEGATIVE, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_EQUAL_UINT(1u, rep.failed_step);
    TEST_ASSERT_EQUAL_HEX8(0x22, rep.nrc);
    TEST_ASSERT_TRUE(rep.cleanup);
    TEST_ASSERT_EQUAL_UINT(3u, B.n_reqs);
    TEST_ASSERT_EQUAL_UINT(2u, B.last_req_len);
    TEST_ASSERT_EQUAL_HEX8(0x10, B.last_req[0]);
    TEST_ASSERT_EQUAL_HEX8(0x01, B.last_req[1]);

    /* no default-session step in the plan: nothing is added */
    setup();
    answer(rule("1003"), 10u, "500300320190");
    answer(rule("2F0101030001"), 10u, "7F2F22");
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "1003", "5003", 0u);
    plan_step(&p, 0x750u, 0x758u, false, "2F0101030001", "6F010103", 0u);
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_NEGATIVE, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_FALSE(rep.cleanup);
    TEST_ASSERT_EQUAL_UINT(2u, B.n_reqs);
}

/* An output a 0x2F step took over is handed back (the plan's own returnControlToECU) after a
 * failure, and after a stop between steps; review 2026-12-24 (F). */
static void test_io_control_given_back_after_failure(void)
{
    setup();
    answer(rule("1003"), 10u, "500300320190");
    answer(rule("2F0101030001"), 10u, "7F2F22");
    answer(rule("2F010100"), 10u, "6F010100");
    obda_cmd_plan_t p;
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "1003", "5003", 0u);
    plan_step(&p, 0x750u, 0x758u, false, "2F0101030001", "6F010103", 0u);
    plan_step(&p, 0x750u, 0x758u, false, "2F010100", "6F0101", 0u);
    obda_exec_report_t rep;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_NEGATIVE, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_TRUE(rep.cleanup);
    TEST_ASSERT_EQUAL_UINT(3u, B.n_reqs);
    TEST_ASSERT_EQUAL_UINT(4u, B.last_req_len);
    TEST_ASSERT_EQUAL_HEX8(0x2F, B.last_req[0]);
    TEST_ASSERT_EQUAL_HEX8(0x00, B.last_req[3]);
    /* another DID's give-back is not sent for this one */
    setup();
    answer(rule("2F0101030001"), 10u, "7F2F22");
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "2F0101030001", "6F010103", 0u);
    plan_step(&p, 0x750u, 0x758u, false, "2F020200", "6F0202", 0u);
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_NEGATIVE, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_FALSE(rep.cleanup);
    TEST_ASSERT_EQUAL_UINT(1u, B.n_reqs);
}

static int g_guard_calls;
static int g_guard_stop_at; /* call number that says stop (1-based); 0 = never */
static obda_cmd_id_t g_guard_cmd;

static bool guard(void *user, const obda_cmd_plan_t *plan)
{
    (void)user;
    g_guard_cmd = plan->cmd;
    g_guard_calls++;
    return g_guard_stop_at == 0 || g_guard_calls < g_guard_stop_at;
}

/* Finding C: the vehicle is re-checked before every step after the first; a stop gives back
 * what the run took over and sends nothing else. */
static void test_guard_between_steps(void)
{
    setup();
    EX.may_continue = guard;
    g_guard_calls = 0;
    g_guard_stop_at = 0;
    answer(rule("2F0101030001"), 10u, "6F01010300");
    answer(rule("2F010100"), 10u, "6F010100");
    obda_cmd_plan_t p;
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "2F0101030001", "6F010103", 0u);
    plan_step(&p, 0x750u, 0x758u, false, "2F010100", "6F0101", 0u);
    obda_exec_report_t rep;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_OK, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_EQUAL_INT(1, g_guard_calls); /* not before the first step: the gate just ran */
    TEST_ASSERT_EQUAL_INT(OBDA_CMD_LOCK, g_guard_cmd);

    /* stop before step 1: the takeover of step 0 is still handed back */
    setup();
    EX.may_continue = guard;
    g_guard_calls = 0;
    g_guard_stop_at = 1;
    answer(rule("2F0101030001"), 10u, "6F01010300");
    answer(rule("2F010100"), 10u, "6F010100");
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_ABORTED, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_EQUAL_UINT(1u, rep.failed_step);
    TEST_ASSERT_EQUAL_UINT(1u, rep.steps_done);
    TEST_ASSERT_TRUE(rep.cleanup);
    TEST_ASSERT_EQUAL_UINT(2u, B.n_reqs);
    TEST_ASSERT_EQUAL_HEX8(0x00, B.last_req[3]);
    TEST_ASSERT_EQUAL_STRING("ABORTED", obda_exec_status_name(OBDA_EXEC_ABORTED));

    /* stop with nothing taken over: nothing else is sent */
    setup();
    EX.may_continue = guard;
    g_guard_calls = 0;
    g_guard_stop_at = 1;
    answer(rule("1003"), 10u, "500300320190");
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "1003", "5003", 0u);
    plan_step(&p, 0x750u, 0x758u, false, "3B0101", "7B01", 0u);
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_ABORTED, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_FALSE(rep.cleanup);
    TEST_ASSERT_EQUAL_UINT(1u, B.n_reqs);
}

/* Owner decision 2026-12-24: a body-command plan stops after OBDA_EXEC_BODY_PLAN_MAX_MS. */
static void test_body_plan_time_limit(void)
{
    setup();
    answer(rule("3B0101"), 10u, "7B01");
    answer(rule("3B0102"), 10u, "7B01");
    answer(rule("3B0103"), 10u, "7B01");
    obda_cmd_plan_t p;
    plan_init(&p); /* LOCK */
    plan_step(&p, 0x750u, 0x758u, false, "3B0101", "7B01", 5000u);
    plan_step(&p, 0x750u, 0x758u, false, "3B0102", "7B01", 5000u);
    plan_step(&p, 0x750u, 0x758u, false, "3B0103", "7B01", 0u);
    obda_exec_report_t rep;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_TIME_LIMIT, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_EQUAL_UINT(2u, rep.failed_step);
    TEST_ASSERT_EQUAL_UINT(2u, B.n_reqs);
    TEST_ASSERT_EQUAL_STRING("TIME_LIMIT", obda_exec_status_name(OBDA_EXEC_TIME_LIMIT));
    /* the same steps for an engine command are not body-limited */
    setup();
    answer(rule("3B0101"), 10u, "7B01");
    answer(rule("3B0102"), 10u, "7B01");
    answer(rule("3B0103"), 10u, "7B01");
    p.cmd = OBDA_CMD_ENGINE_START;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_OK, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_EQUAL_UINT(3u, B.n_reqs);
    /* response-pending waits count: they are cut at the limit */
    setup();
    CFG.p2_star_ms = 6000u;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_cmd_exec_init(&EX, &BUS, &CFG));
    rule_t *slow = rule("3B0101");
    answer(slow, 10u, "7F3B78");
    answer(slow, 5000u, "7F3B78");
    answer(slow, 9500u, "7F3B78");
    answer(slow, 14000u, "7B01");
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "3B0101", "7B01", 0u);
    uint32_t t0 = B.now;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_TIME_LIMIT, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_TRUE(B.now - t0 <= OBDA_EXEC_BODY_PLAN_MAX_MS + 50u);
}

static void test_suppress_positive_response(void)
{
    setup();
    obda_cmd_plan_t p;
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "1081", "5001", 0u);
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_OK, obda_cmd_exec_run(&EX, &p, NULL));

    setup();
    answer(rule("1081"), 10u, "7F1022");
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_NEGATIVE, obda_cmd_exec_run(&EX, &p, NULL));
}

static void test_invalid_plans_never_touch_the_bus(void)
{
    obda_cmd_plan_t p;
    setup();
    plan_init(&p);
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_INVALID_PLAN, obda_cmd_exec_run(&EX, &p, NULL)); /* no steps */
    plan_step(&p, 0x750u, 0x758u, false, "1102", "5102", 0u); /* ECU reset: not an action service */
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_INVALID_PLAN, obda_cmd_exec_run(&EX, &p, NULL));
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "1002", "5002", 0u); /* programming session */
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_INVALID_PLAN, obda_cmd_exec_run(&EX, &p, NULL));
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "2F0101030001", "7F", 0u); /* expect is not the positive SID */
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_INVALID_PLAN, obda_cmd_exec_run(&EX, &p, NULL));
    plan_init(&p);
    plan_step(&p, 0x800u, 0x758u, false, "2F0101030001", "6F", 0u); /* 11-bit id out of range */
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_INVALID_PLAN, obda_cmd_exec_run(&EX, &p, NULL));
    plan_init(&p);
    plan_step(&p, 0x750u, 0x750u, false, "2F0101030001", "6F", 0u); /* tx == rx */
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_INVALID_PLAN, obda_cmd_exec_run(&EX, &p, NULL));
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "2F0101030001", "6F", 10001u); /* delay > 10 s */
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_INVALID_PLAN, obda_cmd_exec_run(&EX, &p, NULL));
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "2F0101030001", "6F", 0u);
    p.has_wake = true;
    p.wake.id = 0x5A0u;
    p.wake.dlc = 0u; /* malformed wake frame */
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_INVALID_PLAN, obda_cmd_exec_run(&EX, &p, NULL));
    p.has_wake = false;
    p.step_count = OBDA_PLAN_MAX_STEPS + 1u;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_INVALID_PLAN, obda_cmd_exec_run(&EX, &p, NULL));
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_INVALID_PLAN, obda_cmd_exec_run(&EX, NULL, NULL));
    TEST_ASSERT_EQUAL_UINT(0u, B.begins);
    TEST_ASSERT_EQUAL_UINT(0u, B.n_log);
}

static void test_bus_busy_and_errors(void)
{
    setup();
    obda_cmd_plan_t p;
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "2F0101030001", "6F010103", 0u);
    B.busy = true;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_BUS_BUSY, obda_cmd_exec_run(&EX, &p, NULL));
    TEST_ASSERT_EQUAL_UINT(0u, B.ends);
    B.busy = false;
    B.fail_send = true;
    obda_exec_report_t rep;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_BUS_ERROR, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_EQUAL_INT(OBDA_ISOTP_BUS, rep.transport);
    TEST_ASSERT_EQUAL_UINT(1u, B.ends);
}

static void test_isotp_flow_control_overflow_and_long_answer(void)
{
    setup();
    B.ecu_fc_overflow = true;
    obda_cmd_plan_t p;
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "31010A0111223344556677", "7101", 0u);
    obda_exec_report_t rep;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_TRANSPORT, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_EQUAL_INT(OBDA_ISOTP_FC_OVERFLOW, rep.transport);
    TEST_ASSERT_EQUAL_UINT(1u, B.n_log); /* only the first frame */

    /* an answer longer than OBDA_EXEC_RESP_MAX: we send overflow, the step fails */
    setup();
    char big[2 * 300 + 1];
    big[0] = '7';
    big[1] = '1';
    for (size_t i = 2; i < 600; i++) {
        big[i] = '0';
    }
    big[600] = '\0';
    answer(rule("31010A01"), 10u, big);
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "31010A01", "71", 0u);
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_TRANSPORT, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_EQUAL_INT(OBDA_ISOTP_TOO_LONG, rep.transport);
    TEST_ASSERT_EQUAL_HEX8(0x32, B.got_fc[0]);
}

static void test_isotp_bad_sequence(void)
{
    setup();
    uint8_t ff[8] = {0x10, 0x0A, 0x71, 0x01, 0xFF, 0x00, 0x00, 0x00};
    uint8_t cf_bad[8] = {0x22, 0x00, 0x00, 0x00, 0x00, 0x55, 0x55, 0x55};
    enqueue(B.now + 5u, 0x758u, false, ff, 8u);
    enqueue(B.now + 6u, 0x758u, false, cf_bad, 8u);
    obda_cmd_plan_t p;
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "31010A01", "7101", 0u);
    obda_exec_report_t rep;
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_TRANSPORT, obda_cmd_exec_run(&EX, &p, &rep));
    TEST_ASSERT_EQUAL_INT(OBDA_ISOTP_SEQUENCE, rep.transport);
}

/* ---- pipeline port ---- */

static void status_report(void *user, const obda_pipe_exec_request_t *req, obda_pipe_exec_result_t *out)
{
    (void)user;
    (void)req;
    out->status = OBDA_SMS_STATUS_OK;
    snprintf(out->data, sizeof out->data, "v12.6,L1,E0");
}

static void test_pipeline_port(void)
{
    setup();
    obda_pipe_executor_t port;
    obda_cmd_exec_port(&EX, &port);
    TEST_ASSERT_EQUAL_PTR(&EX, port.user);

    obda_cmd_plan_t p;
    plan_init(&p);
    plan_step(&p, 0x750u, 0x758u, false, "2F0101030001", "6F010103", 0u);
    answer(rule("2F0101030001"), 10u, "6F010103");
    obda_pipe_exec_request_t req = {obda_cmd_get(OBDA_CMD_LOCK), &p, OBDA_PIPE_CH_MQTT};
    obda_pipe_exec_result_t out;
    port.execute(port.user, &req, &out);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_OK, out.status);

    B.busy = true;
    port.execute(port.user, &req, &out);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_BUSY, out.status);
    B.busy = false;

    B.rules[0].n_answers = 0u; /* the ECU goes quiet */
    port.execute(port.user, &req, &out);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_ERROR, out.status);
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_TIMEOUT, EX.last.status);

    /* a plan built for another command is refused */
    obda_pipe_exec_request_t wrong = {obda_cmd_get(OBDA_CMD_UNLOCK), &p, OBDA_PIPE_CH_MQTT};
    size_t before = B.n_log;
    port.execute(port.user, &wrong, &out);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_ERROR, out.status);
    TEST_ASSERT_EQUAL_UINT(before, B.n_log);

    /* STATUS: no bus I/O; UNSUPPORTED without a report callback, the callback's data with one */
    obda_cmd_plan_t none;
    memset(&none, 0, sizeof none);
    none.kind = OBDA_PLAN_NONE;
    none.cmd = OBDA_CMD_STATUS;
    obda_pipe_exec_request_t st = {obda_cmd_get(OBDA_CMD_STATUS), &none, OBDA_PIPE_CH_SMS};
    port.execute(port.user, &st, &out);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_UNSUPPORTED, out.status);
    EX.report = status_report;
    port.execute(port.user, &st, &out);
    TEST_ASSERT_EQUAL_INT(OBDA_SMS_STATUS_OK, out.status);
    TEST_ASSERT_EQUAL_STRING("v12.6,L1,E0", out.data);
    TEST_ASSERT_EQUAL_UINT(before, B.n_log);
    TEST_ASSERT_EQUAL_INT(OBDA_EXEC_NO_IO, obda_cmd_exec_run(&EX, &none, NULL));
}

static void test_init_validation(void)
{
    obda_cmd_exec_t ex;
    obda_exec_config_t c;
    obda_exec_config_default(&c);
    obda_can_bus_t bus = BUS;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_cmd_exec_init(NULL, &bus, &c));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_cmd_exec_init(&ex, NULL, &c));
    bus.send = NULL;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_cmd_exec_init(&ex, &bus, &c));
    bus = BUS;
    c.p2_ms = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_cmd_exec_init(&ex, &bus, &c));
    obda_exec_config_default(&c);
    c.max_per_sec = 0u;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_cmd_exec_init(&ex, &bus, &c));
    obda_exec_config_default(&c);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_cmd_exec_init(&ex, &bus, &c));
    TEST_ASSERT_EQUAL_STRING("TIMEOUT", obda_exec_status_name(OBDA_EXEC_TIMEOUT));
    TEST_ASSERT_EQUAL_STRING("?", obda_exec_status_name((obda_exec_status_t)99));
    TEST_ASSERT_EQUAL_STRING("SEQUENCE", obda_isotp_result_name(OBDA_ISOTP_SEQUENCE));
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_single_frame_step);
    RUN_TEST(test_multi_frame_request_and_response_29bit);
    RUN_TEST(test_timeout);
    RUN_TEST(test_response_pending_then_positive);
    RUN_TEST(test_negative_response_stops_plan);
    RUN_TEST(test_unexpected_positive_response);
    RUN_TEST(test_wrong_id_and_other_service_ignored);
    RUN_TEST(test_rate_limit_across_steps_and_runs);
    RUN_TEST(test_wake_only_when_planned);
    RUN_TEST(test_session_cleanup_after_failure);
    RUN_TEST(test_suppress_positive_response);
    RUN_TEST(test_invalid_plans_never_touch_the_bus);
    RUN_TEST(test_bus_busy_and_errors);
    RUN_TEST(test_isotp_flow_control_overflow_and_long_answer);
    RUN_TEST(test_isotp_bad_sequence);
    RUN_TEST(test_io_control_given_back_after_failure);
    RUN_TEST(test_guard_between_steps);
    RUN_TEST(test_body_plan_time_limit);
    RUN_TEST(test_pipeline_port);
    RUN_TEST(test_init_validation);
    return UNITY_END();
}
