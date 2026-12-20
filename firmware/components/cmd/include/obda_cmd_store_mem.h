/*
 * In-memory store for the command pipeline (host tests, simulator). SECURITY-REVIEW.
 *
 * Keeps the same split as the device store (obda_cmd_store_nvs.h): a durable copy that survives
 * obda_pipe_init after a "reboot" and a volatile copy that a test can drop to simulate a cold
 * boot (obda_store_mem_cold_boot) or keep to simulate a deep-sleep wake. Failure switches let a
 * test make a load or a save fail. No keys live in the repository: a test copies them in from
 * docs/specs/test-vectors.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "obda_cmd_pipeline.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    bool has_keys;
    obda_pipe_keys_t keys;
    bool has_durable;
    obda_pipe_durable_t durable;
    bool has_volatile;
    obda_pipe_volatile_t vol;
    /* failure injection */
    bool fail_load_durable; /* load_durable returns OBDA_ERR_PARSE */
    bool fail_save;         /* save_durable returns OBDA_ERR_INVALID_ARG and keeps the old copy */
    uint32_t fail_parts;    /* the same for a save that names any of these OBDA_PIPE_SAVE_* bits */
    /* counters for tests */
    unsigned durable_saves;
    unsigned volatile_saves;
    uint32_t last_parts;
} obda_store_mem_t;

/* Empty store: no keys, nothing saved yet. */
void obda_store_mem_init(obda_store_mem_t *mem);

/* Drops the volatile copy (power loss / cold boot). */
void obda_store_mem_cold_boot(obda_store_mem_t *mem);

/* Fills the store port of a pipeline config. */
void obda_store_mem_port(obda_store_mem_t *mem, obda_pipe_store_t *port);

#ifdef __cplusplus
}
#endif
