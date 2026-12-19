/*
 * CAN bus port: the only way the command executor (obda_cmd_exec.h) and the ISO-TP layer
 * (obda_isotp.h) reach the bus. SECURITY-REVIEW.
 *
 * Blocking, one user at a time. The device implementation is obda_can_twai.h (ESP-IDF TWAI,
 * built by idf.py only); the host tests use a fake bus with a fake clock. Nothing outside the
 * firmware (MQTT, SMS) can hand frames to this port: the executor builds every frame from a
 * verified command plan (CLAUDE.md rule 2).
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_can.h"
#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    void *user;
    /*
     * Takes the bus for active use (transmit, acknowledge). On the device: the bus mutex (shared
     * with OBD polling) and TWAI normal mode; outside begin/end the controller is listen-only
     * or stopped. OBDA_OK, OBDA_ERR_RATE_LIMITED when another user holds it, any other error
     * when the controller could not be started. Received frames queued before begin are dropped.
     */
    obda_err_t (*begin)(void *user);
    /* Back to listen-only (or stopped) and releases the bus. Only after a successful begin. */
    void (*end)(void *user);
    /* Queues one frame for transmission. OBDA_OK or an error (bus-off, queue full). */
    obda_err_t (*send)(void *user, const obda_can_frame_t *frame);
    /* Waits up to timeout_ms for the next received frame (any id). OBDA_ERR_NOT_FOUND on timeout. */
    obda_err_t (*recv)(void *user, obda_can_frame_t *frame, uint32_t timeout_ms);
    /* Free-running millisecond clock (may wrap). */
    uint32_t (*now_ms)(void *user);
    void (*sleep_ms)(void *user, uint32_t ms);
} obda_can_bus_t;

/* True when every function pointer is set. */
static inline bool obda_can_bus_ok(const obda_can_bus_t *bus)
{
    return bus != NULL && bus->begin != NULL && bus->end != NULL && bus->send != NULL && bus->recv != NULL &&
           bus->now_ms != NULL && bus->sleep_ms != NULL;
}

#ifdef __cplusplus
}
#endif
