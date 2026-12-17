/* Test helper: loads a docs/specs/test-vectors JSON file with the firmware's own JSON parser. */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_json.h"

typedef struct {
    char *text;
    size_t len;
    obda_json_doc_t doc;
} vec_file_t;

/* Loads OBDA_TEST_VECTORS_DIR/name. Fails the running test on any error. */
void vec_load(vec_file_t *v, const char *name);
void vec_free(vec_file_t *v);

/* Member of an object (must exist). */
uint32_t vec_get(const vec_file_t *v, uint32_t obj, const char *key);
/* String member: pointer and length (not NUL-terminated). */
const char *vec_str(const vec_file_t *v, uint32_t obj, const char *key, size_t *len);
/* String member copied into buf (NUL-terminated, must fit). */
void vec_cstr(const vec_file_t *v, uint32_t obj, const char *key, char *buf, size_t cap);
int64_t vec_int(const vec_file_t *v, uint32_t obj, const char *key);
bool vec_bool(const vec_file_t *v, uint32_t obj, const char *key);
/* Hex string member decoded into out; returns the byte count. */
size_t vec_hex(const vec_file_t *v, uint32_t obj, const char *key, uint8_t *out, size_t cap);
