/*
 * K-Line (ISO 9141-2 / ISO 14230 KWP2000) helpers for the L9637D transceiver on OBD pin 7.
 * UART timing, 5-baud and fast init come later; this part is hardware-free.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Checksum byte used by both protocols: the sum of all bytes modulo 256. */
uint8_t obda_kline_checksum(const uint8_t *data, size_t len);

/* True when msg (at least one data byte plus the checksum) ends with a correct checksum. */
bool obda_kline_verify(const uint8_t *msg, size_t len);

#ifdef __cplusplus
}
#endif
