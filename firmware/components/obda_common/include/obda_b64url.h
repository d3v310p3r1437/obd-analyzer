/*
 * base64url (RFC 4648 section 5) without padding, as used by the command protocol for SMS MACs
 * and MQTT signatures. This is an encoding, not cryptography.
 *
 * Decoding is strict and canonical, exactly like packages/core base64urlDecode: only the
 * [A-Za-z0-9_-] alphabet, no padding, no whitespace, a length that is not 1 mod 4, and the unused
 * low bits of the last character must be zero. Anything else is OBDA_ERR_PARSE, so every byte
 * string has exactly one accepted text form.
 */
#pragma once

#include <stddef.h>
#include <stdint.h>

#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Characters needed to encode len bytes (no padding, no NUL). */
#define OBDA_B64URL_ENCODED_LEN(len) ((((len) / 3u) * 4u) + ((((len) % 3u) * 4u + 2u) / 3u))

/*
 * Encodes len bytes into out (cap chars). Writes a terminating NUL when there is room for it.
 * OBDA_ERR_INVALID_ARG when out is too small for the encoded text.
 */
obda_err_t obda_b64url_encode(const uint8_t *in, size_t len, char *out, size_t cap, size_t *out_len);

/*
 * Decodes text_len chars of text into out (cap bytes). OBDA_ERR_PARSE for any text that is not
 * canonical base64url, OBDA_ERR_INVALID_ARG when out is too small.
 */
obda_err_t obda_b64url_decode(const char *text, size_t text_len, uint8_t *out, size_t cap, size_t *out_len);

#ifdef __cplusplus
}
#endif
