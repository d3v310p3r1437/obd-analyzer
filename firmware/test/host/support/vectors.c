#include "vectors.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "unity.h"

#define VEC_MAX_NODES 4096u
#define VEC_MAX_DEPTH 32u

void vec_load(vec_file_t *v, const char *name)
{
    char path[512];
    int n = snprintf(path, sizeof path, "%s/%s", OBDA_TEST_VECTORS_DIR, name);
    TEST_ASSERT_TRUE(n > 0 && (size_t)n < sizeof path);
    FILE *f = fopen(path, "rb");
    TEST_ASSERT_NOT_NULL_MESSAGE(f, path);
    TEST_ASSERT_EQUAL_INT(0, fseek(f, 0, SEEK_END));
    long size = ftell(f);
    TEST_ASSERT_TRUE(size > 0);
    TEST_ASSERT_EQUAL_INT(0, fseek(f, 0, SEEK_SET));
    v->text = malloc((size_t)size + 1u);
    TEST_ASSERT_NOT_NULL(v->text);
    TEST_ASSERT_EQUAL_UINT((size_t)size, fread(v->text, 1u, (size_t)size, f));
    v->text[size] = '\0';
    v->len = (size_t)size;
    fclose(f);
    v->doc.nodes = calloc(VEC_MAX_NODES, sizeof(obda_json_node_t));
    v->doc.node_cap = VEC_MAX_NODES;
    v->doc.strbuf = malloc(v->len);
    v->doc.str_cap = v->len;
    v->doc.max_depth = VEC_MAX_DEPTH;
    TEST_ASSERT_NOT_NULL(v->doc.nodes);
    TEST_ASSERT_NOT_NULL(v->doc.strbuf);
    TEST_ASSERT_EQUAL_INT_MESSAGE(OBDA_OK, obda_json_parse(&v->doc, v->text, v->len), path);
}

void vec_free(vec_file_t *v)
{
    free(v->text);
    free(v->doc.nodes);
    free(v->doc.strbuf);
    memset(v, 0, sizeof *v);
}

uint32_t vec_get(const vec_file_t *v, uint32_t obj, const char *key)
{
    uint32_t idx = obda_json_get(&v->doc, obj, key);
    TEST_ASSERT_TRUE_MESSAGE(idx != OBDA_JSON_NONE, key);
    return idx;
}

const char *vec_str(const vec_file_t *v, uint32_t obj, const char *key, size_t *len)
{
    const obda_json_node_t *n = &v->doc.nodes[vec_get(v, obj, key)];
    TEST_ASSERT_EQUAL_INT_MESSAGE(OBDA_JSON_STRING, n->type, key);
    *len = n->str_len;
    return n->str;
}

void vec_cstr(const vec_file_t *v, uint32_t obj, const char *key, char *buf, size_t cap)
{
    size_t len;
    const char *s = vec_str(v, obj, key, &len);
    TEST_ASSERT_TRUE_MESSAGE(len < cap, key);
    memcpy(buf, s, len);
    buf[len] = '\0';
}

int64_t vec_int(const vec_file_t *v, uint32_t obj, const char *key)
{
    const obda_json_node_t *n = &v->doc.nodes[vec_get(v, obj, key)];
    TEST_ASSERT_EQUAL_INT_MESSAGE(OBDA_JSON_INT, n->type, key);
    return n->i;
}

bool vec_bool(const vec_file_t *v, uint32_t obj, const char *key)
{
    const obda_json_node_t *n = &v->doc.nodes[vec_get(v, obj, key)];
    TEST_ASSERT_EQUAL_INT_MESSAGE(OBDA_JSON_BOOL, n->type, key);
    return n->i != 0;
}

static int hex_val(char c)
{
    if (c >= '0' && c <= '9') {
        return c - '0';
    }
    if (c >= 'a' && c <= 'f') {
        return c - 'a' + 10;
    }
    return -1;
}

size_t vec_hex(const vec_file_t *v, uint32_t obj, const char *key, uint8_t *out, size_t cap)
{
    size_t len;
    const char *s = vec_str(v, obj, key, &len);
    TEST_ASSERT_EQUAL_UINT_MESSAGE(0u, len % 2u, key);
    TEST_ASSERT_TRUE_MESSAGE(len / 2u <= cap, key);
    for (size_t i = 0u; i < len / 2u; i++) {
        int hi = hex_val(s[2u * i]);
        int lo = hex_val(s[2u * i + 1u]);
        TEST_ASSERT_TRUE_MESSAGE(hi >= 0 && lo >= 0, key);
        out[i] = (uint8_t)((hi << 4) | lo);
    }
    return len / 2u;
}
