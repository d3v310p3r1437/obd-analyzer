/*
 * CAN executor for command plans (obda_cmd_plan.h): the pipeline's executor port
 * (obda_pipe_executor_t). SECURITY-REVIEW. CLAUDE.md rules 2, 4 and 7, SECURITY.md section 2.
 *
 * Runs exactly one plan, step by step, over the bus port (obda_can_bus.h):
 *   1. the plan is checked again (kind, step count, CAN ids, allowed action service, expect that
 *      starts with the positive response SID, delay <= 10 s, well-formed wake frame); a bad plan
 *      never touches the bus;
 *   2. bus->begin (device: bus mutex + TWAI normal mode; listen-only otherwise);
 *   3. the wake frame, only when the plan carries one (rule 4), then wake_settle_ms;
 *   4. per step: the request to the step's own tx id (ISO-TP single or multi-frame), at most
 *      max_per_sec requests per second over all runs (<= 10, SECURITY.md section 2); then the
 *      response from the step's own rx id within p2_ms. NRC 0x78 (response pending) extends the
 *      wait to p2_star_ms, at most max_pending times. A positive response must start with the
 *      step's `expect`; any other negative response, a timeout or an unexpected answer stops the
 *      plan at that step. Frames from any other id are ignored. The step's delay_ms follows;
 *   5. on a failure after a step that left an ECU outside the default session, the plan's own
 *      later "10 01" / "10 81" step for that ECU is still sent (best effort) so the ECU goes back
 *      to the default session where the plan says so; likewise the plan's own later 0x2F
 *      returnControlToECU for an output a 0x2F step of this run took over. Nothing else is ever
 *      added;
 *   6. bus->end.
 * Between steps (review 2026-12-24, finding C): before every step after the first the optional
 * may_continue port is asked (the device re-checks the vehicle with obda_il_continue); false stops
 * the plan there (ABORTED, with the cleanup of step 5). A body command (LOCK, UNLOCK, MIRROR_*)
 * plan stops once it has run OBDA_EXEC_BODY_PLAN_MAX_MS (TIME_LIMIT, cleanup as well), NRC 0x78
 * waits included.
 * The executor has no API that takes a raw frame or an arbitrary request: the bus is reached
 * only through a plan, and plans are built only from verified profile actions (rule 2, rule 7).
 *
 * Suppress-positive-response (UDS 0x10 / 0x31 with sub-function bit 7): no positive answer is
 * expected; the step succeeds when no negative response arrives within p2_ms.
 *
 * Plans of kind NONE (STATUS, LOCATE) never touch the bus: they go to the optional `report`
 * callback, or are answered UNSUPPORTED without one.
 *
 * Blocking: a run takes up to steps x (p2_star_ms x max_pending + delay). Not thread-safe; the
 * bus port serialises with other bus users.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_can.h"
#include "obda_can_bus.h"
#include "obda_cmd_pipeline.h"
#include "obda_cmd_plan.h"
#include "obda_err.h"
#include "obda_isotp.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OBDA_EXEC_RESP_MAX 256u /* longest response kept; a longer one fails the step */
#define OBDA_EXEC_NO_STEP 0xFFu
#define OBDA_EXEC_BODY_PLAN_MAX_MS 10000u /* whole body-command plan, owner decision 2026-12-24 */

/* All values are `unverified` defaults (bench check, docs/OWNER-ACTIONS.md). */
typedef struct {
    uint32_t p2_ms;          /* first answer after a request; default 200 (UDS P2 50 ms + gateway) */
    uint32_t p2_star_ms;     /* after NRC 0x78; default 5000 (UDS P2*) */
    uint8_t max_pending;     /* NRC 0x78 answers accepted per step; default 6 */
    uint32_t max_per_sec;    /* requests per second, 1..OBDA_CAN_MAX_REQUESTS_PER_SEC; default 10 */
    uint32_t wake_settle_ms; /* pause after the wake frame; default 200 */
    obda_isotp_config_t isotp;
} obda_exec_config_t;

void obda_exec_config_default(obda_exec_config_t *cfg);

typedef enum {
    OBDA_EXEC_OK = 0,
    OBDA_EXEC_NO_IO,        /* kind NONE: nothing to send (STATUS / LOCATE) */
    OBDA_EXEC_INVALID_PLAN, /* failed the re-check: nothing was sent */
    OBDA_EXEC_BUS_BUSY,     /* begin: another bus user (OBD polling) holds the bus */
    OBDA_EXEC_BUS_ERROR,    /* begin failed, or the port refused a frame */
    OBDA_EXEC_TIMEOUT,      /* no answer within p2 / p2* */
    OBDA_EXEC_NEGATIVE,     /* negative response (nrc in the report) */
    OBDA_EXEC_PENDING_LIMIT, /* more than max_pending NRC 0x78 */
    OBDA_EXEC_UNEXPECTED,   /* positive response that does not start with `expect` */
    OBDA_EXEC_TRANSPORT,    /* ISO-TP error (flow control, sequence, too long) */
    OBDA_EXEC_ABORTED,      /* may_continue said stop between two steps */
    OBDA_EXEC_TIME_LIMIT,   /* body-command plan over OBDA_EXEC_BODY_PLAN_MAX_MS */
} obda_exec_status_t;

/* Stable short name for logs ("OK", "NEGATIVE", ...). Never NULL. */
const char *obda_exec_status_name(obda_exec_status_t status);

typedef struct {
    obda_exec_status_t status;
    uint8_t failed_step;  /* index of the failed step, OBDA_EXEC_NO_STEP when none */
    uint8_t steps_done;   /* steps that succeeded */
    uint8_t nrc;          /* NEGATIVE: the negative response code, else 0 */
    obda_isotp_result_t transport; /* TRANSPORT / BUS_ERROR detail */
    bool woke;            /* the wake frame was sent */
    bool cleanup;         /* a default-session step of the plan was sent after the failure */
    uint16_t requests;    /* requests sent (wake frame and cleanup included) */
} obda_exec_report_t;

typedef struct {
    obda_can_bus_t bus;
    obda_exec_config_t cfg;
    obda_can_rate_t rate; /* kept across runs */
    /* Optional: answers STATUS / LOCATE (kind NONE plans). NULL = UNSUPPORTED. */
    void (*report)(void *user, const obda_pipe_exec_request_t *req, obda_pipe_exec_result_t *out);
    void *report_user;
    /* Optional: asked before each step after the first; false stops the plan (ABORTED). NULL = none. */
    bool (*may_continue)(void *user, const obda_cmd_plan_t *plan);
    void *guard_user;
    obda_exec_report_t last; /* report of the last run, for logs */
    uint8_t resp[OBDA_EXEC_RESP_MAX];
} obda_cmd_exec_t;

/* OBDA_ERR_INVALID_ARG for an incomplete bus port or a bad config (zero timeouts, rate 0 or > 10). */
obda_err_t obda_cmd_exec_init(obda_cmd_exec_t *ex, const obda_can_bus_t *bus, const obda_exec_config_t *cfg);

/* Runs one plan (see above). report may be NULL. */
obda_exec_status_t obda_cmd_exec_run(obda_cmd_exec_t *ex, const obda_cmd_plan_t *plan, obda_exec_report_t *report);

/*
 * The pipeline's executor port. Status mapping: OK -> OK; BUS_BUSY -> BUSY; anything else ->
 * ERROR (the precise reason stays in ex->last). Kind NONE -> report callback or UNSUPPORTED.
 */
void obda_cmd_exec_port(obda_cmd_exec_t *ex, obda_pipe_executor_t *out);

#ifdef __cplusplus
}
#endif
