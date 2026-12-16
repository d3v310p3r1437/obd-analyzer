/* Field checks shared by the SMS and MQTT parsers (command-protocol.md section 6). Private. */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* [A-Za-z0-9_-]{1,64}: device_id, user_id (never contains the '|' MAC/HKDF separator). */
bool obda_v_is_id(const char *s, size_t n);

/* [0-9a-z]{1,8} */
bool obda_v_is_kid(const char *s, size_t n);

/* Canonical unsigned decimal u32: no sign, no leading zeros, at most 4294967295. */
bool obda_v_parse_u32(const char *s, size_t n, uint32_t *out);

/* The uuid accepted by zod 4 z.uuid(): RFC 9562 version 1-8 and variant 10xx, or the nil / max uuid. */
bool obda_v_is_uuid(const char *s, size_t n);
