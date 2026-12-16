/*
 * Cellular modem (LTE Cat-1 + GSM fallback, e.g. SIMCom A7670E). The UART/AT driver,
 * registration, APN, MQTT/TLS, SMS and RI wake are P3-04; this part parses AT responses
 * without hardware.
 */
#pragma once

#include <stdint.h>

#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    OBDA_RAT_NONE = 0,
    OBDA_RAT_GSM,
    OBDA_RAT_LTE,
} obda_modem_rat_t;

/*
 * Parses a "+CSQ: <rssi>,<ber>" line (3GPP TS 27.007) into dBm: 0 -> -113, n -> -113 + 2n,
 * 31 -> -51. rssi 99 ("not known") gives OBDA_ERR_NOT_FOUND; anything malformed gives
 * OBDA_ERR_PARSE. The output is written only on OBDA_OK.
 */
obda_err_t obda_modem_parse_csq(const char *line, int16_t *rssi_dbm);

#ifdef __cplusplus
}
#endif
