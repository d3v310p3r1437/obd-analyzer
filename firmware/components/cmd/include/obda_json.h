/*
 * Strict JSON parser and canonical JSON writer for MQTT commands (command-protocol.md section 4
 * and section 6 item 6). SECURITY-REVIEW: the canonical bytes are what the Ed25519 signature
 * covers, so they must be byte-identical to packages/protocol canonicalJson.
 *
 * No heap: the caller owns the node array and the string buffer. The parser is stricter than
 * JSON.parse in two ways, both of which only reject input:
 *   - duplicate object keys are an error (JSON.parse keeps the last one);
 *   - raw bytes must be valid UTF-8 and \u escapes must not leave a lone surrogate.
 * Numbers that are not a plain integer in -(2^53-1)..2^53-1 (fractions, exponents, "-0", larger
 * values) parse as OBDA_JSON_NUMBER and make the canonical writer fail, the same way
 * canonicalJson rejects them after JSON.parse. (A float such as 1.0 is therefore rejected here,
 * while JSON.parse would turn it into 1; the server never sends one.)
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_err.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OBDA_JSON_NONE UINT32_MAX
/* Largest integer the canonical form accepts (Number.MAX_SAFE_INTEGER). */
#define OBDA_JSON_MAX_SAFE_INT 9007199254740991LL

typedef enum {
    OBDA_JSON_NULL = 0,
    OBDA_JSON_BOOL,
    OBDA_JSON_INT,    /* canonical safe integer, value in i */
    OBDA_JSON_NUMBER, /* any other valid JSON number, raw text in str */
    OBDA_JSON_STRING, /* decoded UTF-8 in str/str_len (may contain NUL) */
    OBDA_JSON_ARRAY,
    OBDA_JSON_OBJECT,
} obda_json_type_t;

typedef struct {
    obda_json_type_t type;
    uint32_t next;        /* next sibling in the parent, or OBDA_JSON_NONE */
    uint32_t first_child; /* ARRAY / OBJECT: first element or member, or OBDA_JSON_NONE */
    uint32_t count;       /* ARRAY / OBJECT: number of elements or members */
    const char *key;      /* member name (decoded) when the parent is an object, else NULL */
    size_t key_len;
    const char *str; /* STRING / NUMBER */
    size_t str_len;
    int64_t i; /* INT value; BOOL: 0 or 1 */
    size_t src_off; /* where the value starts in the parsed text */
    size_t src_len; /* and how many bytes it spans */
} obda_json_node_t;

typedef struct {
    obda_json_node_t *nodes; /* caller storage */
    size_t node_cap;
    size_t node_count; /* set by obda_json_parse; node 0 is the root */
    char *strbuf;      /* caller storage for decoded strings; text_len bytes are always enough */
    size_t str_cap;
    size_t str_used;
    unsigned max_depth; /* nesting limit, 1 = scalars and one level of array/object */
} obda_json_doc_t;

/*
 * Parses exactly one JSON value (surrounded only by JSON whitespace) from text. Fills doc,
 * root = node 0. OBDA_ERR_PARSE for invalid or over-limit input (nodes, strings, depth),
 * OBDA_ERR_INVALID_ARG for bad arguments. On error the doc contents are undefined.
 */
obda_err_t obda_json_parse(obda_json_doc_t *doc, const char *text, size_t text_len);

/* Member of an object node by exact key, or OBDA_JSON_NONE. */
uint32_t obda_json_get(const obda_json_doc_t *doc, uint32_t object, const char *key);

/* Same with an explicit key length. */
uint32_t obda_json_get_n(const obda_json_doc_t *doc, uint32_t object, const char *key, size_t key_len);

/*
 * Writes the canonical JSON of node into out (cap bytes, NUL-terminated when there is room):
 * object keys sorted, no whitespace, JSON.stringify escaping. OBDA_ERR_PARSE when the value is
 * outside the canonical domain (non-safe-integer number, key not [A-Za-z0-9_]{1,64}),
 * OBDA_ERR_INVALID_ARG when out is too small.
 */
obda_err_t obda_json_canonical(const obda_json_doc_t *doc, uint32_t node, char *out, size_t cap, size_t *out_len);

#ifdef __cplusplus
}
#endif
