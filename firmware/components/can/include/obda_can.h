/*
 * CAN (TWAI, CAN 2.0) helpers, hardware-free and host-tested. The bus port is obda_can_bus.h,
 * ISO-TP is obda_isotp.h and the TWAI glue for the command executor is obda_can_twai.h; listen-only
 * OBD polling and bit-rate detection come with P3-03.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    uint32_t id;     /* 11-bit or 29-bit identifier */
    bool extended;   /* true = 29-bit */
    uint8_t dlc;     /* 0..8 */
    uint8_t data[8];
} obda_can_frame_t;

/*
 * True for OBD-II diagnostic responses (ISO 15765-4): 0x7E8..0x7EF (11-bit) or
 * 0x18DAF1xx (29-bit, physical response to the tester at 0xF1).
 */
bool obda_can_is_obd_response_id(uint32_t id, bool extended);

/*
 * Minimum spacing between requests the device puts on the bus. SECURITY.md section 2 allows
 * at most 10 standard OBD requests per second while idling or driving, so the firmware spaces
 * requests at least 1000 / max_per_sec ms apart (the same rule as the TS DiagnosticSession).
 */
typedef struct {
    uint32_t min_interval_ms;
    uint32_t last_ms;
    bool has_last;
} obda_can_rate_t;

#define OBDA_CAN_MAX_REQUESTS_PER_SEC 10u

/* max_per_sec must be 1..OBDA_CAN_MAX_REQUESTS_PER_SEC, otherwise OBDA_ERR_INVALID_ARG. */
obda_err_t obda_can_rate_init(obda_can_rate_t *rate, uint32_t max_per_sec);

/*
 * Asks to send one request at now_ms (a free-running millisecond clock that may wrap).
 * Returns OBDA_OK and records the send, or OBDA_ERR_RATE_LIMITED and records nothing.
 */
obda_err_t obda_can_rate_try(obda_can_rate_t *rate, uint32_t now_ms);

#ifdef __cplusplus
}
#endif
