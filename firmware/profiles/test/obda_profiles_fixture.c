/*
 * GENERATED FILE - DO NOT EDIT.
 * Generator: packages/vehicle-profiles/src/c-gen.ts (pnpm --filter @obda/vehicle-profiles build:profiles:c)
 * Source: packages/vehicle-profiles/test/fixtures/c-gen (1 profile)
 * Source sha256: 4b28afc6b727958de64c32a3b974e17625c8406fdf5bf58f233df85f90c23224
 * Only verified data the firmware may act on is emitted (CLAUDE.md rule 7). SECURITY-REVIEW.
 */
#include "obda_profiles_fixture.h"

#include <stddef.h>

/*
 * Left out (not verified or not readable by the firmware):
 *   test-cgen ecu guess: ECU "guess" is not verified
 *   test-cgen action MIRROR_FOLD: action "MIRROR_FOLD" is not verified
 *   test-cgen action ENGINE_START: action "ENGINE_START" step 0: ECU "guess" is not verified
 *   test-cgen signal hood_closed: signal "hood_closed" is not verified
 *   test-cgen signal doors_closed: signal "doors_closed": ECU "guess" is not verified
 */

/* ---- profile test-cgen ---- */

static const obda_profile_ecu_t k_test_cgen_ecus[] = {
    {.name = "body", .tx = 0x750u, .rx = 0x758u, .extended = false, .verified = true},
    {.name = "engine", .tx = 0x7E0u, .rx = 0x7E8u, .extended = false, .verified = true},
    {.name = "gateway", .tx = 0x18DA40F1u, .rx = 0x18DAF140u, .extended = true, .verified = true},
};

static const uint8_t k_test_cgen_lock_0_req[] = {0x2Fu, 0x00u, 0x01u, 0x03u, 0x01u};
static const uint8_t k_test_cgen_lock_0_exp[] = {0x6Fu, 0x00u, 0x01u};
static const uint8_t k_test_cgen_lock_1_req[] = {0x2Fu, 0x00u, 0x01u, 0x00u};
static const uint8_t k_test_cgen_lock_1_exp[] = {0x6Fu, 0x00u, 0x01u};
static const obda_profile_step_t k_test_cgen_lock_steps[] = {
    {.ecu = 0u, .request = k_test_cgen_lock_0_req, .request_len = 5u,
     .expect = k_test_cgen_lock_0_exp, .expect_len = 3u, .delay_ms = 0u, .verified = true},
    {.ecu = 0u, .request = k_test_cgen_lock_1_req, .request_len = 4u,
     .expect = k_test_cgen_lock_1_exp, .expect_len = 3u, .delay_ms = 0u, .verified = true},
};

static const uint8_t k_test_cgen_unlock_0_req[] = {0x10u, 0x03u};
static const uint8_t k_test_cgen_unlock_0_exp[] = {0x50u, 0x03u};
static const uint8_t k_test_cgen_unlock_1_req[] = {0x2Fu, 0x00u, 0x01u, 0x03u, 0x02u};
static const uint8_t k_test_cgen_unlock_1_exp[] = {0x6Fu, 0x00u, 0x01u};
static const uint8_t k_test_cgen_unlock_2_req[] = {0x2Fu, 0x00u, 0x01u, 0x00u};
static const uint8_t k_test_cgen_unlock_2_exp[] = {0x6Fu, 0x00u, 0x01u};
static const obda_profile_step_t k_test_cgen_unlock_steps[] = {
    {.ecu = 0u, .request = k_test_cgen_unlock_0_req, .request_len = 2u,
     .expect = k_test_cgen_unlock_0_exp, .expect_len = 2u, .delay_ms = 50u, .verified = true},
    {.ecu = 0u, .request = k_test_cgen_unlock_1_req, .request_len = 5u,
     .expect = k_test_cgen_unlock_1_exp, .expect_len = 3u, .delay_ms = 0u, .verified = true},
    {.ecu = 0u, .request = k_test_cgen_unlock_2_req, .request_len = 4u,
     .expect = k_test_cgen_unlock_2_exp, .expect_len = 3u, .delay_ms = 0u, .verified = true},
};

static const uint8_t k_test_cgen_mirror_unfold_0_req[] = {0x30u, 0x10u, 0x08u};
static const uint8_t k_test_cgen_mirror_unfold_0_exp[] = {0x70u, 0x10u};
static const obda_profile_step_t k_test_cgen_mirror_unfold_steps[] = {
    {.ecu = 2u, .request = k_test_cgen_mirror_unfold_0_req, .request_len = 3u,
     .expect = k_test_cgen_mirror_unfold_0_exp, .expect_len = 2u, .delay_ms = 0u, .verified = true},
};

