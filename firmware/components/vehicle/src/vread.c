/* SECURITY-REVIEW: read-only CAN requests for the vehicle-state service (see obda_vread.h). */
#include "obda_vread.h"

#include <string.h>

#define SID_NEGATIVE 0x7Fu
#define NRC_RESPONSE_PENDING 0x78u

void obda_vread_config_default(obda_vread_config_t *cfg)
{
    if (cfg == NULL) {
        return;
    }
    memset(cfg, 0, sizeof *cfg);
    cfg->p2_ms = 200u;
    cfg->p2_star_ms = 2000u;
    cfg->max_pending = 2u;
    cfg->max_per_sec = OBDA_CAN_MAX_REQUESTS_PER_SEC;
    obda_isotp_config_default(&cfg->isotp);
}

obda_err_t obda_vread_init(obda_vread_t *rd, const obda_can_bus_t *bus, const obda_vread_config_t *cfg,
                           obda_can_rate_t *shared_rate, uint64_t (*mono_ms)(void *user), void *mono_user)
{
    if (rd == NULL || !obda_can_bus_ok(bus) || cfg == NULL || mono_ms == NULL || cfg->p2_ms == 0u ||
        cfg->p2_star_ms == 0u || cfg->isotp.n_bs_ms == 0u || cfg->isotp.n_cr_ms == 0u ||
        cfg->isotp.fc_stmin > 0x7Fu) {
        return OBDA_ERR_INVALID_ARG;
    }
    obda_can_rate_t own;
    if (obda_can_rate_init(&own, cfg->max_per_sec) != OBDA_OK) {
        return OBDA_ERR_INVALID_ARG;
    }
    /* A shared rate must be at least as strict as the spec's 10 per second. */
    if (shared_rate != NULL && shared_rate->min_interval_ms < 1000u / OBDA_CAN_MAX_REQUESTS_PER_SEC) {
        return OBDA_ERR_INVALID_ARG;
    }
    memset(rd, 0, sizeof *rd);
    rd->bus = *bus;
    rd->cfg = *cfg;
    rd->own_rate = own;
    rd->rate = shared_rate != NULL ? shared_rate : &rd->own_rate;
    rd->mono_ms = mono_ms;
    rd->mono_user = mono_user;
    return OBDA_OK;
}

static obda_err_t port_begin(void *user)
{
    obda_vread_t *rd = user;
    if (rd == NULL || rd->begun) {
        return OBDA_ERR_INVALID_ARG;
    }
    obda_err_t err = rd->bus.begin(rd->bus.user);
    if (err == OBDA_OK) {
        rd->begun = true;
    }
    return err;
}

static void port_end(void *user)
{
    obda_vread_t *rd = user;
    if (rd != NULL && rd->begun) {
        rd->bus.end(rd->bus.user);
        rd->begun = false;
    }
}

static uint64_t port_mono(void *user)
{
    obda_vread_t *rd = user;
    return rd->mono_ms(rd->mono_user);
}

static bool id_ok(uint32_t id, bool extended)
{
    return id <= (extended ? OBDA_CAN_ID_29_MAX : OBDA_CAN_ID_11_MAX);
}

static void rate_wait(obda_vread_t *rd)
{
    for (;;) {
        uint32_t now = rd->bus.now_ms(rd->bus.user);
        if (obda_can_rate_try(rd->rate, now) == OBDA_OK) {
            return;
        }
        uint32_t since = now - rd->rate->last_ms;
        uint32_t wait = rd->rate->min_interval_ms > since ? rd->rate->min_interval_ms - since : 1u;
        rd->bus.sleep_ms(rd->bus.user, wait);
    }
}

static obda_err_t port_read(void *user, const obda_profile_ecu_t *ecu, const uint8_t *request, size_t request_len,
                            uint8_t *resp, size_t cap, size_t *resp_len)
{
    obda_vread_t *rd = user;
    if (resp_len != NULL) {
        *resp_len = 0u;
    }
    if (rd == NULL || !rd->begun || ecu == NULL || !ecu->verified || resp == NULL || resp_len == NULL ||
        cap == 0u || !obda_vs_read_service_ok(request, request_len) || !id_ok(ecu->tx, ecu->extended) ||
        !id_ok(ecu->rx, ecu->extended) || ecu->tx == ecu->rx) {
        return OBDA_ERR_INVALID_ARG;
    }
    const obda_can_bus_t *bus = &rd->bus;
    obda_isotp_addr_t addr = {ecu->tx, ecu->rx, ecu->extended};
    uint8_t sid = request[0];

    rate_wait(rd);
    if (obda_isotp_send(bus, &addr, request, request_len, &rd->cfg.isotp) != OBDA_ISOTP_OK) {
        return OBDA_ERR_NOT_IMPLEMENTED;
    }
    uint8_t pending = 0u;
    uint32_t deadline = bus->now_ms(bus->user) + rd->cfg.p2_ms;
    for (;;) {
        size_t n = 0u;
        obda_isotp_result_t r = obda_isotp_recv(bus, &addr, deadline, resp, cap, &n, &rd->cfg.isotp);
        if (r == OBDA_ISOTP_TIMEOUT) {
            return OBDA_ERR_NOT_FOUND;
        }
        if (r != OBDA_ISOTP_OK) {
            return OBDA_ERR_PARSE;
        }
        if (n >= 3u && resp[0] == SID_NEGATIVE && resp[1] == sid) {
            if (resp[2] == NRC_RESPONSE_PENDING) {
                if (++pending > rd->cfg.max_pending) {
                    return OBDA_ERR_NOT_FOUND;
                }
                deadline = bus->now_ms(bus->user) + rd->cfg.p2_star_ms;
                continue;
            }
            *resp_len = n; /* a negative answer: the caller treats the value as unknown */
            return OBDA_OK;
        }
        if (n >= 1u && resp[0] == (uint8_t)(sid + 0x40u)) {
            *resp_len = n;
            return OBDA_OK;
        }
        /* An answer to some other service (another tester): not ours, keep waiting. */
    }
}

void obda_vread_port(obda_vread_t *rd, obda_vs_reader_t *out)
{
    if (out == NULL) {
        return;
    }
    out->user = rd;
    out->begin = port_begin;
    out->end = port_end;
    out->read = port_read;
    out->mono_ms = port_mono;
}
