/*
 * Device wall clock for command expiry (docs/specs/command-protocol.md section 10). SECURITY-REVIEW.
 *
 * Pure C, no I/O. Two different kinds of time:
 *   - the trusted clock (obda_clock_t): unix seconds from a trusted source (today GNSS RMC with an
 *     'A' fix), carried forward on the monotonic millisecond clock. Only a trusted clock may let a
 *     high-risk command (UNLOCK, ENGINE_START) run;
 *   - the signed floor's lower bound (obda_clock_lower_bound): the largest issued_at of a verified
 *     server message plus the monotonic time since it was seen, reduced by the worst-case drift of
 *     the RTC. Real time is never below it, so it is good enough to REJECT a stale message, never
 *     to accept one.
 * Never move either one from an unsigned message's own time claim (SMS ts, an unverified payload).
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* A trusted time may lag the signed lower bound, or step back from the clock it replaces, this far. */
#define OBDA_CLOCK_SLACK_S 60u
/* Worst-case RTC rate error, as a divisor: 50 = 2 %. Elapsed time counts as elapsed - elapsed / 50. */
#define OBDA_CLOCK_DRIFT_DIV 50u
/* Earliest time any source may set: 2025-01-01T00:00:00Z. Anything earlier is a receiver fault. */
#define OBDA_CLOCK_MIN_UNIX 1735689600u
/* A signed issued_at further ahead of the trusted clock than this does not move the floor. */
#define OBDA_CLOCK_FUTURE_S 300u

/* Seconds in elapsed_ms, minus the drift allowance: never more than the real elapsed time. */
uint32_t obda_clock_elapsed_low(uint64_t elapsed_ms);

/*
 * Lower bound of real unix time: anchor_s + obda_clock_elapsed_low(now_ms - anchor_ms), saturating.
 * 0 when anchor_s is 0 (no signed time seen yet). A now_ms before anchor_ms counts as no time.
 */
uint32_t obda_clock_lower_bound(uint32_t anchor_s, uint64_t anchor_ms, uint64_t now_ms);

typedef struct {
    bool trusted;
    uint32_t base_s;  /* unix seconds at base_ms */
    uint64_t base_ms; /* monotonic ms */
} obda_clock_t;

typedef enum {
    OBDA_CLOCK_SET = 0,        /* accepted, the clock is trusted from now on */
    OBDA_CLOCK_FORGOTTEN,      /* trusted = false: the clock is no longer trusted */
    OBDA_CLOCK_TOO_EARLY,      /* before OBDA_CLOCK_MIN_UNIX: ignored */
    OBDA_CLOCK_BEHIND_FLOOR,   /* more than the slack below the signed lower bound: ignored */
    OBDA_CLOCK_BACKWARDS,      /* would step the trusted clock back by more than the allowance: ignored */
    OBDA_CLOCK_INVALID,        /* NULL clock */
} obda_clock_update_t;

/* Untrusted, zero. */
void obda_clock_init(obda_clock_t *clk);

/*
 * Offers a time from a trusted source. trusted = false forgets the clock. Otherwise the time is
 * ignored (the clock keeps its old state) when it is earlier than OBDA_CLOCK_MIN_UNIX, more than
 * OBDA_CLOCK_SLACK_S below floor_lb (the signed lower bound at now_ms, 0 = none), or, while the
 * clock is trusted, more than OBDA_CLOCK_SLACK_S plus the drift allowance of the time since the
 * last set below the clock's own reading.
 */
obda_clock_update_t obda_clock_set(obda_clock_t *clk, uint32_t unix_s, bool trusted, uint64_t now_ms,
                                   uint32_t floor_lb);

/* Current unix seconds when trusted (true), else *out = 0 and false. Saturates at UINT32_MAX. */
bool obda_clock_now(const obda_clock_t *clk, uint64_t now_ms, uint32_t *out);

/* Stable name for logs, e.g. "BEHIND_FLOOR". */
const char *obda_clock_update_name(obda_clock_update_t u);

#ifdef __cplusplus
}
#endif
