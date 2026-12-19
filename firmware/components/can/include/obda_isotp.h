/*
 * ISO 15765-2 (ISO-TP) transport over the blocking bus port (obda_can_bus.h), normal addressing,
 * classic CAN (8-byte frames, 12-bit length, up to 4095 bytes). SECURITY-REVIEW.
 *
 * Only the tester side of one physical exchange: send a request to `tx`, read the response from
 * `rx`. Frames from any other id are ignored. Frames this layer sends itself are the request's
 * own single/first/consecutive frames and the flow-control frame of a multi-frame response, all
 * on `tx`; it has no other way to put a frame on the bus.
 *
 * Every frame is sent with DLC 8, padded with cfg->pad (ISO 15765-4 recommends padding).
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_can_bus.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OBDA_ISOTP_MAX_LEN 4095u

typedef struct {
    uint32_t tx; /* tester -> ECU */
    uint32_t rx; /* ECU -> tester */
    bool extended;
} obda_isotp_addr_t;

typedef struct {
    uint8_t pad;       /* padding byte of unused frame bytes */
    uint8_t fc_stmin;  /* STmin we ask for in our flow control (0..0x7F ms) */
    uint32_t n_bs_ms;  /* wait for the ECU's flow control after a first/last-of-block frame */
    uint32_t n_cr_ms;  /* wait for each consecutive frame of a response */
    uint8_t max_wft;   /* flow-control WAIT frames accepted in a row */
} obda_isotp_config_t;

/* pad 0xAA, fc_stmin 0, n_bs_ms 1000, n_cr_ms 1000, max_wft 8 (ISO 15765-2 timeouts). */
void obda_isotp_config_default(obda_isotp_config_t *cfg);

typedef enum {
    OBDA_ISOTP_OK = 0,
    OBDA_ISOTP_INVALID_ARG,
    OBDA_ISOTP_BUS,         /* the port refused a frame */
    OBDA_ISOTP_TIMEOUT,     /* no first frame by the deadline, or N_Bs / N_Cr expired */
    OBDA_ISOTP_FC_OVERFLOW, /* the ECU answered our first frame with "overflow" */
    OBDA_ISOTP_FC_INVALID,  /* reserved flow status */
    OBDA_ISOTP_WFT_LIMIT,   /* more than max_wft WAIT frames */
    OBDA_ISOTP_TOO_LONG,    /* response longer than the buffer: overflow sent, message dropped */
    OBDA_ISOTP_SEQUENCE,    /* consecutive frame with the wrong sequence number */
} obda_isotp_result_t;

/* Stable short name for logs ("OK", "TIMEOUT", ...). Never NULL. */
const char *obda_isotp_result_name(obda_isotp_result_t r);

/* Sends one message (1..OBDA_ISOTP_MAX_LEN bytes): a single frame, or first frame + flow
 * control + consecutive frames (block size and STmin as the ECU asks). */
obda_isotp_result_t obda_isotp_send(const obda_can_bus_t *bus, const obda_isotp_addr_t *addr, const uint8_t *data,
                                    size_t len, const obda_isotp_config_t *cfg);

/*
 * Reads one message from addr->rx. Waits until deadline_ms (bus clock) for its single or first
 * frame; a multi-frame message then continues with N_Cr per consecutive frame, past the deadline.
 * Stray consecutive / flow-control frames and malformed frames are skipped. *len gets the
 * message length on OBDA_ISOTP_OK.
 */
obda_isotp_result_t obda_isotp_recv(const obda_can_bus_t *bus, const obda_isotp_addr_t *addr, uint32_t deadline_ms,
                                    uint8_t *buf, size_t cap, size_t *len, const obda_isotp_config_t *cfg);

#ifdef __cplusplus
}
#endif
