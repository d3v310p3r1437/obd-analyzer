/*
 * Per-kid rate limit and bad-MAC lockout (SECURITY.md section 3). SECURITY-REVIEW.
 *
 * Pure functions over plain structs; the caller keeps one of each per kid (next to the kid
 * table) and passes the same monotonic millisecond clock as obda_power / obda_interlock.
 *   - at most 6 commands per kid in any 60 s window: obda_rate_window_try after a command
 *     verified OK, before the interlocks (a denied command still counts);
 *   - 5 bad MACs in a row lock the kid for 15 min: check obda_auth_lockout_active before
 *     verifying, report each BAD_MAC with obda_auth_lockout_fail and each good MAC with
 *     obda_auth_lockout_success. While locked, drop the message without verifying it.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OBDA_RATE_KID_MAX 6u
#define OBDA_RATE_KID_WINDOW_MS 60000u
#define OBDA_AUTH_MAX_FAILS 5u
#define OBDA_AUTH_LOCKOUT_MS (15u * 60u * 1000u)

typedef struct {
    uint64_t at_ms[OBDA_RATE_KID_MAX]; /* accepted events, ring */
    uint8_t count;
    uint8_t next; /* slot of the oldest event once count == OBDA_RATE_KID_MAX */
} obda_rate_window_t;

void obda_rate_window_init(obda_rate_window_t *window);

/*
 * OBDA_OK and records the event when fewer than OBDA_RATE_KID_MAX events lie in the last
 * OBDA_RATE_KID_WINDOW_MS; OBDA_ERR_RATE_LIMITED (nothing recorded) otherwise. An event stamped
 * later than now_ms counts as inside the window. OBDA_ERR_INVALID_ARG for NULL.
 */
obda_err_t obda_rate_window_try(obda_rate_window_t *window, uint64_t now_ms);

typedef struct {
    uint8_t fails; /* bad MACs in a row since the last good one or lockout */
    bool locked;
    uint64_t locked_until_ms;
} obda_auth_lockout_t;

void obda_auth_lockout_init(obda_auth_lockout_t *lockout);

/* True while locked (also true for NULL: fail closed). Clears an expired lock. */
bool obda_auth_lockout_active(obda_auth_lockout_t *lockout, uint64_t now_ms);

/* One bad MAC. The fifth in a row starts a lock until now_ms + OBDA_AUTH_LOCKOUT_MS. Ignored
 * while locked (the message should not have been verified). */
void obda_auth_lockout_fail(obda_auth_lockout_t *lockout, uint64_t now_ms);

/* One good MAC: resets the run of failures. */
void obda_auth_lockout_success(obda_auth_lockout_t *lockout);

#ifdef __cplusplus
}
#endif
