/*
 * GENERATED FILE - DO NOT EDIT.
 * Generator: packages/vehicle-profiles/src/c-gen.ts (pnpm --filter @obda/vehicle-profiles build:profiles:c)
 * Source: packages/vehicle-profiles/profiles (0 profiles)
 * Source sha256: a7b882d41a56b67c071d15b12935f398196097e5cdf55d29ed6dcd7eedeef196
 * Only verified data the firmware may act on is emitted (CLAUDE.md rule 7). SECURITY-REVIEW.
 */
#pragma once

#include "obda_profile_set.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OBDA_PROFILES_COUNT 0u
#define OBDA_PROFILES_SOURCE_SHA256 "a7b882d41a56b67c071d15b12935f398196097e5cdf55d29ed6dcd7eedeef196"

/* OBDA_PROFILES_COUNT entries, then one entry with .profile == NULL. */
extern const obda_profile_entry_t obda_profiles[OBDA_PROFILES_COUNT + 1u];

#ifdef __cplusplus
}
#endif
