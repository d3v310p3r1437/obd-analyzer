/* SECURITY-REVIEW: in-memory pipeline store (host tests). */
#include "obda_cmd_store_mem.h"

#include <string.h>

void obda_store_mem_init(obda_store_mem_t *mem)
{
    if (mem != NULL) {
        memset(mem, 0, sizeof *mem);
    }
}

void obda_store_mem_cold_boot(obda_store_mem_t *mem)
{
    if (mem != NULL) {
        mem->has_volatile = false;
        memset(&mem->vol, 0, sizeof mem->vol);
    }
}

static obda_err_t load_keys(void *user, obda_pipe_keys_t *out)
{
    obda_store_mem_t *mem = user;
    if (!mem->has_keys) {
        return OBDA_ERR_NOT_FOUND;
    }
    *out = mem->keys;
    return OBDA_OK;
}

static obda_err_t load_durable(void *user, obda_pipe_durable_t *out)
{
    obda_store_mem_t *mem = user;
    if (mem->fail_load_durable) {
        return OBDA_ERR_PARSE;
    }
    if (!mem->has_durable) {
        return OBDA_ERR_NOT_FOUND;
    }
    *out = mem->durable;
    return OBDA_OK;
}

static obda_err_t save_durable(void *user, const obda_pipe_durable_t *state, uint32_t parts)
{
    obda_store_mem_t *mem = user;
    if (mem->fail_save || (parts & mem->fail_parts) != 0u) {
        return OBDA_ERR_INVALID_ARG;
    }
    /* Only the named parts reach "flash", like the NVS store's separate blobs. */
    if (!mem->has_durable) {
        memset(&mem->durable, 0, sizeof mem->durable);
        mem->durable.version = state->version;
        mem->has_durable = true;
    }
    if ((parts & OBDA_PIPE_SAVE_KIDS) != 0u) {
        memcpy(mem->durable.kids, state->kids, sizeof mem->durable.kids);
    }
    if ((parts & OBDA_PIPE_SAVE_MQTT) != 0u) {
        mem->durable.mqtt_last_ctr = state->mqtt_last_ctr;
    }
    if ((parts & OBDA_PIPE_SAVE_CACHE) != 0u) {
        memcpy(mem->durable.cache, state->cache, sizeof mem->durable.cache);
        mem->durable.cache_next = state->cache_next;
    }
    if ((parts & OBDA_PIPE_SAVE_KVER) != 0u) {
        mem->durable.kid_table_ver = state->kid_table_ver;
    }
    if ((parts & OBDA_PIPE_SAVE_FLOOR) != 0u) {
        mem->durable.time_floor = state->time_floor;
    }
    mem->durable.version = state->version;
    mem->durable_saves++;
    mem->last_parts = parts;
    return OBDA_OK;
}

static bool load_volatile(void *user, obda_pipe_volatile_t *out)
{
    obda_store_mem_t *mem = user;
    if (!mem->has_volatile) {
        memset(out, 0, sizeof *out);
        return false;
    }
    *out = mem->vol;
    return true;
}

static void save_volatile(void *user, const obda_pipe_volatile_t *state)
{
    obda_store_mem_t *mem = user;
    mem->vol = *state;
    mem->has_volatile = true;
    mem->volatile_saves++;
}

void obda_store_mem_port(obda_store_mem_t *mem, obda_pipe_store_t *port)
{
    if (port == NULL) {
        return;
    }
    port->user = mem;
    port->load_keys = load_keys;
    port->load_durable = load_durable;
    port->save_durable = save_durable;
    port->load_volatile = load_volatile;
    port->save_volatile = save_volatile;
}
