/* SECURITY-REVIEW: NVS + RTC store for the command pipeline (ESP-IDF only, see obda_cmd_store_nvs.h). */
#include "obda_cmd_store_nvs.h"

#include <string.h>

#include "esp_attr.h"
#include "esp_rom_crc.h"
#include "esp_system.h"
#include "nvs.h"

#define NS_STATE "obda_cmd"
#define NS_KEYS "obda_keys"

typedef struct {
    obda_pipe_cache_entry_t cache[OBDA_PIPE_CMD_CACHE];
    uint8_t next;
} cache_blob_t;

/* load_kids tells a version 2 kid table from a version 3 one by the blob size. */
_Static_assert(sizeof(obda_pipe_kid_t) != sizeof(obda_pipe_kid_v2_t), "kid rows of store versions 2 and 3 differ in size");

static RTC_NOINIT_ATTR obda_pipe_volatile_t s_rtc_vol;
static RTC_NOINIT_ATTR uint32_t s_rtc_crc;

static void wipe(void *p, size_t n)
{
    volatile uint8_t *v = p;
    while (n-- > 0u) {
        *v++ = 0u;
    }
}

/* Reads a blob of exactly len bytes. ESP_ERR_NVS_NOT_FOUND passes through, a size mismatch is
 * ESP_ERR_NVS_INVALID_LENGTH. */
static esp_err_t get_exact(nvs_handle_t h, const char *key, void *out, size_t len)
{
    size_t got = 0u;
    esp_err_t err = nvs_get_blob(h, key, NULL, &got);
    if (err != ESP_OK) {
        return err;
    }
    if (got != len) {
        return ESP_ERR_NVS_INVALID_LENGTH;
    }
    return nvs_get_blob(h, key, out, &got);
}

static obda_err_t load_keys(void *user, obda_pipe_keys_t *out)
{
    (void)user;
    memset(out, 0, sizeof *out);
    nvs_handle_t h;
    if (nvs_open(NS_KEYS, NVS_READONLY, &h) != ESP_OK) {
        return OBDA_ERR_NOT_FOUND;
    }
    obda_err_t result = OBDA_ERR_NOT_FOUND;
    size_t id_len = sizeof out->device_id;
    if (get_exact(h, "k_dev", out->k_dev, sizeof out->k_dev) == ESP_OK &&
        get_exact(h, "srv_pk0", out->server_pks[0], sizeof out->server_pks[0]) == ESP_OK &&
        nvs_get_str(h, "dev_id", out->device_id, &id_len) == ESP_OK) {
        out->server_pk_count = 1u;
        esp_err_t second = get_exact(h, "srv_pk1", out->server_pks[1], sizeof out->server_pks[1]);
        if (second == ESP_OK) {
            out->server_pk_count = 2u;
            result = OBDA_OK;
        } else if (second == ESP_ERR_NVS_NOT_FOUND) {
            result = OBDA_OK;
        }
    }
    nvs_close(h);
    if (result != OBDA_OK) {
        wipe(out, sizeof *out);
    }
    return result;
}

/* Kid table version (command-protocol.md section 9): absent on a store written before the sync = 0. */
static bool load_kver(nvs_handle_t h, uint32_t *out)
{
    esp_err_t err = nvs_get_u32(h, "kver", out);
    if (err == ESP_ERR_NVS_NOT_FOUND) {
        *out = 0u;
        return true;
    }
    return err == ESP_OK;
}

/* Signed time floor (command-protocol.md section 10.1): absent on a store written before it = 0. */
static bool load_tfloor(nvs_handle_t h, uint32_t *out)
{
    esp_err_t err = nvs_get_u32(h, "tfloor", out);
    if (err == ESP_ERR_NVS_NOT_FOUND) {
        *out = 0u;
        return true;
    }
    return err == ESP_OK;
}

/*
 * The kid table: version 3 rows as they are, or version 2 rows converted (obda_pipe_kids_from_v2). A
 * store whose "ver" still says 2 may already hold version 3 rows when a power loss came between the first
 * version 3 save of "kids" and of "ver" (save_durable rewrites both): the blob size tells which.
 */
static bool load_kids(nvs_handle_t h, uint32_t ver, obda_pipe_kid_t out[OBDA_PIPE_MAX_KIDS])
{
    size_t got = 0u;
    if (nvs_get_blob(h, "kids", NULL, &got) != ESP_OK) {
        return false;
    }
    if (got == sizeof(obda_pipe_kid_t) * OBDA_PIPE_MAX_KIDS) {
        return get_exact(h, "kids", out, got) == ESP_OK;
    }
    if (ver != 2u || got != sizeof(obda_pipe_kid_v2_t) * OBDA_PIPE_MAX_KIDS) {
        return false;
    }
    static obda_pipe_kid_v2_t old[OBDA_PIPE_MAX_KIDS]; /* modem task only; not on its stack */
    bool ok = get_exact(h, "kids", old, sizeof old) == ESP_OK;
    if (ok) {
        obda_pipe_kids_from_v2(old, out);
    }
    wipe(old, sizeof old);
    return ok;
}

