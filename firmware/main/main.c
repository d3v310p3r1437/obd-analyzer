/*
 * OBD Assistant telematics firmware: entry point (P3-02 skeleton).
 *
 * The skeleton only boots and reports its version. It deliberately starts no CAN or K-Line
 * traffic (CLAUDE.md rule 4: never wake ECUs while the ignition is off) and opens no network
 * connection. With CONFIG_OBDA_CMD_PIPELINE (default off) it starts the command pipeline
 * (obda_cmd_service.h): NVS keys and counters, verification, interlocks, and the vehicle-state
 * service (obda_vehicle_service.h); it still starts no modem, and nothing reaches the bus unless
 * CONFIG_OBDA_CMD_CAN_EXECUTOR is on as well.
 */
#include <stdio.h>

#include "esp_app_desc.h"
#include "esp_log.h"
#include "obda_cmd.h"
#include "obda_ota.h"
#include "sdkconfig.h"
#if CONFIG_OBDA_CMD_PIPELINE
#include "obda_cmd_service.h"
#include "obda_vehicle_service.h"
#endif

static const char *TAG = "obda";

void app_main(void)
{
    const esp_app_desc_t *desc = esp_app_get_description();
    obda_version_t version;

    if (obda_ota_version_parse(desc->version, &version) != OBDA_OK) {
        /* A build with a malformed version could never be upgraded safely. */
        ESP_LOGE(TAG, "invalid firmware version string");
    } else {
        ESP_LOGI(TAG, "firmware %u.%u.%u (skeleton)", (unsigned)version.major, (unsigned)version.minor,
                 (unsigned)version.patch);
    }

    ESP_LOGI(TAG, "command whitelist: %u entries", (unsigned)OBDA_CMD_COUNT);

#if CONFIG_OBDA_CMD_PIPELINE
    obda_err_t err = obda_cmd_service_start();
    if (err != OBDA_OK) {
        ESP_LOGW(TAG, "remote commands disabled (%d)", (int)err);
    }
    /* After the command service: installs its vehicle hooks (state, STATUS/LOCATE, profile). */
    err = obda_vehicle_service_start();
    if (err != OBDA_OK) {
        ESP_LOGW(TAG, "vehicle state service: %d", (int)err);
    }
#endif
}
