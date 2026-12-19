/*
 * Test-only compiled vehicle profile for the interlock and plan tests. The ids, requests and
 * frames are made up: nothing here describes a real car, and it never ships in the firmware.
 */
#pragma once

#include "obda_profile.h"

/* ECU indexes in obda_fixture_profile.ecus. */
#define FIXTURE_ECU_BODY 0u
#define FIXTURE_ECU_ENGINE 1u
#define FIXTURE_ECU_UNVERIFIED 2u
#define FIXTURE_ECU_COUNT 3u

/*
 * LOCK, UNLOCK, ENGINE_START, ENGINE_STOP: verified, verified wake frame, minimum interlocks.
 * MIRROR_UNFOLD: verified, no wake frame (needs the ignition on). MIRROR_FOLD: defined but not
 * verified. caps = GEAR | HOOD.
 */
extern const obda_profile_t obda_fixture_profile;
