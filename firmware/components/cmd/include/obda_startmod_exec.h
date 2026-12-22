/*
 * Runs MODULE_PULSES plans (obda_cmd_plan.h) on the remote-start module output, and routes the
 * pipeline's executor port: module plans here, every other plan to the CAN executor (or
 * UNSUPPORTED without one). SECURITY-REVIEW.
 *
 * Pure C: the output pin and the sleep are a port (GPIO on the device, a fake in the host
 * tests). A plan is checked again before the pin moves (count 1..OBDA_SM_MAX_PULSES, lengths
 * within the obda_startmod.h limits, ENGINE_START/STOP only); a bad plan never touches the pin.
 * The pin is left inactive after every run, also after an I/O error.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "obda_cmd_pipeline.h"
#include "obda_cmd_plan.h"
#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    void *user;
    /* Drives the output to the physical level (true = high). OBDA_OK or an error. */
    obda_err_t (*set_level)(void *user, bool high);
    void (*sleep_ms)(void *user, uint32_t ms);
} obda_sm_output_t;

typedef enum {
    OBDA_SM_RUN_OK = 0,
    OBDA_SM_RUN_INVALID, /* bad plan or port: the pin did not move */
    OBDA_SM_RUN_IO,      /* the port refused a level; the pin was set inactive again */
} obda_sm_run_t;

/* Runs the pulses of one plan (see above). */
obda_sm_run_t obda_sm_run(const obda_sm_output_t *out, const obda_cmd_plan_t *plan);

typedef struct {
    obda_sm_output_t out;
    obda_pipe_executor_t inner; /* CAN executor port; execute NULL = none */
    obda_sm_run_t last;
} obda_sm_router_t;

/* OBDA_ERR_INVALID_ARG for NULL or an output port without set_level/sleep_ms. inner may be NULL. */
obda_err_t obda_sm_router_init(obda_sm_router_t *r, const obda_sm_output_t *out, const obda_pipe_executor_t *inner);

/* The pipeline's executor port: MODULE_PULSES -> obda_sm_run (OK / ERROR), others -> inner. */
void obda_sm_router_port(obda_sm_router_t *r, obda_pipe_executor_t *port);

#ifdef __cplusplus
}
#endif