static obda_err_t load_durable(void *user, obda_pipe_durable_t *out)
{
    (void)user;
    memset(out, 0, sizeof *out);
    nvs_handle_t h;
    esp_err_t err = nvs_open(NS_STATE, NVS_READONLY, &h);
    if (err == ESP_ERR_NVS_NOT_FOUND) {
        return OBDA_ERR_NOT_FOUND; /* namespace never written: first boot */
    }
    if (err != ESP_OK) {
        return OBDA_ERR_PARSE;
    }
    uint32_t ver = 0u;
    err = nvs_get_u32(h, "ver", &ver);
    if (err == ESP_ERR_NVS_NOT_FOUND) {
        /* No version: only a namespace without any of our entries counts as a first boot. */
        size_t len = 0u;
        uint32_t ctr = 0u;
        bool any = nvs_get_blob(h, "kids", NULL, &len) != ESP_ERR_NVS_NOT_FOUND ||
                   nvs_get_u32(h, "mctr", &ctr) != ESP_ERR_NVS_NOT_FOUND ||
                   nvs_get_blob(h, "cache", NULL, &len) != ESP_ERR_NVS_NOT_FOUND;
        nvs_close(h);
        return any ? OBDA_ERR_PARSE : OBDA_ERR_NOT_FOUND;
    }
    obda_err_t result = OBDA_ERR_PARSE;
    cache_blob_t cache;
    if (err == ESP_OK && (ver == OBDA_PIPE_STORE_VERSION || ver == 2u) && load_kids(h, ver, out->kids) &&
        nvs_get_u32(h, "mctr", &out->mqtt_last_ctr) == ESP_OK &&
        get_exact(h, "cache", &cache, sizeof cache) == ESP_OK && load_kver(h, &out->kid_table_ver) &&
        load_tfloor(h, &out->time_floor)) {
        out->version = OBDA_PIPE_STORE_VERSION; /* version 2 is converted; the next save writes version 3 */
        memcpy(out->cache, cache.cache, sizeof out->cache);
        out->cache_next = cache.next;
        result = OBDA_OK; /* obda_pipe_init checks the contents */
    }
    nvs_close(h);
    return result;
}

static obda_err_t save_durable(void *user, const obda_pipe_durable_t *state, uint32_t parts)
{
    (void)user;
    nvs_handle_t h;
    if (nvs_open(NS_STATE, NVS_READWRITE, &h) != ESP_OK) {
        return OBDA_ERR_INVALID_ARG;
    }
    uint32_t ver = 0u;
    esp_err_t got_ver = nvs_get_u32(h, "ver", &ver);
    bool first = got_ver == ESP_ERR_NVS_NOT_FOUND;
    /* First save, or a store of an older version (converted on load): everything, then "ver". */
    bool rewrite = first || (got_ver == ESP_OK && ver != OBDA_PIPE_STORE_VERSION);
    if (rewrite) {
        parts = OBDA_PIPE_SAVE_ALL;
    }
    esp_err_t err = ESP_OK;
    if (err == ESP_OK && (parts & OBDA_PIPE_SAVE_KIDS) != 0u) {
        err = nvs_set_blob(h, "kids", state->kids, sizeof state->kids);
    }
    if (err == ESP_OK && (parts & OBDA_PIPE_SAVE_MQTT) != 0u) {
        err = nvs_set_u32(h, "mctr", state->mqtt_last_ctr);
    }
    if (err == ESP_OK && (parts & OBDA_PIPE_SAVE_CACHE) != 0u) {
        cache_blob_t cache;
        memcpy(cache.cache, state->cache, sizeof cache.cache);
        cache.next = state->cache_next;
        err = nvs_set_blob(h, "cache", &cache, sizeof cache);
    }
    /* After "kids" (and committed separately by the pipeline): never a version for an older table. */
    if (err == ESP_OK && (parts & OBDA_PIPE_SAVE_KVER) != 0u) {
        err = nvs_set_u32(h, "kver", state->kid_table_ver);
    }
    if (err == ESP_OK && (parts & OBDA_PIPE_SAVE_FLOOR) != 0u) {
        err = nvs_set_u32(h, "tfloor", state->time_floor);
    }
    if (err == ESP_OK && rewrite) {
        err = nvs_set_u32(h, "ver", OBDA_PIPE_STORE_VERSION);
    }
    if (err == ESP_OK) {
        err = nvs_commit(h); /* on flash before the pipeline runs anything */
    }
    nvs_close(h);
    return err == ESP_OK ? OBDA_OK : OBDA_ERR_INVALID_ARG;
}

static bool load_volatile(void *user, obda_pipe_volatile_t *out)
{
    (void)user;
    esp_reset_reason_t why = esp_reset_reason();
    bool kept = why != ESP_RST_POWERON && why != ESP_RST_BROWNOUT && why != ESP_RST_UNKNOWN &&
                esp_rom_crc32_le(0u, (const uint8_t *)&s_rtc_vol, (uint32_t)sizeof s_rtc_vol) == s_rtc_crc;
    if (!kept) {
        memset(out, 0, sizeof *out);
        return false;
    }
    *out = s_rtc_vol;
    return true;
}

static void save_volatile(void *user, const obda_pipe_volatile_t *state)
{
    (void)user;
    s_rtc_vol = *state;
    s_rtc_crc = esp_rom_crc32_le(0u, (const uint8_t *)&s_rtc_vol, (uint32_t)sizeof s_rtc_vol);
}

void obda_store_nvs_port(obda_pipe_store_t *port)
{
    if (port == NULL) {
        return;
    }
    port->user = NULL;
    port->load_keys = load_keys;
    port->load_durable = load_durable;
    port->save_durable = save_durable;
    port->load_volatile = load_volatile;
    port->save_volatile = save_volatile;
}
