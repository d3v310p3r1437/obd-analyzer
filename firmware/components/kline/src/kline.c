#include "obda_kline.h"

uint8_t obda_kline_checksum(const uint8_t *data, size_t len)
{
    uint8_t sum = 0u;
    if (data == NULL) {
        return 0u;
    }
    for (size_t i = 0; i < len; i++) {
        sum = (uint8_t)(sum + data[i]);
    }
    return sum;
}

bool obda_kline_verify(const uint8_t *msg, size_t len)
{
    if (msg == NULL || len < 2u) {
        return false;
    }
    return obda_kline_checksum(msg, len - 1u) == msg[len - 1u];
}
