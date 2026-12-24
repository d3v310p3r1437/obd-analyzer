/* Test-only profile; see profile_fixture.h. */
#include "profile_fixture.h"

static const obda_profile_ecu_t k_ecus[FIXTURE_ECU_COUNT] = {
    [FIXTURE_ECU_BODY] = {"body", 0x750u, 0x758u, false, true},
    [FIXTURE_ECU_ENGINE] = {"engine", 0x7E0u, 0x7E8u, false, true},
    [FIXTURE_ECU_UNVERIFIED] = {"guess", 0x7E3u, 0x7EBu, false, false},
};

static const uint8_t k_session_ext[] = {0x10, 0x03};
static const uint8_t k_session_ext_ok[] = {0x50, 0x03};
static const uint8_t k_lock_req[] = {0x2F, 0x00, 0x01, 0x03, 0x01};
static const uint8_t k_lock_ok[] = {0x6F, 0x00, 0x01};
static const uint8_t k_unlock_req[] = {0x2F, 0x00, 0x01, 0x03, 0x02};
static const uint8_t k_return_req[] = {0x2F, 0x00, 0x01, 0x00}; /* returnControlToECU */
static const uint8_t k_mirror_req[] = {0x30, 0x10, 0x07};
static const uint8_t k_mirror_ok[] = {0x70, 0x10};
static const uint8_t k_start_req[] = {0x31, 0x01, 0x0A, 0x01};
static const uint8_t k_start_ok[] = {0x71, 0x01, 0x0A, 0x01};
static const uint8_t k_stop_req[] = {0x31, 0x02, 0x0A, 0x01};
static const uint8_t k_stop_ok[] = {0x71, 0x02, 0x0A, 0x01};

#define STEP(ecu, req, ok, delay, ver)                                                                               \
    {(ecu), (req), (uint8_t)sizeof(req), (ok), (uint8_t)sizeof(ok), (delay), (ver)}

static const obda_profile_step_t k_lock_steps[] = {
    STEP(FIXTURE_ECU_BODY, k_lock_req, k_lock_ok, 0u, true),
    STEP(FIXTURE_ECU_BODY, k_return_req, k_lock_ok, 0u, true),
};
static const obda_profile_step_t k_unlock_steps[] = {
    STEP(FIXTURE_ECU_BODY, k_session_ext, k_session_ext_ok, 50u, true),
    STEP(FIXTURE_ECU_BODY, k_unlock_req, k_lock_ok, 0u, true),
    STEP(FIXTURE_ECU_BODY, k_return_req, k_lock_ok, 0u, true),
};
static const obda_profile_step_t k_mirror_steps[] = {STEP(FIXTURE_ECU_BODY, k_mirror_req, k_mirror_ok, 0u, true)};
static const obda_profile_step_t k_start_steps[] = {STEP(FIXTURE_ECU_ENGINE, k_start_req, k_start_ok, 0u, true)};
static const obda_profile_step_t k_stop_steps[] = {STEP(FIXTURE_ECU_ENGINE, k_stop_req, k_stop_ok, 0u, true)};

#define WAKE_FRAME {OBDA_WAKE_CAN_FRAME, {0x5A0u, false, 1u, {0x01, 0, 0, 0, 0, 0, 0, 0}}, true}
#define NO_WAKE {OBDA_WAKE_NONE, {0u, false, 0u, {0}}, false}

const obda_profile_t obda_fixture_profile = {
    .id = "fixture-test-only",
    .ecus = k_ecus,
    .ecu_count = FIXTURE_ECU_COUNT,
    .caps = OBDA_PROFILE_CAP_GEAR | OBDA_PROFILE_CAP_HOOD,
    .actions =
        {
            [OBDA_CMD_LOCK] = {true, true, OBDA_PRECOND_SPEED_ZERO, WAKE_FRAME, k_lock_steps, 2u},
            [OBDA_CMD_UNLOCK] = {true, true, OBDA_PRECOND_SPEED_ZERO | OBDA_PRECOND_ENGINE_OFF_OR_IGNITION_OFF,
                                 WAKE_FRAME, k_unlock_steps, 3u},
            [OBDA_CMD_MIRROR_FOLD] = {true, false, OBDA_PRECOND_SPEED_ZERO, NO_WAKE, k_mirror_steps, 1u},
            [OBDA_CMD_MIRROR_UNFOLD] = {true, true, OBDA_PRECOND_SPEED_ZERO, NO_WAKE, k_mirror_steps, 1u},
            [OBDA_CMD_ENGINE_START] = {true, true,
                                       OBDA_PRECOND_SPEED_ZERO | OBDA_PRECOND_DOORS_CLOSED | OBDA_PRECOND_BATTERY_OK |
                                           OBDA_PRECOND_GARAGE_WARNING_ACK,
                                       WAKE_FRAME, k_start_steps, 1u},
            [OBDA_CMD_ENGINE_STOP] = {true, true, OBDA_PRECOND_SPEED_ZERO | OBDA_PRECOND_REMOTE_STARTED, WAKE_FRAME,
                                      k_stop_steps, 1u},
        },
};
