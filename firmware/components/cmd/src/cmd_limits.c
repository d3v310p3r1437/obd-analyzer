/* SECURITY-REVIEW: per-kid rate limit and per-sender bad-MAC lockout (SECURITY.md section 3). */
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

/* ---- per-sender lockout ---- */

void obda_auth_senders_init(obda_auth_senders_t *table)
{
    if (table != NULL) {
        memset(table, 0, sizeof *table);
    }
}

bool obda_auth_senders_valid(const obda_auth_senders_t *table, uint64_t now_ms)
{
    if (table == NULL || table->global_fails > OBDA_AUTH_GLOBAL_MAX_FAILS ||
        (table->global_window && table->global_start_ms > now_ms) || (!table->global_window && table->global_fails != 0u)) {
        return false;
    }
    for (size_t i = 0u; i < OBDA_AUTH_SENDERS; i++) {
        const obda_auth_sender_t *e = &table->senders[i];
        if (!e->used) {
            continue;
        }
        if (e->fails >= OBDA_AUTH_MAX_FAILS || e->last_ms > now_ms ||
            (e->locked && e->locked_until_ms > now_ms + OBDA_AUTH_LOCKOUT_MS)) {
            return false;
        }
    }
    return true;
}

static void senders_expire(obda_auth_senders_t *t, uint64_t now_ms)
{
    if (t->global_window && now_ms - t->global_start_ms >= OBDA_AUTH_LOCKOUT_MS) {
        t->global_window = false;
        t->global_fails = 0u;
    }
}

static obda_auth_sender_t *sender_find(obda_auth_senders_t *t, const uint8_t tag[OBDA_AUTH_SENDER_TAG_LEN],
                                       uint64_t now_ms)
{
    for (size_t i = 0u; i < OBDA_AUTH_SENDERS; i++) {
        obda_auth_sender_t *e = &t->senders[i];
        if (e->used && memcmp(e->tag, tag, OBDA_AUTH_SENDER_TAG_LEN) == 0) {
            if (e->locked && now_ms >= e->locked_until_ms) {
                e->locked = false;
                e->fails = 0u;
            }
            return e;
        }
    }
    return NULL;
}

/*
 * A slot for a new sender: a free one, else the least recent unlocked entry that never sent a valid
 * MAC, else the least recent unlocked one. NULL when every entry is locked (they are never evicted).
 */
static obda_auth_sender_t *sender_add(obda_auth_senders_t *t, const uint8_t tag[OBDA_AUTH_SENDER_TAG_LEN],
                                      uint64_t now_ms)
{
    obda_auth_sender_t *pick = NULL;
    for (size_t i = 0u; i < OBDA_AUTH_SENDERS; i++) {
        obda_auth_sender_t *e = &t->senders[i];
        if (!e->used) {
            pick = e;
            break;
        }
        if (e->locked && now_ms >= e->locked_until_ms) {
            e->locked = false;
            e->fails = 0u;
        }
        if (e->locked) {
            continue;
        }
        if (pick == NULL || (pick->good && !e->good) || (pick->good == e->good && e->last_ms < pick->last_ms)) {
            pick = e;
        }
    }
    if (pick != NULL) {
        memset(pick, 0, sizeof *pick);
        pick->used = true;
        memcpy(pick->tag, tag, OBDA_AUTH_SENDER_TAG_LEN);
        pick->last_ms = now_ms;
    }
    return pick;
}

obda_auth_gate_t obda_auth_sender_gate(obda_auth_senders_t *table, const uint8_t tag[OBDA_AUTH_SENDER_TAG_LEN],
                                       uint64_t now_ms)
{
    if (table == NULL || tag == NULL) {
        return OBDA_AUTH_GLOBAL_CAP;
    }
    senders_expire(table, now_ms);
    const obda_auth_sender_t *e = sender_find(table, tag, now_ms);
    if (e != NULL && e->locked) {
        return OBDA_AUTH_SENDER_LOCKED;
    }
    if (table->global_fails >= OBDA_AUTH_GLOBAL_MAX_FAILS && (e == NULL || !e->good)) {
        return OBDA_AUTH_GLOBAL_CAP;
    }
    return OBDA_AUTH_ALLOW;
}

void obda_auth_sender_fail(obda_auth_senders_t *table, const uint8_t tag[OBDA_AUTH_SENDER_TAG_LEN], uint64_t now_ms)
{
    if (table == NULL || tag == NULL) {
        return;
    }
    senders_expire(table, now_ms);
    if (!table->global_window) {
        table->global_window = true;
        table->global_start_ms = now_ms;
        table->global_fails = 0u;
    }
    if (table->global_fails < OBDA_AUTH_GLOBAL_MAX_FAILS) {
        table->global_fails++;
    }
    obda_auth_sender_t *e = sender_find(table, tag, now_ms);
    if (e == NULL) {
        e = sender_add(table, tag, now_ms);
    }
    if (e == NULL || e->locked) {
        return; /* table full of locked senders: only the global window counts it */
    }
    e->last_ms = now_ms;
    e->fails++;
    if (e->fails >= OBDA_AUTH_MAX_FAILS) {
        e->locked = true;
        e->locked_until_ms = now_ms + OBDA_AUTH_LOCKOUT_MS;
        e->fails = 0u;
    }
}

void obda_auth_sender_success(obda_auth_senders_t *table, const uint8_t tag[OBDA_AUTH_SENDER_TAG_LEN],
                              uint64_t now_ms)
{
    if (table == NULL || tag == NULL) {
        return;
    }
    obda_auth_sender_t *e = sender_find(table, tag, now_ms);
    if (e == NULL) {
        e = sender_add(table, tag, now_ms);
    }
    if (e == NULL || e->locked) {
        return;
    }
    e->fails = 0u;
    e->good = true;
    e->last_ms = now_ms;
}
