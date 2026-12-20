/*
 * CAN reader for the vehicle-state service (obda_vstate.h reader port): one read request to one
 * ECU, physical addressing, ISO-TP, at most 10 requests per second. SECURITY-REVIEW.
 *
 * Read services only (01, 02, 06, 09, 1A, 21, 22; obda_vs_read_service_ok), re-checked on every
 * call: this reader has no way to send a write service, a wake frame or a raw frame (CLAUDE.md
 * rule 2). The ECU must be marked verified, and its ids must fit their width. Whether a read may
 * happen at all (ignition, rule 4) is the vehicle-state service's decision.
 *
 * The request rate is an obda_can_rate_t that can be shared with the command executor
 * (obda_cmd_exec_t.rate), so reads and command steps together stay within SECURITY.md section 2's
 * 10 requests per second. Both must then be used from one task (the bus lock alone does not
 * protect the shared rate).
 *
 * Answer handling: frames from other ids are ignored; NRC 0x78 extends the wait to p2_star_ms at
 * most max_pending times; any other negative response is returned as an answer (the caller sees
 * 0x7F and treats the value as unknown); an answer to another service is skipped.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_can.h"
#include "obda_can_bus.h"
#include "obda_err.h"
#include "obda_isotp.h"
#include "obda_profile.h"
#include "obda_vstate.h"

#ifdef __cplusplus
extern "C" {
#endif

/* All defaults are `unverified` (bench check, docs/OWNER-ACTIONS.md). */
typedef struct {
    uint32_t p2_ms;       /* default 200 */
    uint32_t p2_star_ms;  /* default 2000 */
    uint8_t max_pending;  /* default 2 */
    uint32_t max_per_sec; /* 1..OBDA_CAN_MAX_REQUESTS_PER_SEC, default 10; for the own rate only */
    obda_isotp_config_t isotp;
} obda_vread_config_t;

void obda_vread_config_default(obda_vread_config_t *cfg);

typedef struct {
    obda_can_bus_t bus;
    obda_vread_config_t cfg;
    obda_can_rate_t own_rate;
    obda_can_rate_t *rate; /* shared or &own_rate */
    uint64_t (*mono_ms)(void *user);
    void *mono_user;
    bool begun;
} obda_vread_t;

/*
 * OBDA_ERR_INVALID_ARG for an incomplete bus port, a bad config, a NULL clock or a shared rate
 * that is not initialised. shared_rate NULL = an own rate of cfg->max_per_sec. mono_ms is the
 * vehicle-state clock (obda_power's), used only to stamp readings.
 */
obda_err_t obda_vread_init(obda_vread_t *rd, const obda_can_bus_t *bus, const obda_vread_config_t *cfg,
                           obda_can_rate_t *shared_rate, uint64_t (*mono_ms)(void *user), void *mono_user);

/* The reader port for obda_vs_refresh / obda_vident_read. */
void obda_vread_port(obda_vread_t *rd, obda_vs_reader_t *out);

#ifdef __cplusplus
}
#endif
