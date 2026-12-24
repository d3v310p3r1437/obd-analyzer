/* SECURITY-REVIEW: device wall clock for command expiry (see obda_cmd_clock.h). */
#include "obda_cmd_clock.h"

#include <stddef.h>

static uint32_t sat_u32(uint64_t v)
{
    return v > UINT32_MAX ? UINT32_MAX : (uint32_t)v;
}

uint32_t obda_clock_elapsed_low(uint64_t elapsed_ms)
{
    uint64_t s = elapsed_ms / 1000u;
    return sat_u32(s - s / OBDA_CLOCK_DRIFT_DIV);
}

uint32_t obda_clock_lower_bound(uint32_t anchor_s, uint64_t anchor_ms, uint64_t now_ms)
{
    if (anchor_s == 0u) {
        return 0u;
    }
    uint64_t elapsed = now_ms > anchor_ms ? now_ms - anchor_ms : 0u;
    return sat_u32((uint64_t)anchor_s + obda_clock_elapsed_low(elapsed));
}

void obda_clock_init(obda_clock_t *clk)
{
    if (clk != NULL) {
        clk->trusted = false;
        clk->base_s = 0u;
        clk->base_ms = 0u;
    }
}

bool obda_clock_now(const obda_clock_t *clk, uint64_t now_ms, uint32_t *out)
{
    if (out != NULL) {
        *out = 0u;
    }
    if (clk == NULL || out == NULL || !clk->trusted) {
        return false;
    }
    uint64_t elapsed = now_ms > clk->base_ms ? now_ms - clk->base_ms : 0u;
    *out = sat_u32((uint64_t)clk->base_s + elapsed / 1000u);
    return true;
}

obda_clock_update_t obda_clock_set(obda_clock_t *clk, uint32_t unix_s, bool trusted, uint64_t now_ms,
                                   uint32_t floor_lb)
{
    if (clk == NULL) {
        return OBDA_CLOCK_INVALID;
    }
    if (!trusted) {
        obda_clock_init(clk);
        return OBDA_CLOCK_FORGOTTEN;
    }
    if (unix_s < OBDA_CLOCK_MIN_UNIX) {
        return OBDA_CLOCK_TOO_EARLY;
    }
    if ((uint64_t)unix_s + OBDA_CLOCK_SLACK_S < floor_lb) {
        return OBDA_CLOCK_BEHIND_FLOOR;
    }
    uint32_t cur;
    if (obda_clock_now(clk, now_ms, &cur)) {
        uint64_t since = now_ms > clk->base_ms ? now_ms - clk->base_ms : 0u;
        /* The RTC may have run fast since the last set: allow that much back, plus the slack. */
        uint64_t allowance = (uint64_t)OBDA_CLOCK_SLACK_S + (since / 1000u) / OBDA_CLOCK_DRIFT_DIV;
        if ((uint64_t)unix_s + allowance < cur) {
            return OBDA_CLOCK_BACKWARDS;
        }
    }
    clk->trusted = true;
    clk->base_s = unix_s;
    clk->base_ms = now_ms;
    return OBDA_CLOCK_SET;
}

const char *obda_clock_update_name(obda_clock_update_t u)
{
    switch (u) {
    case OBDA_CLOCK_SET:
        return "SET";
    case OBDA_CLOCK_FORGOTTEN:
        return "FORGOTTEN";
    case OBDA_CLOCK_TOO_EARLY:
        return "TOO_EARLY";
    case OBDA_CLOCK_BEHIND_FLOOR:
        return "BEHIND_FLOOR";
    case OBDA_CLOCK_BACKWARDS:
        return "BACKWARDS";
    case OBDA_CLOCK_INVALID:
    default:
        return "INVALID";
    }
}
