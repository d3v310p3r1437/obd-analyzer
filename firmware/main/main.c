/*
 * OBD Assistant telematics firmware: entry point (P3-02 skeleton).
 *
 * The skeleton only boots and reports its version. It deliberately starts no CAN or K-Line
 * traffic (CLAUDE.md rule 4: never wake ECUs while the ignition is off), opens no network
 * connection and accepts no commands. Those arrive with P3-03 (power), P3-04 (modem) and
 * P3-05 (protocol).
 */
#include <stdio.h>

#include "esp_app_desc.h"
#include "esp_log.h"
#include "obda_cmd.h"
#include "obda_ota.h"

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
}
