/* SECURITY-REVIEW: vehicle-state service (see obda_vstate.h). */
#include "obda_vstate.h"

#include <stdio.h>
#include <string.h>

#define SID_NEGATIVE 0x7Fu
#define VBAT_MAX_MV 60000u /* command-protocol.md section 8.2 */
#define CFG_MAX_MS 60000u

/* Signals in the order a refresh reads them: speed and ignition decide what else may be read. */
static const obda_signal_kind_t k_read_order[] = {
    OBDA_SIGNAL_VEHICLE_SPEED, OBDA_SIGNAL_IGNITION_ON, OBDA_SIGNAL_GEAR_PARK,
    OBDA_SIGNAL_HOOD_CLOSED,   OBDA_SIGNAL_DOORS_CLOSED, OBDA_SIGNAL_LOCKED,
};

void obda_vs_config_default(obda_vs_config_t *cfg)
{
    if (cfg == NULL) {
        return;
    }
    cfg->refresh_age_ms = OBDA_VS_DEFAULT_REFRESH_AGE_MS;
    cfg->retry_ms = OBDA_VS_DEFAULT_RETRY_MS;
    cfg->source_max_age_ms = OBDA_VS_DEFAULT_SOURCE_MAX_AGE_MS;
    cfg->report_max_age_ms = OBDA_VS_DEFAULT_REPORT_MAX_AGE_MS;
    cfg->fix_max_age_ms = OBDA_VS_DEFAULT_FIX_MAX_AGE_MS;
    cfg->can_reads = false;
}

static bool in_range(uint32_t v, uint32_t max)
{
    return v >= 1u && v <= max;
}

