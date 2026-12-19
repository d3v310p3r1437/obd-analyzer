/* SECURITY-REVIEW: ISO-TP framing for the command executor (see obda_isotp.h). */
#include "obda_isotp.h"

#include <string.h>

#define PCI_SF 0x0u
#define PCI_FF 0x1u
#define PCI_CF 0x2u
#define PCI_FC 0x3u

#define ID_11_MAX 0x7FFu
#define ID_29_MAX 0x1FFFFFFFu

#define FS_CTS 0x0u
#define FS_WAIT 0x1u
#define FS_OVFLW 0x2u

void obda_isotp_config_default(obda_isotp_config_t *cfg)
{
    if (cfg == NULL) {
        return;
    }
    cfg->pad = 0xAAu;
    cfg->fc_stmin = 0u;
    cfg->n_bs_ms = 1000u;
    cfg->n_cr_ms = 1000u;
    cfg->max_wft = 8u;
}

const char *obda_isotp_result_name(obda_isotp_result_t r)
{
    switch (r) {
    case OBDA_ISOTP_OK:
        return "OK";
    case OBDA_ISOTP_INVALID_ARG:
        return "INVALID_ARG";
    case OBDA_ISOTP_BUS:
        return "BUS";
    case OBDA_ISOTP_TIMEOUT:
        return "TIMEOUT";
    case OBDA_ISOTP_FC_OVERFLOW:
        return "FC_OVERFLOW";
    case OBDA_ISOTP_FC_INVALID:
        return "FC_INVALID";
    case OBDA_ISOTP_WFT_LIMIT:
        return "WFT_LIMIT";
    case OBDA_ISOTP_TOO_LONG:
        return "TOO_LONG";
    case OBDA_ISOTP_SEQUENCE:
        return "SEQUENCE";
    default:
        return "?";
    }
}

static bool addr_ok(const obda_isotp_addr_t *a)
{
    uint32_t max = a->extended ? ID_29_MAX : ID_11_MAX;
    return a->tx <= max && a->rx <= max && a->tx != a->rx;
}

static bool cfg_ok(const obda_isotp_config_t *c)
{
    return c->fc_stmin <= 0x7Fu && c->n_bs_ms > 0u && c->n_cr_ms > 0u;
}

static obda_isotp_result_t put(const obda_can_bus_t *bus, const obda_isotp_addr_t *a, const uint8_t *bytes,
                               size_t n, uint8_t pad)
{
    obda_can_frame_t f;
    memset(&f, 0, sizeof f);
    f.id = a->tx;
    f.extended = a->extended;
    f.dlc = 8u;
    memset(f.data, pad, sizeof f.data);
    memcpy(f.data, bytes, n);
    return bus->send(bus->user, &f) == OBDA_OK ? OBDA_ISOTP_OK : OBDA_ISOTP_BUS;
}

static bool from_rx(const obda_isotp_addr_t *a, const obda_can_frame_t *f)
{
    return f->id == a->rx && f->extended == a->extended && f->dlc >= 1u && f->dlc <= 8u;
}

/* Remaining milliseconds until deadline, 0 when it has passed. */
static uint32_t remaining(const obda_can_bus_t *bus, uint32_t deadline)
{
    int32_t left = (int32_t)(deadline - bus->now_ms(bus->user));
    return left > 0 ? (uint32_t)left : 0u;
}

/* Next frame from addr->rx before deadline. */
static bool next_rx(const obda_can_bus_t *bus, const obda_isotp_addr_t *a, uint32_t deadline, obda_can_frame_t *f)
{
    for (;;) {
        uint32_t left = remaining(bus, deadline);
        if (left == 0u) {
            return false;
        }
        if (bus->recv(bus->user, f, left) != OBDA_OK) {
            return false;
        }
        if (from_rx(a, f)) {
            return true;
        }
        /* another id: not ours, never answered */
    }
}

/* STmin byte -> milliseconds (0xF1..0xF9 are 100..900 us: rounded up to 1 ms; reserved: 127). */
static uint32_t stmin_ms(uint8_t v)
{
    if (v <= 0x7Fu) {
        return v;
    }
    if (v >= 0xF1u && v <= 0xF9u) {
        return 1u;
    }
    return 0x7Fu;
}

/* Waits for a CTS flow control. Returns OK with bs and st filled in. */
static obda_isotp_result_t wait_fc(const obda_can_bus_t *bus, const obda_isotp_addr_t *a,
                                   const obda_isotp_config_t *cfg, uint8_t *bs, uint32_t *st)
{
    uint8_t waits = 0u;
    for (;;) {
        uint32_t deadline = bus->now_ms(bus->user) + cfg->n_bs_ms;
        obda_can_frame_t f;
        bool got = false;
        while (next_rx(bus, a, deadline, &f)) {
            if ((f.data[0] >> 4) == PCI_FC && f.dlc >= 3u) {
                got = true;
                break;
            }
            /* anything else from the ECU while we send is ignored (ISO 15765-2) */
        }
        if (!got) {
            return OBDA_ISOTP_TIMEOUT;
        }
        switch (f.data[0] & 0x0Fu) {
        case FS_CTS:
            *bs = f.data[1];
            *st = stmin_ms(f.data[2]);
            return OBDA_ISOTP_OK;
        case FS_WAIT:
            if (++waits > cfg->max_wft) {
                return OBDA_ISOTP_WFT_LIMIT;
            }
            continue;
        case FS_OVFLW:
            return OBDA_ISOTP_FC_OVERFLOW;
        default:
            return OBDA_ISOTP_FC_INVALID;
        }
    }
}

