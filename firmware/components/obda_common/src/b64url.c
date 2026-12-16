#include "obda_b64url.h"

static const char k_alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

static int value_of(char c)
{
    if (c >= 'A' && c <= 'Z') {
        return c - 'A';
    }
    if (c >= 'a' && c <= 'z') {
        return c - 'a' + 26;
    }
    if (c >= '0' && c <= '9') {
        return c - '0' + 52;
    }
    if (c == '-') {
        return 62;
    }
    if (c == '_') {
        return 63;
    }
    return -1;
}

obda_err_t obda_b64url_encode(const uint8_t *in, size_t len, char *out, size_t cap, size_t *out_len)
{
    if ((in == NULL && len > 0u) || out == NULL || len > (SIZE_MAX / 4u)) {
        return OBDA_ERR_INVALID_ARG;
    }
    size_t need = OBDA_B64URL_ENCODED_LEN(len);
    if (need > cap) {
        return OBDA_ERR_INVALID_ARG;
    }
    size_t o = 0u;
    size_t i = 0u;
    for (; i + 3u <= len; i += 3u) {
        uint32_t n = ((uint32_t)in[i] << 16) | ((uint32_t)in[i + 1u] << 8) | (uint32_t)in[i + 2u];
        out[o++] = k_alphabet[(n >> 18) & 63u];
        out[o++] = k_alphabet[(n >> 12) & 63u];
        out[o++] = k_alphabet[(n >> 6) & 63u];
        out[o++] = k_alphabet[n & 63u];
    }
    size_t rest = len - i;
    if (rest == 1u) {
        uint32_t n = (uint32_t)in[i] << 16;
        out[o++] = k_alphabet[(n >> 18) & 63u];
        out[o++] = k_alphabet[(n >> 12) & 63u];
    } else if (rest == 2u) {
        uint32_t n = ((uint32_t)in[i] << 16) | ((uint32_t)in[i + 1u] << 8);
        out[o++] = k_alphabet[(n >> 18) & 63u];
        out[o++] = k_alphabet[(n >> 12) & 63u];
        out[o++] = k_alphabet[(n >> 6) & 63u];
    }
    if (o < cap) {
        out[o] = '\0';
    }
    if (out_len != NULL) {
        *out_len = o;
    }
    return OBDA_OK;
}

obda_err_t obda_b64url_decode(const char *text, size_t text_len, uint8_t *out, size_t cap, size_t *out_len)
{
    if ((text == NULL && text_len > 0u) || (out == NULL && cap > 0u)) {
        return OBDA_ERR_INVALID_ARG;
    }
    if (text_len % 4u == 1u) {
        return OBDA_ERR_PARSE;
    }
    size_t need = (text_len / 4u) * 3u + ((text_len % 4u) == 0u ? 0u : (text_len % 4u) - 1u);
    for (size_t k = 0u; k < text_len; k++) {
        if (value_of(text[k]) < 0) {
            return OBDA_ERR_PARSE;
        }
    }
    if (need > cap) {
        return OBDA_ERR_INVALID_ARG;
    }
    size_t o = 0u;
    size_t i = 0u;
    for (; i + 4u <= text_len; i += 4u) {
        uint32_t n = ((uint32_t)value_of(text[i]) << 18) | ((uint32_t)value_of(text[i + 1u]) << 12) |
                     ((uint32_t)value_of(text[i + 2u]) << 6) | (uint32_t)value_of(text[i + 3u]);
        out[o++] = (uint8_t)(n >> 16);
        out[o++] = (uint8_t)(n >> 8);
        out[o++] = (uint8_t)n;
    }
    size_t rest = text_len - i;
    if (rest == 2u) {
        uint32_t a = (uint32_t)value_of(text[i]);
        uint32_t b = (uint32_t)value_of(text[i + 1u]);
        if ((b & 0x0fu) != 0u) {
            return OBDA_ERR_PARSE;
        }
        out[o++] = (uint8_t)((a << 2) | (b >> 4));
    } else if (rest == 3u) {
        uint32_t a = (uint32_t)value_of(text[i]);
        uint32_t b = (uint32_t)value_of(text[i + 1u]);
        uint32_t c = (uint32_t)value_of(text[i + 2u]);
        if ((c & 0x03u) != 0u) {
            return OBDA_ERR_PARSE;
        }
        uint32_t n = (a << 10) | (b << 4) | (c >> 2);
        out[o++] = (uint8_t)(n >> 8);
        out[o++] = (uint8_t)n;
    }
    if (out_len != NULL) {
        *out_len = o;
    }
    return OBDA_OK;
}
