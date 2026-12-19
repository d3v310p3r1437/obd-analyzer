/*
 * GENERATED FILE - DO NOT EDIT.
 * Generator: packages/vehicle-profiles/src/c-gen.ts (pnpm --filter @obda/vehicle-profiles build:profiles:c)
 * Source: packages/vehicle-profiles/test/fixtures/c-gen (1 profile)
 * Source sha256: 32ced075655eb9cd628bcc8e4a81b1b2f70cc6607acd1a2ed194c3af8f47de26
 * Only verified data the firmware may act on is emitted (CLAUDE.md rule 7). SECURITY-REVIEW.
 */
#pragma once

#include "obda_profile_set.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OBDA_PROFILES_FIXTURE_COUNT 1u
#define OBDA_PROFILES_FIXTURE_SOURCE_SHA256 "32ced075655eb9cd628bcc8e4a81b1b2f70cc6607acd1a2ed194c3af8f47de26"

/* OBDA_PROFILES_FIXTURE_COUNT entries, then one entry with .profile == NULL. */
extern const obda_profile_entry_t obda_profiles_fixture[OBDA_PROFILES_FIXTURE_COUNT + 1u];

extern const obda_profile_t obda_profiles_fixture_test_cgen; /* test-cgen */

#ifdef __cplusplus
}
#endif
