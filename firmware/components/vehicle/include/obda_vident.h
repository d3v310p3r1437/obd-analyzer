/*
 * Vehicle identification (Mode 09 VIN and CALID) and selection of the compiled profile
 * (firmware/profiles, obda_profile_set.h). SECURITY-REVIEW: the selected profile decides which
 * write actions the device may run.
 *
 * Privacy (CLAUDE.md rule 6): the full VIN is never kept. Only its WMI (characters 1-3) leaves
 * obda_vident_parse_vin, and the response buffers are wiped. Nothing here logs.
 *
 * Matching follows packages/vehicle-profiles matchProfile (VIN WMI of a valid 17-character VIN,
 * case-insensitive CALID prefix; both rules > CALID only > WMI only; then the longer CALID
 * prefix), with two stricter rules on the device:
 *   - a tie between two different profiles selects nothing (TS sorts ties by id; the device does
 *     not guess between two cars);
 *   - with require_calid (default, OWNER-ACTIONS) a match by WMI alone selects nothing: a WMI
 *     names a manufacturer, not a model.
 * An entry that fails obda_vs_entry_ok is never selected. No selection = no write actions; the
 * pipeline still answers STATUS / LOCATE.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_err.h"
#include "obda_profile.h"
#include "obda_profile_set.h"
#include "obda_vstate.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OBDA_VIDENT_MAX_CALIDS 4u
#define OBDA_VIDENT_CALID_LEN 16u
#define OBDA_VSEL_MAX_ENTRIES 255u /* the generator caps a set well below this */

typedef struct {
    bool has_wmi;
    char wmi[4]; /* upper case, NUL-terminated; never the full VIN */
    uint8_t calid_count;
    char calid[OBDA_VIDENT_MAX_CALIDS][OBDA_VIDENT_CALID_LEN + 1u]; /* upper case, trimmed */
} obda_vident_t;

/*
 * Mode 09 PID 02 response (CAN: 49 02 <count> <VIN bytes>). Sets has_wmi/wmi only for a valid
 * 17-character VIN (NUL/space padding trimmed; a JDM chassis number gives no WMI, not an
 * error). OBDA_ERR_PARSE when it is not a 49 02 response, OBDA_ERR_INVALID_ARG for NULL.
 */
obda_err_t obda_vident_parse_vin(const uint8_t *resp, size_t len, obda_vident_t *id);

/*
 * Mode 09 PID 04 response (CAN: 49 04 <count> <16-byte CALIDs>). Keeps the first
 * OBDA_VIDENT_MAX_CALIDS non-empty printable CALIDs. OBDA_ERR_PARSE when it is not a 49 04
 * response or the data is not a multiple of 16 bytes.
 */
obda_err_t obda_vident_parse_calid(const uint8_t *resp, size_t len, obda_vident_t *id);

/*
 * Reads 09 02 and 09 04 from ecu through the reader port (begin, two requests, end); the
 * caller has already checked that reads are allowed (ignition on, rule 4). out is cleared
 * first. OBDA_OK when at least a WMI or one CALID was read, OBDA_ERR_RATE_LIMITED when begin
 * failed (bus busy), OBDA_ERR_NOT_FOUND otherwise.
 */
obda_err_t obda_vident_read(const obda_vs_reader_t *reader, const obda_profile_ecu_t *ecu, obda_vident_t *out);

typedef enum {
    OBDA_VSEL_NONE = 0,    /* nothing matched */
    OBDA_VSEL_SELECTED,    /* entry set */
    OBDA_VSEL_AMBIGUOUS,   /* two profiles tie: none selected */
    OBDA_VSEL_NEEDS_CALID, /* only a WMI matched and require_calid is set: none selected */
} obda_vsel_status_t;

/* Upper-case name for logs ("SELECTED", ...). Never NULL. */
const char *obda_vsel_status_name(obda_vsel_status_t status);

typedef struct {
    obda_vsel_status_t status;
    const obda_profile_entry_t *entry; /* SELECTED only */
    size_t index;                      /* SELECTED: index in the set */
    bool by_calid;
    bool by_wmi;
} obda_vsel_t;

/* set: entries ending with .profile == NULL (at most OBDA_VSEL_MAX_ENTRIES are looked at). */
obda_vsel_t obda_vsel_select(const obda_profile_entry_t *set, const obda_vident_t *id, bool require_calid);

/*
 * What the device keeps after one identification attempt of an ignition cycle (the profile may
 * have been restored across deep sleep, and the device may since sit in another car):
 *   - read_err OK: the selected entry, or NULL when nothing was selected (no match, a tie,
 *     WMI only): a car that no longer matches loses its profile;
 *   - read failed and last_attempt: NULL (unconfirmed = no write actions);
 *   - read failed, more attempts left: current, unchanged.
 * sel is only looked at when read_err is OBDA_OK (NULL counts as nothing selected).
 */
const obda_profile_entry_t *obda_vsel_after_ident(const obda_profile_entry_t *current, obda_err_t read_err,
                                                  const obda_vsel_t *sel, bool last_attempt);

/*
 * The entry at index when its content_sha256 equals sha256 and it passes obda_vs_entry_ok,
 * else NULL. Restores a selection kept in RTC memory across deep sleep: a firmware with
 * other tables never reuses a stale index.
 */
const obda_profile_entry_t *obda_vsel_find(const obda_profile_entry_t *set, size_t index, const char *sha256);

#ifdef __cplusplus
}
#endif
