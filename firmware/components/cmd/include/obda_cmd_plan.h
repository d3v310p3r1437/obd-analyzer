/*
 * Command execution plan (CLAUDE.md rules 2, 4 and 7). SECURITY-REVIEW.
 *
 * Maps an allowed command to the profile's verified step list. Nothing is sent here: the plan is
 * plain data for the executor (obda_cmd_exec.h, ISO-TP over TWAI), which checks it again and runs
 * exactly these requests and nothing else. There is no way to put a request into a plan other than through a verified
 * profile action, so a raw CAN frame or UDS request from MQTT/SMS can never reach the bus.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "obda_can.h"
#include "obda_cmd.h"
#include "obda_interlock.h"
#include "obda_profile.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OBDA_PLAN_MAX_STEPS 8u

typedef enum {
    OBDA_PLAN_NONE = 0,  /* no vehicle I/O: STATUS/LOCATE report device state, or a refusal */
    OBDA_PLAN_CAN_STEPS, /* optional wake frame, then the steps in order */
} obda_plan_kind_t;

typedef struct {
    uint32_t tx;
    uint32_t rx;
    bool extended;
    const uint8_t *request; /* points into the compiled profile */
    uint8_t request_len;
    const uint8_t *expect;
    uint8_t expect_len;
    uint16_t delay_ms;
} obda_plan_step_t;

typedef struct {
    obda_plan_kind_t kind;
    obda_cmd_id_t cmd;
    bool has_wake; /* send wake first (ignition not on, rule 4 exception) */
    obda_can_frame_t wake;
    uint8_t step_count;
    obda_plan_step_t steps[OBDA_PLAN_MAX_STEPS];
} obda_cmd_plan_t;

/*
 * Builds the plan for cmd. STATUS/LOCATE: kind NONE, ALLOW. Actuating commands, re-checked here
 * whatever the TS validator said (defense in depth):
 *   - the action is defined and verified, has 1..OBDA_PLAN_MAX_STEPS steps and declares at
 *     least obda_precond_required() (else UNSUPPORTED_PROFILE / PROFILE_INVALID);
 *   - every step and its ECU are verified (STEP_UNVERIFIED), the ECU index and CAN ids are
 *     valid, the step has an expect and a delay <= 10 s (PROFILE_INVALID), and the request is an
 *     allowed action service (STEP_SERVICE, obda_action_request_allowed);
 *   - a wake frame in the action must be verified and well formed (WAKE_UNVERIFIED /
 *     PROFILE_INVALID); when the ignition is not a fresh "on", the plan needs that wake frame,
 *     otherwise WAKE_REQUIRED (rule 4: never wake the ECUs with plain OBD requests).
 * out is always written; on any refusal it is kind NONE with no steps.
 */
obda_il_reason_t obda_cmd_plan_build(const obda_cmd_def_t *cmd, const obda_profile_t *profile,
                                     const obda_il_vehicle_t *vehicle, const obda_il_config_t *cfg, uint64_t now_ms,
                                     obda_cmd_plan_t *out);

/* obda_il_evaluate, then on ALLOW obda_cmd_plan_build. out is always written (kind NONE on a refusal). */
obda_il_reason_t obda_cmd_gate(const obda_il_input_t *in, obda_cmd_plan_t *out);

#ifdef __cplusplus
}
#endif
