/*
 * ESP-IDF store for the command pipeline (obda_cmd_pipeline.h). SECURITY-REVIEW.
 * Built by idf.py only; the host tests use obda_cmd_store_mem.h, which keeps the same rules.
 *
 * Durable part, NVS namespace "obda_cmd" in the default "nvs" partition:
 *   "ver"   u32   OBDA_PIPE_STORE_VERSION, written with the first save
 *   "kids"  blob  kid table with the SMS counters (OBDA_PIPE_SAVE_KIDS)
 *   "mctr"  u32   last accepted MQTT server counter (OBDA_PIPE_SAVE_MQTT)
 *   "cache" blob  cmd_id cache (OBDA_PIPE_SAVE_CACHE)
 * Every save ends with nvs_commit before it returns OBDA_OK. Nothing in the namespace = first
 * boot (empty kid table, counter 0). "ver" present but an entry missing, of the wrong size or
 * of another version = unreadable: the pipeline then refuses to start rather than forget a
 * counter. The partition is never erased by this code (an erase would reopen old counters).
 *
 * Keys, NVS namespace "obda_keys" (written at the factory, read only here; never in the repo):
 *   "k_dev"    blob 32  device SMS key K_dev
 *   "srv_pk0"  blob 65  pinned server ECDSA P-256 key (uncompressed SEC1)
 *   "srv_pk1"  blob 65  optional second key during a rotation
 *   "dev_id"   string   device_id
 * Release builds must use NVS encryption (docs/OWNER-ACTIONS.md, SECURITY.md section 4).
 *
 * Volatile part: RTC_NOINIT memory with a CRC-32, kept across deep sleep and software resets,
 * treated as lost after a power-on or brown-out reset or a CRC mismatch (cold boot: the pipeline
 * then rebuilds limits and history on the safe side).
 */
#pragma once

#include "obda_cmd_pipeline.h"
#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Fills the store port. nvs_flash_init() must have succeeded before obda_pipe_init. */
void obda_store_nvs_port(obda_pipe_store_t *port);

#ifdef __cplusplus
}
#endif