obda_isotp_result_t obda_isotp_send(const obda_can_bus_t *bus, const obda_isotp_addr_t *addr, const uint8_t *data,
                                    size_t len, const obda_isotp_config_t *cfg)
{
    uint8_t b[8];
    if (!obda_can_bus_ok(bus) || addr == NULL || cfg == NULL || data == NULL || len == 0u ||
        len > OBDA_ISOTP_MAX_LEN || !addr_ok(addr) || !cfg_ok(cfg)) {
        return OBDA_ISOTP_INVALID_ARG;
    }
    if (len <= 7u) {
        b[0] = (uint8_t)len;
        memcpy(b + 1, data, len);
        return put(bus, addr, b, len + 1u, cfg->pad);
    }
    b[0] = (uint8_t)(0x10u | (uint8_t)(len >> 8));
    b[1] = (uint8_t)(len & 0xFFu);
    memcpy(b + 2, data, 6u);
    obda_isotp_result_t r = put(bus, addr, b, 8u, cfg->pad);
    if (r != OBDA_ISOTP_OK) {
        return r;
    }
    size_t off = 6u;
    uint8_t sn = 1u;
    uint8_t bs = 0u;
    uint32_t st = 0u;
    r = wait_fc(bus, addr, cfg, &bs, &st);
    if (r != OBDA_ISOTP_OK) {
        return r;
    }
    uint8_t in_block = 0u;
    while (off < len) {
        if (st > 0u) {
            bus->sleep_ms(bus->user, st);
        }
        size_t n = len - off < 7u ? len - off : 7u;
        b[0] = (uint8_t)(0x20u | sn);
        memcpy(b + 1, data + off, n);
        r = put(bus, addr, b, n + 1u, cfg->pad);
        if (r != OBDA_ISOTP_OK) {
            return r;
        }
        off += n;
        sn = (uint8_t)((sn + 1u) & 0x0Fu);
        if (bs > 0u && off < len && ++in_block == bs) {
            in_block = 0u;
            r = wait_fc(bus, addr, cfg, &bs, &st);
            if (r != OBDA_ISOTP_OK) {
                return r;
            }
        }
    }
    return OBDA_ISOTP_OK;
}

obda_isotp_result_t obda_isotp_recv(const obda_can_bus_t *bus, const obda_isotp_addr_t *addr, uint32_t deadline_ms,
                                    uint8_t *buf, size_t cap, size_t *len, const obda_isotp_config_t *cfg)
{
    if (!obda_can_bus_ok(bus) || addr == NULL || cfg == NULL || buf == NULL || len == NULL || cap == 0u ||
        !addr_ok(addr) || !cfg_ok(cfg)) {
        return OBDA_ISOTP_INVALID_ARG;
    }
    *len = 0u;
    obda_can_frame_t f;
    for (;;) {
        if (!next_rx(bus, addr, deadline_ms, &f)) {
            return OBDA_ISOTP_TIMEOUT;
        }
        uint8_t pci = (uint8_t)(f.data[0] >> 4);
        if (pci == PCI_SF) {
            size_t n = f.data[0] & 0x0Fu;
            if (n == 0u || n + 1u > f.dlc) {
                continue; /* malformed */
            }
            if (n > cap) {
                return OBDA_ISOTP_TOO_LONG;
            }
            memcpy(buf, f.data + 1, n);
            *len = n;
            return OBDA_ISOTP_OK;
        }
        if (pci == PCI_FF && f.dlc == 8u) {
            break;
        }
        /* stray CF/FC or malformed first frame: skip */
    }
    size_t total = ((size_t)(f.data[0] & 0x0Fu) << 8) | f.data[1];
    if (total < 8u) {
        return OBDA_ISOTP_SEQUENCE; /* a first frame for a message that fits a single frame */
    }
    uint8_t fc[3];
    if (total > cap) {
        fc[0] = (uint8_t)(0x30u | FS_OVFLW);
        fc[1] = 0u;
        fc[2] = 0u;
        (void)put(bus, addr, fc, 3u, cfg->pad);
        return OBDA_ISOTP_TOO_LONG;
    }
    memcpy(buf, f.data + 2, 6u);
    size_t got = 6u;
    fc[0] = (uint8_t)(0x30u | FS_CTS);
    fc[1] = 0u; /* block size 0: the whole message without further flow control */
    fc[2] = cfg->fc_stmin;
    obda_isotp_result_t r = put(bus, addr, fc, 3u, cfg->pad);
    if (r != OBDA_ISOTP_OK) {
        return r;
    }
    uint8_t sn = 1u;
    while (got < total) {
        uint32_t deadline = bus->now_ms(bus->user) + cfg->n_cr_ms;
        bool have = false;
        while (next_rx(bus, addr, deadline, &f)) {
            if ((f.data[0] >> 4) == PCI_CF) {
                have = true;
                break;
            }
        }
        if (!have) {
            return OBDA_ISOTP_TIMEOUT;
        }
        if ((f.data[0] & 0x0Fu) != sn) {
            return OBDA_ISOTP_SEQUENCE;
        }
        size_t n = total - got < 7u ? total - got : 7u;
        if (f.dlc < n + 1u) {
            return OBDA_ISOTP_SEQUENCE;
        }
        memcpy(buf + got, f.data + 1, n);
        got += n;
        sn = (uint8_t)((sn + 1u) & 0x0Fu);
    }
    *len = total;
    return OBDA_ISOTP_OK;
}
