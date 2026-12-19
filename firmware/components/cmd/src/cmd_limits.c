/* SECURITY-REVIEW: per-kid rate limit and bad-MAC lockout (SECURITY.md section 3). */
#include "obda_cmd_limits.h"

#include <string.h>

void obda_rate_window_init(obda_rate_window_t *window)
{
    if (window != NULL) {
        memset(window, 0, sizeof *window);
    }
}

obda_err_t obda_rate_window_try(obda_rate_window_t *window, uint64_t now_ms)
{
    if (window == NULL || window->count > OBDA_RATE_KID_MAX || window->next >= OBDA_RATE_KID_MAX) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (window->count < OBDA_RATE_KID_MAX) {
        window->at_ms[window->count] = now_ms;
        window->count++;
        return OBDA_OK;
    }
    /* Full: the oldest of the last OBDA_RATE_KID_MAX events must have left the window. */
    uint64_t oldest = window->at_ms[window->next];
    if (oldest > now_ms || now_ms - oldest < OBDA_RATE_KID_WINDOW_MS) {
        return OBDA_ERR_RATE_LIMITED;
    }
    window->at_ms[window->next] = now_ms;
    window->next = (uint8_t)((window->next + 1u) % OBDA_RATE_KID_MAX);
    return OBDA_OK;
}

void obda_auth_lockout_init(obda_auth_lockout_t *lockout)
{
    if (lockout != NULL) {
        memset(lockout, 0, sizeof *lockout);
    }
}

bool obda_auth_lockout_active(obda_auth_lockout_t *lockout, uint64_t now_ms)
{
    if (lockout == NULL) {
        return true;
    }
    if (lockout->locked && now_ms >= lockout->locked_until_ms) {
        lockout->locked = false;
        lockout->fails = 0u;
    }
    return lockout->locked;
}

void obda_auth_lockout_fail(obda_auth_lockout_t *lockout, uint64_t now_ms)
{
    if (lockout == NULL || obda_auth_lockout_active(lockout, now_ms)) {
        return;
    }
    if (lockout->fails < UINT8_MAX) {
        lockout->fails++;
    }
    if (lockout->fails >= OBDA_AUTH_MAX_FAILS) {
        lockout->locked = true;
        lockout->locked_until_ms = now_ms + OBDA_AUTH_LOCKOUT_MS;
        lockout->fails = 0u;
    }
}

void obda_auth_lockout_success(obda_auth_lockout_t *lockout)
{
    if (lockout != NULL && !lockout->locked) {
        lockout->fails = 0u;
    }
}
