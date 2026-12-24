/*
 * Per-kid rate limit and bad-MAC lockout (SECURITY.md section 3). SECURITY-REVIEW.
 *
 * Pure functions over plain structs; the caller keeps one of each per kid (next to the kid
 * table) and passes the same monotonic millisecond clock as obda_power / obda_interlock.
 *   - at most 6 commands per kid in any 60 s window: obda_rate_window_try after a command
 *     verified OK, before the interlocks (a denied command still counts);
 *   - bad-MAC lockout per SMS sender, not per kid (the kid is in clear text in every SMS, so a per-kid
 *     lock let any stranger lock the owner out with 5 junk SMS): 5 bad MACs in a row from one sender
 *     number lock that sender for 15 min (obda_auth_sender_*). The senders are kept by a keyed tag of the
 *     number (no number in memory), in a bounded table; a locked entry is never evicted. A global cap
 *     (OBDA_AUTH_GLOBAL_MAX_FAILS bad MACs from all senders in one 15 min window) then stops verifying
 *     senders that have not sent a valid MAC before, so rotating sender numbers does not buy unlimited
 *     tries. obda_auth_lockout_* is the single-counter building block (kept for its tests and callers).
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

/* ---- per-sender bad-MAC lockout (SMS) ---- */

#define OBDA_AUTH_SENDER_TAG_LEN 8u  /* keyed tag of the sender number (the caller computes it) */
#define OBDA_AUTH_SENDERS 16u        /* table size; RTC memory */
#define OBDA_AUTH_GLOBAL_MAX_FAILS 20u /* bad MACs from all senders per OBDA_AUTH_LOCKOUT_MS window */

typedef struct {
    bool used;
    bool good;   /* sent a valid MAC since the entry was made: still verified under the global cap */
    bool locked;
    uint8_t fails; /* bad MACs in a row */
    uint8_t tag[OBDA_AUTH_SENDER_TAG_LEN];
    uint64_t locked_until_ms;
    uint64_t last_ms; /* last bad or good MAC: the least recent unlocked entry is evicted first */
} obda_auth_sender_t;

typedef struct {
    obda_auth_sender_t senders[OBDA_AUTH_SENDERS];
    uint16_t global_fails;    /* bad MACs in the current global window */
    bool global_window;       /* a window is running */
    uint64_t global_start_ms; /* when it started */
} obda_auth_senders_t;

typedef enum {
    OBDA_AUTH_ALLOW = 0,        /* verify the message */
    OBDA_AUTH_SENDER_LOCKED,    /* this sender is locked: drop without verifying */
    OBDA_AUTH_GLOBAL_CAP,       /* global cap reached and this sender never sent a valid MAC: drop */
} obda_auth_gate_t;

void obda_auth_senders_init(obda_auth_senders_t *table);

/* Contents plausible for now_ms (counts in range, no stamp from the future): RTC memory check. */
bool obda_auth_senders_valid(const obda_auth_senders_t *table, uint64_t now_ms);

/* Before verifying an SMS from the sender with this tag. Clears ended locks and windows. NULL: GLOBAL_CAP. */
obda_auth_gate_t obda_auth_sender_gate(obda_auth_senders_t *table, const uint8_t tag[OBDA_AUTH_SENDER_TAG_LEN],
                                       uint64_t now_ms);

/* One bad MAC from this sender: counts toward its lock and the global window. */
void obda_auth_sender_fail(obda_auth_senders_t *table, const uint8_t tag[OBDA_AUTH_SENDER_TAG_LEN], uint64_t now_ms);

/* One valid MAC from this sender: its run of failures ends and it counts as good. */
void obda_auth_sender_success(obda_auth_senders_t *table, const uint8_t tag[OBDA_AUTH_SENDER_TAG_LEN],
                              uint64_t now_ms);

#ifdef __cplusplus
}
#endif
