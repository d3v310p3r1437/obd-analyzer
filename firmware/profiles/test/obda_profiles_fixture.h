/*
 * GENERATED FILE - DO NOT EDIT.
 * Generator: packages/vehicle-profiles/src/c-gen.ts (pnpm --filter @obda/vehicle-profiles build:profiles:c)
 * Source: packages/vehicle-profiles/test/fixtures/c-gen (1 profile)
 * Source sha256: 4b28afc6b727958de64c32a3b974e17625c8406fdf5bf58f233df85f90c23224
 * Only verified data the firmware may act on is emitted (CLAUDE.md rule 7). SECURITY-REVIEW.
 */
#pragma once

#include "obda_profile_set.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OBDA_PROFILES_FIXTURE_COUNT 1u
#define OBDA_PROFILES_FIXTURE_SOURCE_SHA256 "4b28afc6b727958de64c32a3b974e17625c8406fdf5bf58f233df85f90c23224"

/* OBDA_PROFILES_FIXTURE_COUNT entries, then one entry with .profile == NULL. */
extern const obda_profile_entry_t obda_profiles_fixture[OBDA_PROFILES_FIXTURE_COUNT + 1u];

extern const obda_profile_t obda_profiles_fixture_test_cgen; /* test-cgen */

#ifdef __cplusplus
}
#endif
