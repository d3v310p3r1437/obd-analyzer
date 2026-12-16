/*
 * OTA policy. Signed images, A/B slots and boot rollback are handled by ESP-IDF
 * (partitions.csv, CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE, Secure Boot v2 in release).
 * This part enforces "no downgrade" (SECURITY.md section 5) on the version string, before
 * a download starts. Release builds should also use the eFuse secure version
 * (anti-rollback), which needs the owner's release setup.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    uint16_t major;
    uint16_t minor;
    uint16_t patch;
} obda_version_t;

/*
 * Strict "MAJOR.MINOR.PATCH": decimal, no sign, no leading zeros (except "0"), each part at
 * most 65535, nothing before or after. Anything else is OBDA_ERR_PARSE and leaves *out untouched.
 */
obda_err_t obda_ota_version_parse(const char *text, obda_version_t *out);

/* <0, 0 or >0 like strcmp. */
int obda_ota_version_cmp(const obda_version_t *a, const obda_version_t *b);

/* True only when candidate is strictly newer than running: downgrades and re-installs are refused. */
bool obda_ota_upgrade_allowed(const obda_version_t *running, const obda_version_t *candidate);

#ifdef __cplusplus
}
#endif
