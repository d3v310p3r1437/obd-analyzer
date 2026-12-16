#include "obda_can.h"

#include <stddef.h>

bool obda_can_is_obd_response_id(uint32_t id, bool extended)
{
    if (extended) {
        return (id & 0x1FFFFF00u) == 0x18DAF100u;
    }
    return id >= 0x7E8u && id <= 0x7EFu;
}

obda_err_t obda_can_rate_init(obda_can_rate_t *rate, uint32_t max_per_sec)
{
    if (rate == NULL || max_per_sec == 0u || max_per_sec > OBDA_CAN_MAX_REQUESTS_PER_SEC) {
        return OBDA_ERR_INVALID_ARG;
    }
    /* Round up so the limit can never be exceeded. */
    rate->min_interval_ms = (1000u + max_per_sec - 1u) / max_per_sec;
    rate->last_ms = 0u;
    rate->has_last = false;
    return OBDA_OK;
}

obda_err_t obda_can_rate_try(obda_can_rate_t *rate, uint32_t now_ms)
{
    if (rate == NULL || rate->min_interval_ms == 0u) {
        return OBDA_ERR_INVALID_ARG;
    }
    /* Unsigned subtraction keeps working across a clock wrap. */
    if (rate->has_last && (uint32_t)(now_ms - rate->last_ms) < rate->min_interval_ms) {
        return OBDA_ERR_RATE_LIMITED;
    }
    rate->last_ms = now_ms;
    rate->has_last = true;
    return OBDA_OK;
}