static const uint8_t k_test_cgen_engine_stop_0_req[] = {0x31u, 0x02u, 0x0Au, 0x01u};
static const uint8_t k_test_cgen_engine_stop_0_exp[] = {0x71u, 0x02u, 0x0Au, 0x01u};
static const obda_profile_step_t k_test_cgen_engine_stop_steps[] = {
    {.ecu = 1u, .request = k_test_cgen_engine_stop_0_req, .request_len = 4u,
     .expect = k_test_cgen_engine_stop_0_exp, .expect_len = 4u, .delay_ms = 100u, .verified = true},
};

static const uint8_t k_test_cgen_sig_gear_park_req[] = {0x22u, 0xF0u, 0x10u};
static const uint8_t k_test_cgen_sig_vehicle_speed_req[] = {0x01u, 0x0Du};
static const obda_profile_signal_t k_test_cgen_signals[] = {
    {.kind = OBDA_SIGNAL_GEAR_PARK, .ecu = 1u, .request = k_test_cgen_sig_gear_park_req, .request_len = 3u,
     .offset = 3u, .bit = 0u, .decode = OBDA_SIGNAL_DECODE_FLAG_BIT, .verified = true},
    {.kind = OBDA_SIGNAL_VEHICLE_SPEED, .ecu = 1u, .request = k_test_cgen_sig_vehicle_speed_req, .request_len = 2u,
     .offset = 2u, .bit = 0u, .decode = OBDA_SIGNAL_DECODE_U8_KMH, .verified = true},
};

static const char *const k_test_cgen_vin_wmi[] = {"TST", "TS1"};
static const char *const k_test_cgen_calid_prefix[] = {"TSTCAL"};

const obda_profile_t obda_profiles_fixture_test_cgen = {
    .id = "test-cgen",
    .ecus = k_test_cgen_ecus,
    .ecu_count = 3u,
    .caps = OBDA_PROFILE_CAP_GEAR,
    .actions =
        {
            [OBDA_CMD_LOCK] =
                {
                    .defined = true,
                    .verified = true,
                    .preconditions = OBDA_PRECOND_SPEED_ZERO,
                    .wake = {.method = OBDA_WAKE_CAN_FRAME, .frame = {.id = 0x5A0u, .extended = false, .dlc = 1u, .data = {0x01u}}, .verified = true},
                    .steps = k_test_cgen_lock_steps,
                    .step_count = 2u,
                },
            [OBDA_CMD_UNLOCK] =
                {
                    .defined = true,
                    .verified = true,
                    .preconditions = OBDA_PRECOND_SPEED_ZERO | OBDA_PRECOND_ENGINE_OFF_OR_IGNITION_OFF | OBDA_PRECOND_DOORS_CLOSED,
                    .wake = {.method = OBDA_WAKE_CAN_FRAME, .frame = {.id = 0x5A0u, .extended = false, .dlc = 1u, .data = {0x01u}}, .verified = true},
                    .steps = k_test_cgen_unlock_steps,
                    .step_count = 3u,
                },
            [OBDA_CMD_MIRROR_UNFOLD] =
                {
                    .defined = true,
                    .verified = true,
                    .preconditions = OBDA_PRECOND_SPEED_ZERO,
                    .wake = {.method = OBDA_WAKE_NONE},
                    .steps = k_test_cgen_mirror_unfold_steps,
                    .step_count = 1u,
                },
            [OBDA_CMD_ENGINE_STOP] =
                {
                    .defined = true,
                    .verified = true,
                    .preconditions = OBDA_PRECOND_SPEED_ZERO | OBDA_PRECOND_REMOTE_STARTED,
                    .wake = {.method = OBDA_WAKE_CAN_FRAME, .frame = {.id = 0x18FF0001u, .extended = true, .dlc = 2u, .data = {0x01u, 0x02u}}, .verified = true},
                    .steps = k_test_cgen_engine_stop_steps,
                    .step_count = 1u,
                },
        },
};

const obda_profile_entry_t obda_profiles_fixture[OBDA_PROFILES_FIXTURE_COUNT + 1u] = {
    {
        .profile = &obda_profiles_fixture_test_cgen,
        .content_sha256 = "79fe80ed253362aa4d6227a410bdf2bfb85d554373709382dd161c1717631282",
        .vin_wmi = k_test_cgen_vin_wmi,
        .vin_wmi_count = 2u,
        .calid_prefix = k_test_cgen_calid_prefix,
        .calid_prefix_count = 1u,
        .signals = k_test_cgen_signals,
        .signal_count = 2u,
    },
    {.profile = NULL},
};