obda_err_t obda_vs_init(obda_vs_t *vs, const obda_vs_config_t *cfg)
{
    if (vs == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    obda_vs_config_t c;
    if (cfg == NULL) {
        obda_vs_config_default(&c);
    } else {
        c = *cfg;
    }
    if (!in_range(c.refresh_age_ms, OBDA_IL_MAX_AGE_CAP_MS) || !in_range(c.retry_ms, CFG_MAX_MS) ||
        !in_range(c.source_max_age_ms, OBDA_IL_MAX_AGE_CAP_MS) || !in_range(c.report_max_age_ms, CFG_MAX_MS) ||
        !in_range(c.fix_max_age_ms, CFG_MAX_MS)) {
        return OBDA_ERR_INVALID_ARG;
    }
    memset(vs, 0, sizeof *vs);
    vs->cfg = c;
    return OBDA_OK;
}

/* ---- profile ---- */

bool obda_vs_read_service_ok(const uint8_t *request, size_t len)
{
    if (request == NULL || len == 0u || len > OBDA_PROFILE_MAX_REQUEST) {
        return false;
    }
    switch (request[0]) {
    case 0x01u:
    case 0x02u:
    case 0x06u:
    case 0x09u:
    case 0x1Au:
    case 0x21u:
    case 0x22u:
        return true;
    default:
        return false;
    }
}

/* SAE J1979 / ISO 15031-5 services 01..0A: "standard OBD requests" of SECURITY.md section 2. */
static bool standard_obd(uint8_t sid)
{
    return sid >= 0x01u && sid <= 0x0Au;
}

static bool signal_ok(const obda_profile_t *p, const obda_profile_signal_t *s)
{
    if (!s->verified || (unsigned)s->kind >= (unsigned)OBDA_SIGNAL_KIND_COUNT || s->ecu >= p->ecu_count || p->ecus == NULL ||
        !p->ecus[s->ecu].verified || !obda_vs_read_service_ok(s->request, s->request_len) || s->bit > 7u ||
        s->offset >= OBDA_VS_RESP_MAX) {
        return false;
    }
    if (s->kind == OBDA_SIGNAL_VEHICLE_SPEED) {
        return s->decode == OBDA_SIGNAL_DECODE_U8_KMH;
    }
    return s->decode == OBDA_SIGNAL_DECODE_FLAG_BIT;
}

bool obda_vs_entry_ok(const obda_profile_entry_t *entry)
{
    if (entry == NULL || entry->profile == NULL || (entry->signal_count > 0u && entry->signals == NULL)) {
        return false;
    }
    bool seen[OBDA_SIGNAL_KIND_COUNT] = {false};
    for (uint8_t i = 0u; i < entry->signal_count; i++) {
        const obda_profile_signal_t *s = &entry->signals[i];
        if (!signal_ok(entry->profile, s) || seen[s->kind]) {
            return false;
        }
        seen[s->kind] = true;
    }
    return true;
}

static void clear_signals(obda_vs_t *vs)
{
    memset(vs->sig, 0, sizeof vs->sig);
    memset(vs->tried, 0, sizeof vs->tried);
    memset(vs->failed, 0, sizeof vs->failed);
    memset(vs->failed_at_ms, 0, sizeof vs->failed_at_ms);
    vs->speed_valid = false;
    vs->speed_kmh_x10 = 0u;
    vs->speed_at_ms = 0u;
}

obda_err_t obda_vs_set_profile(obda_vs_t *vs, const obda_profile_entry_t *entry)
{
    if (vs == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    clear_signals(vs);
    if (entry != NULL && !obda_vs_entry_ok(entry)) {
        vs->entry = NULL;
        return OBDA_ERR_INVALID_ARG;
    }
    vs->entry = entry;
    return OBDA_OK;
}

static const obda_profile_signal_t *find_signal(const obda_profile_entry_t *entry, obda_signal_kind_t kind)
{
    if (entry == NULL) {
        return NULL;
    }
    for (uint8_t i = 0u; i < entry->signal_count; i++) {
        if (entry->signals[i].kind == kind) {
            return &entry->signals[i];
        }
    }
    return NULL;
}

/* ---- sources ---- */

static bool fresh(uint64_t at_ms, uint32_t max_age_ms, uint64_t now_ms)
{
    return at_ms <= now_ms && now_ms - at_ms <= (uint64_t)max_age_ms;
}

obda_err_t obda_vs_on_power(obda_vs_t *vs, const obda_vs_power_t *s)
{
    if (vs == NULL || s == NULL || (vs->power_seen && s->at_ms < vs->power.at_ms)) {
        return OBDA_ERR_INVALID_ARG;
    }
    bool charging = s->battery_valid && obda_power_voltage_band(s->battery_mv) == OBDA_VBAND_CHARGING;
    bool not_charging = s->battery_valid && !charging;

    obda_tristate_t ign = OBDA_UNKNOWN;
    if (s->state == OBDA_POWER_DRIVING) {
        ign = OBDA_YES;
    } else if (not_charging && s->can_active == OBDA_NO) {
        ign = OBDA_NO;
    }
    obda_tristate_t engine = OBDA_UNKNOWN;
    if (charging) {
        engine = OBDA_YES;
    } else if (ign == OBDA_NO) {
        engine = OBDA_NO;
    }

    if (engine == OBDA_NO) {
        bool continues = vs->engine_off_since_valid && fresh(vs->engine_last_ms, vs->cfg.source_max_age_ms, s->at_ms);
        if (!continues) {
            vs->engine_off_since_valid = true;
            vs->engine_off_since_ms = s->at_ms;
        }
        vs->engine_last_ms = s->at_ms;
    } else {
        vs->engine_off_since_valid = false;
    }

    vs->power = *s;
    vs->power_seen = true;
    vs->ign_power = (obda_vs_reading_t){ign, s->at_ms};
    vs->engine_power = (obda_vs_reading_t){engine, s->at_ms};
    vs->charge_power = (obda_vs_reading_t){charging ? OBDA_YES : not_charging ? OBDA_NO : OBDA_UNKNOWN, s->at_ms};
    return OBDA_OK;
}

obda_err_t obda_vs_on_wired(obda_vs_t *vs, obda_vs_wired_t input, obda_tristate_t value, uint64_t at_ms)
{
    if (vs == NULL || (unsigned)input >= (unsigned)OBDA_VS_WIRED_COUNT ||
        (value != OBDA_YES && value != OBDA_NO && value != OBDA_UNKNOWN)) {
        return OBDA_ERR_INVALID_ARG;
    }
    vs->wired[input] = (obda_vs_reading_t){value, value == OBDA_UNKNOWN ? 0u : at_ms};
    if (value != OBDA_UNKNOWN) {
        vs->wired_seen = (uint8_t)(vs->wired_seen | (1u << (unsigned)input));
    }
    if (input == OBDA_VS_WIRED_BRAKE && value == OBDA_YES &&
        (!vs->brake_press_seen || at_ms > vs->brake_press_ms)) {
        vs->brake_press_seen = true;
        vs->brake_press_ms = at_ms;
    }
    return OBDA_OK;
}

obda_err_t obda_vs_on_gnss(obda_vs_t *vs, const obda_gnss_fix_t *fix, uint64_t at_ms)
{
    if (vs == NULL || fix == NULL) {
        return OBDA_ERR_INVALID_ARG;
    }
    vs->fix = *fix;
    if (!fix->valid) {
        vs->fix.speed_valid = false;
    }
    vs->fix_at_ms = at_ms;
    vs->gnss_seen = true;
    return OBDA_OK;
}

/* ---- combination ---- */

static obda_tristate_t reading_value(const obda_vs_reading_t *r, uint32_t max_age_ms, uint64_t now_ms)
{
    if ((r->value != OBDA_YES && r->value != OBDA_NO) || !fresh(r->at_ms, max_age_ms, now_ms)) {
        return OBDA_UNKNOWN;
    }
    return r->value;
}

/* YES when any fresh source says YES, NO when none says YES and one says NO. */
static obda_il_flag_t combine2(const obda_vs_reading_t *a, const obda_vs_reading_t *b, uint32_t max_age_ms,
                               uint64_t now_ms)
{
    obda_tristate_t va = reading_value(a, max_age_ms, now_ms);
    obda_tristate_t vb = reading_value(b, max_age_ms, now_ms);
    obda_il_flag_t out = {OBDA_UNKNOWN, 0u};
    obda_tristate_t want = (va == OBDA_YES || vb == OBDA_YES) ? OBDA_YES
                           : (va == OBDA_NO || vb == OBDA_NO)  ? OBDA_NO
                                                               : OBDA_UNKNOWN;
    if (want == OBDA_UNKNOWN) {
        return out;
    }
    out.value = want;
    /* The time of the newest source that gives this value. */
    if (va == want) {
        out.at_ms = a->at_ms;
    }
    if (vb == want && b->at_ms > out.at_ms) {
        out.at_ms = b->at_ms;
    }
    return out;
}

static obda_il_flag_t ignition_at(const obda_vs_t *vs, uint32_t max_age_ms, uint64_t now_ms)
{
    obda_il_flag_t a = combine2(&vs->ign_power, &vs->sig[OBDA_SIGNAL_IGNITION_ON], max_age_ms, now_ms);
    const obda_vs_reading_t *w = &vs->wired[OBDA_VS_WIRED_IGNITION];
    obda_tristate_t vw = reading_value(w, max_age_ms, now_ms);
    if (vw == OBDA_YES && (a.value != OBDA_YES || w->at_ms > a.at_ms)) {
        return (obda_il_flag_t){OBDA_YES, w->at_ms};
    }
    if (vw == OBDA_NO && a.value == OBDA_UNKNOWN) {
        return (obda_il_flag_t){OBDA_NO, w->at_ms};
    }
    return a;
}

/* Engine NO only together with a combined ignition NO (another source may say it is on). */
static obda_il_flag_t engine_at(const obda_vs_t *vs, uint32_t max_age_ms, uint64_t now_ms)
{
    obda_il_flag_t out = {OBDA_UNKNOWN, 0u};
    obda_tristate_t v = reading_value(&vs->engine_power, max_age_ms, now_ms);
    const obda_vs_reading_t *mod = &vs->wired[OBDA_VS_WIRED_MODULE_RUNNING];
    if (reading_value(mod, max_age_ms, now_ms) == OBDA_YES) {
        out = (obda_il_flag_t){OBDA_YES, mod->at_ms};
        if (v == OBDA_YES && vs->engine_power.at_ms > out.at_ms) {
            out.at_ms = vs->engine_power.at_ms;
        }
        return out;
    }
    obda_il_flag_t ign = ignition_at(vs, max_age_ms, now_ms);
    if (v == OBDA_YES) {
        out = (obda_il_flag_t){OBDA_YES, vs->engine_power.at_ms};
    } else if (v == OBDA_NO && ign.value == OBDA_NO) {
        out = (obda_il_flag_t){OBDA_NO, vs->engine_power.at_ms};
    } else if (reading_value(&vs->charge_power, max_age_ms, now_ms) == OBDA_NO && ign.value == OBDA_NO &&
               reading_value(&vs->wired[OBDA_VS_WIRED_IGNITION], max_age_ms, now_ms) == OBDA_NO) {
        /* No OBD: the ignition wire is off and the voltage is not charging. */
        uint64_t at = vs->charge_power.at_ms;
        out = (obda_il_flag_t){OBDA_NO, at < ign.at_ms ? at : ign.at_ms};
    }
    return out;
}

/* Open wins: NO when any fresh source says NO, YES when one says YES. Without a wired sample the
 * profile signal is returned as read (the interlock judges its age). */
static obda_il_flag_t open_wins(const obda_vs_t *vs, obda_signal_kind_t kind, obda_vs_wired_t wired,
                                uint32_t max_age_ms, uint64_t now_ms)
{
    const obda_vs_reading_t *s = &vs->sig[kind];
    const obda_vs_reading_t *w = &vs->wired[wired];
    if (w->value != OBDA_YES && w->value != OBDA_NO) {
        if (s->value != OBDA_YES && s->value != OBDA_NO) {
            return (obda_il_flag_t){OBDA_UNKNOWN, 0u};
        }
        return (obda_il_flag_t){s->value, s->at_ms};
    }
    obda_tristate_t vs_ = reading_value(s, max_age_ms, now_ms);
    obda_tristate_t vw = reading_value(w, max_age_ms, now_ms);
    if (vw == OBDA_NO || vs_ == OBDA_NO) {
        return (obda_il_flag_t){OBDA_NO, vw == OBDA_NO ? w->at_ms : s->at_ms};
    }
    if (vw == OBDA_YES || vs_ == OBDA_YES) {
        return (obda_il_flag_t){OBDA_YES, vw == OBDA_YES ? w->at_ms : s->at_ms};
    }
    return (obda_il_flag_t){OBDA_UNKNOWN, 0u};
}

static obda_il_flag_t sig_flag(const obda_vs_t *vs, obda_signal_kind_t kind)
{
    const obda_vs_reading_t *r = &vs->sig[kind];
    if (r->value != OBDA_YES && r->value != OBDA_NO) {
        return (obda_il_flag_t){OBDA_UNKNOWN, 0u};
    }
    return (obda_il_flag_t){r->value, r->at_ms};
}

void obda_vs_snapshot(const obda_vs_t *vs, uint64_t now_ms, obda_il_vehicle_t *out)
{
    if (out == NULL) {
        return;
    }
    memset(out, 0, sizeof *out);
    out->power_state = OBDA_POWER_CUTOFF;
    if (vs == NULL) {
        return;
    }
    if (vs->speed_valid) {
        out->vehicle_speed = (obda_il_speed_t){true, vs->speed_kmh_x10, vs->speed_at_ms};
    }
    if (vs->gnss_seen && vs->fix.valid && vs->fix.speed_valid) {
        out->gnss_speed = (obda_il_speed_t){true, vs->fix.speed_kmh_x10, vs->fix_at_ms};
    }
    uint32_t age = vs->cfg.source_max_age_ms;
    out->ignition_on = ignition_at(vs, age, now_ms);
    out->engine_running = engine_at(vs, age, now_ms);
    if (out->engine_running.value == OBDA_NO && vs->engine_off_since_valid) {
        out->engine_off_since_valid = true;
        out->engine_off_since_ms = vs->engine_off_since_ms;
    }
    out->gear_park = sig_flag(vs, OBDA_SIGNAL_GEAR_PARK);
    out->doors_closed = open_wins(vs, OBDA_SIGNAL_DOORS_CLOSED, OBDA_VS_WIRED_DOORS_CLOSED, age, now_ms);
    out->hood_closed = open_wins(vs, OBDA_SIGNAL_HOOD_CLOSED, OBDA_VS_WIRED_HOOD_CLOSED, age, now_ms);
    obda_tristate_t hb = reading_value(&vs->wired[OBDA_VS_WIRED_HANDBRAKE], age, now_ms);
    if (hb != OBDA_UNKNOWN) {
        out->handbrake_on = (obda_il_flag_t){hb, vs->wired[OBDA_VS_WIRED_HANDBRAKE].at_ms};
    }
    obda_tristate_t brake = reading_value(&vs->wired[OBDA_VS_WIRED_BRAKE], age, now_ms);
    if (brake != OBDA_UNKNOWN) {
        out->brake_pressed = (obda_il_flag_t){brake, vs->wired[OBDA_VS_WIRED_BRAKE].at_ms};
    }
    out->brake_press_seen = vs->brake_press_seen;
    out->brake_press_ms = vs->brake_press_ms;
    obda_tristate_t mod = reading_value(&vs->wired[OBDA_VS_WIRED_MODULE_RUNNING], age, now_ms);
    if (mod != OBDA_UNKNOWN) {
        out->module_running = (obda_il_flag_t){mod, vs->wired[OBDA_VS_WIRED_MODULE_RUNNING].at_ms};
    }
    uint8_t sources = 0u;
    if (vs->cfg.can_reads && find_signal(vs->entry, OBDA_SIGNAL_VEHICLE_SPEED) != NULL) {
        sources |= OBDA_IL_SRC_CAR_SPEED;
    }
    if (vs->gnss_seen) {
        sources |= OBDA_IL_SRC_GNSS;
    }
    if ((vs->wired_seen & (1u << (unsigned)OBDA_VS_WIRED_BRAKE)) != 0u) {
        sources |= OBDA_IL_SRC_BRAKE;
    }
    out->sources = sources;
    if (vs->power_seen) {
        out->battery_valid = vs->power.battery_valid;
        out->battery_mv = vs->power.battery_valid ? vs->power.battery_mv : 0u;
        out->battery_at_ms = vs->power.at_ms;
        out->power_state = vs->power.state;
    }
}

/* ---- reads ---- */

bool obda_vs_power_allows_reads(const obda_vs_t *vs, uint64_t now_ms)
{
    return vs != NULL && vs->power_seen && vs->power.state == OBDA_POWER_DRIVING &&
           fresh(vs->power.at_ms, vs->cfg.source_max_age_ms, now_ms);
}

bool obda_vs_reads_allowed(const obda_vs_t *vs, uint64_t now_ms)
{
    return vs != NULL && vs->entry != NULL && obda_vs_power_allows_reads(vs, now_ms);
}

static bool due(const obda_vs_t *vs, obda_signal_kind_t kind, uint64_t now_ms)
{
    if (vs->failed[kind]) {
        uint64_t at = vs->failed_at_ms[kind];
        return at > now_ms || now_ms - at >= (uint64_t)vs->cfg.retry_ms;
    }
    if (!vs->tried[kind]) {
        return true;
    }
    uint64_t at = kind == OBDA_SIGNAL_VEHICLE_SPEED ? vs->speed_at_ms : vs->sig[kind].at_ms;
    return !(at <= now_ms && now_ms - at < (uint64_t)vs->cfg.refresh_age_ms);
}

/* A non-OBD service only while nothing fresh says the engine runs or the car moves. */
static bool nonstandard_allowed(const obda_vs_t *vs, uint64_t now_ms)
{
    obda_il_vehicle_t snap;
    obda_vs_snapshot(vs, now_ms, &snap);
    if (snap.engine_running.value == OBDA_YES) {
        return false;
    }
    obda_il_config_t il;
    obda_il_config_default(&il);
    return obda_il_speed_state(&snap, &il, now_ms) != OBDA_IL_SPEED_STATE_MOVING;
}

/* Positive response that echoes the request's parameter bytes; the value at s->offset. */
static bool decode(const obda_profile_signal_t *s, const uint8_t *resp, size_t n, uint8_t *raw)
{
    if (n < s->request_len || n == 0u || resp[0] == SID_NEGATIVE || resp[0] != (uint8_t)(s->request[0] + 0x40u)) {
        return false;
    }
    if (s->request_len > 1u && memcmp(resp + 1, s->request + 1, (size_t)s->request_len - 1u) != 0) {
        return false;
    }
    if ((size_t)s->offset >= n) {
        return false;
    }
    *raw = resp[s->offset];
    return true;
}

static void set_failed(obda_vs_t *vs, obda_signal_kind_t kind, uint64_t at_ms)
{
    vs->tried[kind] = true;
    vs->failed[kind] = true;
    vs->failed_at_ms[kind] = at_ms;
    if (kind == OBDA_SIGNAL_VEHICLE_SPEED) {
        vs->speed_valid = false;
        vs->speed_at_ms = at_ms;
    } else {
        vs->sig[kind] = (obda_vs_reading_t){OBDA_UNKNOWN, at_ms};
    }
}

static void set_value(obda_vs_t *vs, const obda_profile_signal_t *s, uint8_t raw, uint64_t at_ms)
{
    vs->tried[s->kind] = true;
    vs->failed[s->kind] = false;
    if (s->kind == OBDA_SIGNAL_VEHICLE_SPEED) {
        vs->speed_valid = true;
        vs->speed_kmh_x10 = (uint16_t)(raw * 10u);
        vs->speed_at_ms = at_ms;
    } else {
        bool bit = (((unsigned)raw >> s->bit) & 1u) != 0u;
        vs->sig[s->kind] = (obda_vs_reading_t){bit ? OBDA_YES : OBDA_NO, at_ms};
    }
}

uint16_t obda_vs_refresh(obda_vs_t *vs, const obda_vs_reader_t *reader, uint64_t now_ms)
{
    if (vs == NULL) {
        return 0u;
    }
    vs->requests = 0u;
    if (reader == NULL || reader->begin == NULL || reader->end == NULL || reader->read == NULL ||
        reader->mono_ms == NULL || !obda_vs_reads_allowed(vs, now_ms)) {
        return 0u;
    }
    bool began = false;
    for (size_t i = 0u; i < sizeof k_read_order / sizeof k_read_order[0]; i++) {
        obda_signal_kind_t kind = k_read_order[i];
        const obda_profile_signal_t *s = find_signal(vs->entry, kind);
        if (s == NULL || !due(vs, kind, now_ms)) {
            continue;
        }
        uint64_t t = reader->mono_ms(reader->user);
        if (t < now_ms) {
            t = now_ms;
        }
        /* Re-check before each request: an earlier read may have shown motion or engine. */
        if (!obda_vs_reads_allowed(vs, t) || (!standard_obd(s->request[0]) && !nonstandard_allowed(vs, t))) {
            continue;
        }
        if (!began) {
            if (reader->begin(reader->user) != OBDA_OK) {
                break; /* bus busy: nothing read, values keep their old times */
            }
            began = true;
        }
        const obda_profile_ecu_t *ecu = &vs->entry->profile->ecus[s->ecu];
        uint8_t resp[OBDA_VS_RESP_MAX];
        size_t n = 0u;
        obda_err_t err = reader->read(reader->user, ecu, s->request, s->request_len, resp, sizeof resp, &n);
        vs->requests++;
        uint8_t raw = 0u;
        if (err != OBDA_OK || n > sizeof resp || !decode(s, resp, n, &raw)) {
            set_failed(vs, kind, t);
        } else {
            set_value(vs, s, raw, t);
        }
    }
    if (began) {
        reader->end(reader->user);
    }
    return vs->requests;
}

/* ---- STATUS / LOCATE ---- */

static void add_field(obda_pipe_exec_result_t *out, const char *key, bool is_bool, int64_t value)
{
    if (out->field_count >= OBDA_PIPE_FIELDS_MAX) {
        return;
    }
    obda_pipe_field_t *f = &out->fields[out->field_count++];
    memset(f, 0, sizeof *f);
    (void)snprintf(f->key, sizeof f->key, "%s", key);
    f->is_bool = is_bool;
    f->value = value;
}

/* Appends ",<text>" (or "<text>" first) to the SMS data. */
static void add_sms(obda_pipe_exec_result_t *out, const char *text)
{
    size_t len = strlen(out->data);
    (void)snprintf(out->data + len, sizeof out->data - len, "%s%s", len > 0u ? "," : "", text);
}

static bool any_signal_seen(const obda_vs_t *vs)
{
    for (size_t k = 0u; k < (size_t)OBDA_SIGNAL_KIND_COUNT; k++) {
        if (vs->tried[k]) {
            return true;
        }
    }
    return false;
}

static void report_status(const obda_vs_t *vs, uint64_t now_ms, obda_pipe_exec_result_t *out)
{
    uint32_t age = vs->cfg.report_max_age_ms;
    if (!vs->power_seen && !any_signal_seen(vs)) {
        out->status = OBDA_SMS_STATUS_UNSUPPORTED;
        return;
    }
    char text[16];
    if (vs->power_seen && vs->power.battery_valid && vs->power.battery_mv <= VBAT_MAX_MV &&
        fresh(vs->power.at_ms, age, now_ms)) {
        uint32_t mv = vs->power.battery_mv;
        add_field(out, "vbat_mv", false, (int64_t)mv);
        uint32_t dv = (mv + 50u) / 100u; /* 0.1 V, rounded */
        (void)snprintf(text, sizeof text, "v%lu.%lu", (unsigned long)(dv / 10u), (unsigned long)(dv % 10u));
        add_sms(out, text);
    }
    obda_tristate_t locked = reading_value(&vs->sig[OBDA_SIGNAL_LOCKED], age, now_ms);
    if (locked != OBDA_UNKNOWN) {
        add_field(out, "locked", true, locked == OBDA_YES ? 1 : 0);
        add_sms(out, locked == OBDA_YES ? "L1" : "L0");
    }
    obda_il_flag_t engine = engine_at(vs, age, now_ms);
    if (engine.value != OBDA_UNKNOWN) {
        add_field(out, "engine", true, engine.value == OBDA_YES ? 1 : 0);
        add_sms(out, engine.value == OBDA_YES ? "E1" : "E0");
    }
    obda_il_flag_t ign = ignition_at(vs, age, now_ms);
    if (ign.value != OBDA_UNKNOWN) {
        add_field(out, "ignition", true, ign.value == OBDA_YES ? 1 : 0); /* MQTT only */
    }
    out->status = out->field_count > 0u ? OBDA_SMS_STATUS_OK : OBDA_SMS_STATUS_BUSY;
}

/* 1e-7 degrees -> "[-]D.DDDD" (4 decimals, rounded half away from zero). */
static void degrees_e4(int32_t e7, char *buf, size_t cap)
{
    uint32_t mag = e7 < 0 ? (uint32_t)(-(int64_t)e7) : (uint32_t)e7;
    uint32_t e4 = (mag + 500u) / 1000u;
    (void)snprintf(buf, cap, "%s%lu.%04lu", (e7 < 0 && e4 != 0u) ? "-" : "", (unsigned long)(e4 / 10000u),
                   (unsigned long)(e4 % 10000u));
}

static void report_locate(const obda_vs_t *vs, uint64_t now_ms, obda_pipe_exec_result_t *out)
{
    if (!vs->gnss_seen) {
        out->status = OBDA_SMS_STATUS_UNSUPPORTED;
        return;
    }
    if (!vs->fix.valid || !fresh(vs->fix_at_ms, vs->cfg.fix_max_age_ms, now_ms)) {
        out->status = OBDA_SMS_STATUS_BUSY;
        return;
    }
    add_field(out, "lat_e7", false, vs->fix.lat_e7);
    add_field(out, "lon_e7", false, vs->fix.lon_e7);
    char lat[16];
    char lon[16];
    degrees_e4(vs->fix.lat_e7, lat, sizeof lat);
    degrees_e4(vs->fix.lon_e7, lon, sizeof lon);
    (void)snprintf(out->data, sizeof out->data, "%s,%s", lat, lon);
    out->status = OBDA_SMS_STATUS_OK;
}

void obda_vs_report(const obda_vs_t *vs, obda_cmd_id_t cmd, uint64_t now_ms, obda_pipe_exec_result_t *out)
{
    if (out == NULL) {
        return;
    }
    memset(out, 0, sizeof *out);
    out->status = OBDA_SMS_STATUS_UNSUPPORTED;
    if (vs == NULL) {
        return;
    }
    if (cmd == OBDA_CMD_STATUS) {
        report_status(vs, now_ms, out);
    } else if (cmd == OBDA_CMD_LOCATE) {
        report_locate(vs, now_ms, out);
    }
}
