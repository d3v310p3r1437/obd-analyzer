/*
 * Generated vehicle-profile sets (docs/specs/vehicle-profile.md, "C гаралт"). SECURITY-REVIEW.
 *
 * The tables are written by packages/vehicle-profiles (pnpm --filter @obda/vehicle-profiles
 * build:profiles:c) from the validated YAML; never edit the generated files. The generator emits only
 * verified data (CLAUDE.md rule 7): verified ECUs, actions that pass both the TS write gate and every
 * check of obda_cmd_plan_build, and the interlock signals below. obda_cmd_plan_build still re-checks
 * every step on each command.
 *
 * This header carries what obda_profile.h has no field for yet (match data, the source hash and the
 * interlock signals); see the follow-ups in the vehicle-profile spec.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "obda_profile.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Interlock states the device may read from the car (well-known signal ids in the YAML). */
typedef enum {
    OBDA_SIGNAL_GEAR_PARK = 0,  /* gear_park: 1 = selector in P (sets OBDA_PROFILE_CAP_GEAR) */
    OBDA_SIGNAL_HOOD_CLOSED,    /* hood_closed: 1 = hood closed (sets OBDA_PROFILE_CAP_HOOD) */
    OBDA_SIGNAL_DOORS_CLOSED,   /* doors_closed: 1 = every door closed */
    OBDA_SIGNAL_IGNITION_ON,    /* ignition_on: 1 = ignition on */
    OBDA_SIGNAL_VEHICLE_SPEED,  /* vehicle_speed: km/h */
    OBDA_SIGNAL_LOCKED,         /* locked: 1 = central locking locked (STATUS only, never an interlock) */
    OBDA_SIGNAL_KIND_COUNT
} obda_signal_kind_t;

typedef enum {
    OBDA_SIGNAL_DECODE_FLAG_BIT = 0, /* (response[offset] >> bit) & 1 */
    OBDA_SIGNAL_DECODE_U8_KMH,       /* response[offset] in km/h */
} obda_signal_decode_t;

/* A verified read for one interlock state. Reading it with the ignition off still follows rule 4. */
typedef struct {
    obda_signal_kind_t kind;
    uint8_t ecu;            /* index into the profile's ecus */
    const uint8_t *request; /* read service only (01, 02, 06, 09, 1A, 21, 22) */
    uint8_t request_len;
    uint16_t offset;        /* byte offset in the positive response, response SID included */
    uint8_t bit;            /* FLAG_BIT: 0 = LSB */
    obda_signal_decode_t decode;
    bool verified; /* signal and ECU verified; the firmware reads nothing else (review 2026-12-24) */
} obda_profile_signal_t;

typedef struct {
    const obda_profile_t *profile; /* NULL ends a set */
    const char *content_sha256;    /* sha256 (hex) of the profile's validated JSON */
    const char *const *vin_wmi;    /* VIN characters 1-3; never a full VIN */
    uint8_t vin_wmi_count;
    const char *const *calid_prefix;
    uint8_t calid_prefix_count;
    const obda_profile_signal_t *signals;
    uint8_t signal_count;
} obda_profile_entry_t;

#ifdef __cplusplus
}
#endif
