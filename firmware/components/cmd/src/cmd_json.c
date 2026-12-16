/* SECURITY-REVIEW: strict JSON parser and canonical writer (see obda_json.h). */
#include "obda_json.h"

#include <string.h>

typedef struct {
    obda_json_doc_t *doc;
    const char *s;
    size_t n;
    size_t pos;
} parser_t;

static obda_err_t parse_value(parser_t *p, unsigned depth, uint32_t *out_idx);

static void skip_ws(parser_t *p)
{
    while (p->pos < p->n) {
        char c = p->s[p->pos];
        if (c != ' ' && c != '\t' && c != '\n' && c != '\r') {
            return;
        }
        p->pos++;
    }
}

static bool peek(const parser_t *p, char c)
{
    return p->pos < p->n && p->s[p->pos] == c;
}

static obda_err_t new_node(parser_t *p, obda_json_type_t type, uint32_t *idx)
{
    obda_json_doc_t *d = p->doc;
    if (d->node_count >= d->node_cap || d->node_count >= (size_t)OBDA_JSON_NONE) {
        return OBDA_ERR_PARSE;
    }
    obda_json_node_t *node = &d->nodes[d->node_count];
    memset(node, 0, sizeof *node);
    node->type = type;
    node->next = OBDA_JSON_NONE;
    node->first_child = OBDA_JSON_NONE;
    node->src_off = p->pos;
    *idx = (uint32_t)d->node_count;
    d->node_count++;
    return OBDA_OK;
}

static obda_err_t put_byte(parser_t *p, uint8_t b)
{
    obda_json_doc_t *d = p->doc;
    if (d->str_used >= d->str_cap) {
        return OBDA_ERR_PARSE;
    }
    d->strbuf[d->str_used++] = (char)b;
    return OBDA_OK;
}

static obda_err_t put_codepoint(parser_t *p, uint32_t cp)
{
    obda_err_t err = OBDA_OK;
    if (cp < 0x80u) {
        err = put_byte(p, (uint8_t)cp);
    } else if (cp < 0x800u) {
        err = put_byte(p, (uint8_t)(0xC0u | (cp >> 6)));
        if (err == OBDA_OK) {
            err = put_byte(p, (uint8_t)(0x80u | (cp & 0x3Fu)));
        }
    } else if (cp < 0x10000u) {
        err = put_byte(p, (uint8_t)(0xE0u | (cp >> 12)));
        if (err == OBDA_OK) {
            err = put_byte(p, (uint8_t)(0x80u | ((cp >> 6) & 0x3Fu)));
        }
        if (err == OBDA_OK) {
            err = put_byte(p, (uint8_t)(0x80u | (cp & 0x3Fu)));
        }
    } else {
        err = put_byte(p, (uint8_t)(0xF0u | (cp >> 18)));
        if (err == OBDA_OK) {
            err = put_byte(p, (uint8_t)(0x80u | ((cp >> 12) & 0x3Fu)));
        }
        if (err == OBDA_OK) {
            err = put_byte(p, (uint8_t)(0x80u | ((cp >> 6) & 0x3Fu)));
        }
        if (err == OBDA_OK) {
            err = put_byte(p, (uint8_t)(0x80u | (cp & 0x3Fu)));
        }
    }
    return err;
}

static bool read_hex4(parser_t *p, uint32_t *out)
{
    if (p->n - p->pos < 4u) {
        return false;
    }
    uint32_t v = 0u;
    for (size_t k = 0u; k < 4u; k++) {
        char c = p->s[p->pos + k];
        uint32_t d;
        if (c >= '0' && c <= '9') {
            d = (uint32_t)(c - '0');
        } else if (c >= 'a' && c <= 'f') {
            d = (uint32_t)(c - 'a' + 10);
        } else if (c >= 'A' && c <= 'F') {
            d = (uint32_t)(c - 'A' + 10);
        } else {
            return false;
        }
        v = (v << 4) | d;
    }
    p->pos += 4u;
    *out = v;
    return true;
}

/* Length of the valid UTF-8 sequence starting at s[0] (lead byte >= 0x80), or 0 if invalid. */
static size_t utf8_seq_len(const uint8_t *s, size_t avail)
{
    uint8_t b0 = s[0];
    size_t len;
    uint8_t lo = 0x80u;
    uint8_t hi = 0xBFu;
    if (b0 >= 0xC2u && b0 <= 0xDFu) {
        len = 2u;
    } else if (b0 >= 0xE0u && b0 <= 0xEFu) {
        len = 3u;
        if (b0 == 0xE0u) {
            lo = 0xA0u;
        } else if (b0 == 0xEDu) {
            hi = 0x9Fu; /* no UTF-16 surrogates */
        }
    } else if (b0 >= 0xF0u && b0 <= 0xF4u) {
        len = 4u;
        if (b0 == 0xF0u) {
            lo = 0x90u;
        } else if (b0 == 0xF4u) {
            hi = 0x8Fu; /* <= U+10FFFF */
        }
    } else {
        return 0u;
    }
    if (avail < len) {
        return 0u;
    }
    if (s[1] < lo || s[1] > hi) {
        return 0u;
    }
    for (size_t k = 2u; k < len; k++) {
        if (s[k] < 0x80u || s[k] > 0xBFu) {
            return 0u;
        }
    }
    return len;
}

static obda_err_t parse_string(parser_t *p, const char **out, size_t *out_len)
{
    if (!peek(p, '"')) {
        return OBDA_ERR_PARSE;
    }
    p->pos++;
    size_t start = p->doc->str_used;
    for (;;) {
        if (p->pos >= p->n) {
            return OBDA_ERR_PARSE;
        }
        uint8_t c = (uint8_t)p->s[p->pos];
        if (c == '"') {
            p->pos++;
            break;
        }
        obda_err_t err;
        if (c == '\\') {
            p->pos++;
            if (p->pos >= p->n) {
                return OBDA_ERR_PARSE;
            }
            char e = p->s[p->pos++];
            switch (e) {
            case '"':
            case '\\':
            case '/':
                err = put_byte(p, (uint8_t)e);
                break;
            case 'b':
                err = put_byte(p, 0x08u);
                break;
            case 'f':
                err = put_byte(p, 0x0Cu);
                break;
            case 'n':
                err = put_byte(p, 0x0Au);
                break;
            case 'r':
                err = put_byte(p, 0x0Du);
                break;
            case 't':
                err = put_byte(p, 0x09u);
                break;
            case 'u': {
                uint32_t cp;
                if (!read_hex4(p, &cp)) {
                    return OBDA_ERR_PARSE;
                }
                if (cp >= 0xDC00u && cp <= 0xDFFFu) {
                    return OBDA_ERR_PARSE; /* lone low surrogate */
                }
                if (cp >= 0xD800u && cp <= 0xDBFFu) {
                    uint32_t lo;
                    if (p->n - p->pos < 2u || p->s[p->pos] != '\\' || p->s[p->pos + 1u] != 'u') {
                        return OBDA_ERR_PARSE; /* lone high surrogate */
                    }
                    p->pos += 2u;
                    if (!read_hex4(p, &lo) || lo < 0xDC00u || lo > 0xDFFFu) {
                        return OBDA_ERR_PARSE;
                    }
                    cp = 0x10000u + ((cp - 0xD800u) << 10) + (lo - 0xDC00u);
                }
                err = put_codepoint(p, cp);
                break;
            }
            default:
                return OBDA_ERR_PARSE;
            }
        } else if (c < 0x20u) {
            return OBDA_ERR_PARSE; /* raw control characters are not allowed in JSON strings */
        } else if (c < 0x80u) {
            err = put_byte(p, c);
            p->pos++;
        } else {
            size_t len = utf8_seq_len((const uint8_t *)&p->s[p->pos], p->n - p->pos);
            if (len == 0u) {
                return OBDA_ERR_PARSE;
            }
            err = OBDA_OK;
            for (size_t k = 0u; k < len && err == OBDA_OK; k++) {
                err = put_byte(p, (uint8_t)p->s[p->pos + k]);
            }
            p->pos += len;
        }
        if (err != OBDA_OK) {
            return err;
        }
    }
    *out = &p->doc->strbuf[start];
    *out_len = p->doc->str_used - start;
    return OBDA_OK;
}

static bool is_digit(char c)
{
    return c >= '0' && c <= '9';
}

static obda_err_t parse_number(parser_t *p, obda_json_node_t *node)
{
    size_t start = p->pos;
    bool negative = false;
    if (peek(p, '-')) {
        negative = true;
        p->pos++;
    }
    if (p->pos >= p->n || !is_digit(p->s[p->pos])) {
        return OBDA_ERR_PARSE;
    }
    size_t int_start = p->pos;
    if (p->s[p->pos] == '0') {
        p->pos++;
    } else {
        while (p->pos < p->n && is_digit(p->s[p->pos])) {
            p->pos++;
        }
    }
    size_t int_digits = p->pos - int_start;
    bool plain = true;
    if (peek(p, '.')) {
        plain = false;
        p->pos++;
        if (p->pos >= p->n || !is_digit(p->s[p->pos])) {
            return OBDA_ERR_PARSE;
        }
        while (p->pos < p->n && is_digit(p->s[p->pos])) {
            p->pos++;
        }
    }
    if (peek(p, 'e') || peek(p, 'E')) {
        plain = false;
        p->pos++;
        if (peek(p, '+') || peek(p, '-')) {
            p->pos++;
        }
        if (p->pos >= p->n || !is_digit(p->s[p->pos])) {
            return OBDA_ERR_PARSE;
        }
        while (p->pos < p->n && is_digit(p->s[p->pos])) {
            p->pos++;
        }
    }
    if (plain && int_digits <= 16u) {
        int64_t v = 0;
        for (size_t k = int_start; k < int_start + int_digits; k++) {
            v = v * 10 + (int64_t)(p->s[k] - '0');
        }
        if (v <= OBDA_JSON_MAX_SAFE_INT && !(negative && v == 0)) {
            node->type = OBDA_JSON_INT;
            node->i = negative ? -v : v;
            return OBDA_OK;
        }
    }
    /* Valid JSON, but outside the canonical domain: keep the raw text. */
    node->type = OBDA_JSON_NUMBER;
    size_t raw_start = p->doc->str_used;
    for (size_t k = start; k < p->pos; k++) {
        obda_err_t err = put_byte(p, (uint8_t)p->s[k]);
        if (err != OBDA_OK) {
            return err;
        }
    }
    node->str = &p->doc->strbuf[raw_start];
    node->str_len = p->pos - start;
    return OBDA_OK;
}

static bool match_literal(parser_t *p, const char *lit)
{
    size_t len = strlen(lit);
    if (p->n - p->pos < len || memcmp(&p->s[p->pos], lit, len) != 0) {
        return false;
    }
    p->pos += len;
    return true;
}

static void link_child(obda_json_doc_t *d, uint32_t parent, uint32_t *last, uint32_t child)
{
    if (*last == OBDA_JSON_NONE) {
        d->nodes[parent].first_child = child;
    } else {
        d->nodes[*last].next = child;
    }
    *last = child;
    d->nodes[parent].count++;
}

static obda_err_t parse_array(parser_t *p, uint32_t self, unsigned depth)
{
    p->pos++; /* '[' */
    uint32_t last = OBDA_JSON_NONE;
    skip_ws(p);
    if (peek(p, ']')) {
        p->pos++;
        return OBDA_OK;
    }
    for (;;) {
        uint32_t child;
        obda_err_t err = parse_value(p, depth + 1u, &child);
        if (err != OBDA_OK) {
            return err;
        }
        link_child(p->doc, self, &last, child);
        skip_ws(p);
        if (peek(p, ',')) {
            p->pos++;
            continue;
        }
        if (peek(p, ']')) {
            p->pos++;
            return OBDA_OK;
        }
        return OBDA_ERR_PARSE;
    }
}

static obda_err_t parse_object(parser_t *p, uint32_t self, unsigned depth)
{
    p->pos++; /* '{' */
    uint32_t last = OBDA_JSON_NONE;
    skip_ws(p);
    if (peek(p, '}')) {
        p->pos++;
        return OBDA_OK;
    }
    for (;;) {
        skip_ws(p);
        const char *key;
        size_t key_len;
        obda_err_t err = parse_string(p, &key, &key_len);
        if (err != OBDA_OK) {
            return err;
        }
        if (obda_json_get_n(p->doc, self, key, key_len) != OBDA_JSON_NONE) {
            return OBDA_ERR_PARSE; /* duplicate key */
        }
        skip_ws(p);
        if (!peek(p, ':')) {
            return OBDA_ERR_PARSE;
        }
        p->pos++;
        uint32_t child;
        err = parse_value(p, depth + 1u, &child);
        if (err != OBDA_OK) {
            return err;
        }
        p->doc->nodes[child].key = key;
        p->doc->nodes[child].key_len = key_len;
        link_child(p->doc, self, &last, child);
        skip_ws(p);
        if (peek(p, ',')) {
            p->pos++;
            continue;
        }
        if (peek(p, '}')) {
            p->pos++;
            return OBDA_OK;
        }
        return OBDA_ERR_PARSE;
    }
}

/* depth = nesting level a container found here would have (the root is level 1). */
static obda_err_t parse_value(parser_t *p, unsigned depth, uint32_t *out_idx)
{
    skip_ws(p);
    if (p->pos >= p->n) {
        return OBDA_ERR_PARSE;
    }
    uint32_t idx;
    obda_err_t err = new_node(p, OBDA_JSON_NULL, &idx);
    if (err != OBDA_OK) {
        return err;
    }
    obda_json_node_t *node = &p->doc->nodes[idx];
    char c = p->s[p->pos];
    if (c == '{' || c == '[') {
        if (depth > p->doc->max_depth) {
            return OBDA_ERR_PARSE;
        }
        node->type = c == '{' ? OBDA_JSON_OBJECT : OBDA_JSON_ARRAY;
        err = c == '{' ? parse_object(p, idx, depth) : parse_array(p, idx, depth);
    } else if (c == '"') {
        node->type = OBDA_JSON_STRING;
        err = parse_string(p, &node->str, &node->str_len);
    } else if (c == '-' || is_digit(c)) {
        err = parse_number(p, node);
    } else if (match_literal(p, "true")) {
        node->type = OBDA_JSON_BOOL;
        node->i = 1;
    } else if (match_literal(p, "false")) {
        node->type = OBDA_JSON_BOOL;
        node->i = 0;
    } else if (match_literal(p, "null")) {
        node->type = OBDA_JSON_NULL;
    } else {
        err = OBDA_ERR_PARSE;
    }
    if (err != OBDA_OK) {
        return err;
    }
    p->doc->nodes[idx].src_len = p->pos - p->doc->nodes[idx].src_off;
    *out_idx = idx;
    return OBDA_OK;
}

obda_err_t obda_json_parse(obda_json_doc_t *doc, const char *text, size_t text_len)
{
    if (doc == NULL || doc->nodes == NULL || doc->node_cap == 0u || (doc->strbuf == NULL && doc->str_cap > 0u) ||
        (text == NULL && text_len > 0u)) {
        return OBDA_ERR_INVALID_ARG;
    }
    doc->node_count = 0u;
    doc->str_used = 0u;
    parser_t p = {doc, text, text_len, 0u};
    uint32_t root;
    obda_err_t err = parse_value(&p, 1u, &root);
    if (err != OBDA_OK) {
        return err;
    }
    skip_ws(&p);
    return p.pos == p.n ? OBDA_OK : OBDA_ERR_PARSE;
}

uint32_t obda_json_get_n(const obda_json_doc_t *doc, uint32_t object, const char *key, size_t key_len)
{
    if (doc == NULL || key == NULL || object >= doc->node_count || doc->nodes[object].type != OBDA_JSON_OBJECT) {
        return OBDA_JSON_NONE;
    }
    for (uint32_t c = doc->nodes[object].first_child; c != OBDA_JSON_NONE; c = doc->nodes[c].next) {
        const obda_json_node_t *m = &doc->nodes[c];
        if (m->key_len == key_len && memcmp(m->key, key, key_len) == 0) {
            return c;
        }
    }
    return OBDA_JSON_NONE;
}

uint32_t obda_json_get(const obda_json_doc_t *doc, uint32_t object, const char *key)
{
    return key == NULL ? OBDA_JSON_NONE : obda_json_get_n(doc, object, key, strlen(key));
}

/* --- canonical writer ------------------------------------------------------------------------ */

typedef struct {
    char *out;
    size_t cap;
    size_t len;
    obda_err_t err;
} writer_t;

static void w_bytes(writer_t *w, const char *s, size_t n)
{
    if (w->err != OBDA_OK) {
        return;
    }
    if (n > w->cap - w->len) {
        w->err = OBDA_ERR_INVALID_ARG;
        return;
    }
    memcpy(&w->out[w->len], s, n);
    w->len += n;
}

static void w_char(writer_t *w, char c)
{
    w_bytes(w, &c, 1u);
}

/* JSON.stringify escaping; the input is already known to be valid UTF-8. */
static void w_string(writer_t *w, const char *s, size_t n)
{
    static const char hex[] = "0123456789abcdef";
    w_char(w, '"');
    for (size_t k = 0u; k < n; k++) {
        uint8_t c = (uint8_t)s[k];
        switch (c) {
        case '"':
            w_bytes(w, "\\\"", 2u);
            break;
        case '\\':
            w_bytes(w, "\\\\", 2u);
            break;
        case 0x08u:
            w_bytes(w, "\\b", 2u);
            break;
        case 0x0Cu:
            w_bytes(w, "\\f", 2u);
            break;
        case 0x0Au:
            w_bytes(w, "\\n", 2u);
            break;
        case 0x0Du:
            w_bytes(w, "\\r", 2u);
            break;
        case 0x09u:
            w_bytes(w, "\\t", 2u);
            break;
        default:
            if (c < 0x20u) {
                char esc[6] = {'\\', 'u', '0', '0', hex[c >> 4], hex[c & 0x0Fu]};
                w_bytes(w, esc, sizeof esc);
            } else {
                w_char(w, (char)c);
            }
            break;
        }
    }
    w_char(w, '"');
}

static void w_int(writer_t *w, int64_t v)
{
    char buf[24];
    size_t pos = sizeof buf;
    uint64_t u = v < 0 ? (uint64_t)(-v) : (uint64_t)v;
    do {
        buf[--pos] = (char)('0' + (int)(u % 10u));
        u /= 10u;
    } while (u > 0u);
    if (v < 0) {
        buf[--pos] = '-';
    }
    w_bytes(w, &buf[pos], sizeof buf - pos);
}

static bool canonical_key_ok(const char *k, size_t n)
{
    if (n == 0u || n > 64u) {
        return false;
    }
    for (size_t i = 0u; i < n; i++) {
        char c = k[i];
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_')) {
            return false;
        }
    }
    return true;
}

/* Byte order; equals UTF-16 order for the ASCII keys allowed above. */
static int key_cmp(const obda_json_node_t *a, const obda_json_node_t *b)
{
    size_t n = a->key_len < b->key_len ? a->key_len : b->key_len;
    int c = memcmp(a->key, b->key, n);
    if (c != 0) {
        return c;
    }
    return a->key_len < b->key_len ? -1 : (a->key_len > b->key_len ? 1 : 0);
}

static void w_value(writer_t *w, const obda_json_doc_t *doc, uint32_t idx)
{
    if (w->err != OBDA_OK) {
        return;
    }
    const obda_json_node_t *node = &doc->nodes[idx];
    switch (node->type) {
    case OBDA_JSON_NULL:
        w_bytes(w, "null", 4u);
        break;
    case OBDA_JSON_BOOL:
        if (node->i != 0) {
            w_bytes(w, "true", 4u);
        } else {
            w_bytes(w, "false", 5u);
        }
        break;
    case OBDA_JSON_INT:
        w_int(w, node->i);
        break;
    case OBDA_JSON_STRING:
        w_string(w, node->str, node->str_len);
        break;
    case OBDA_JSON_ARRAY: {
        w_char(w, '[');
        for (uint32_t c = node->first_child; c != OBDA_JSON_NONE; c = doc->nodes[c].next) {
            if (c != node->first_child) {
                w_char(w, ',');
            }
            w_value(w, doc, c);
        }
        w_char(w, ']');
        break;
    }
    case OBDA_JSON_OBJECT: {
        for (uint32_t c = node->first_child; c != OBDA_JSON_NONE; c = doc->nodes[c].next) {
            if (!canonical_key_ok(doc->nodes[c].key, doc->nodes[c].key_len)) {
                w->err = OBDA_ERR_PARSE;
                return;
            }
        }
        w_char(w, '{');
        /* Selection by "smallest key greater than the previous one"; keys are unique. */
        const obda_json_node_t *prev = NULL;
        for (uint32_t emitted = 0u; emitted < node->count; emitted++) {
            uint32_t best = OBDA_JSON_NONE;
            for (uint32_t c = node->first_child; c != OBDA_JSON_NONE; c = doc->nodes[c].next) {
                const obda_json_node_t *m = &doc->nodes[c];
                if (prev != NULL && key_cmp(m, prev) <= 0) {
                    continue;
                }
                if (best == OBDA_JSON_NONE || key_cmp(m, &doc->nodes[best]) < 0) {
                    best = c;
                }
            }
            if (best == OBDA_JSON_NONE) {
                w->err = OBDA_ERR_PARSE;
                return;
            }
            if (emitted > 0u) {
                w_char(w, ',');
            }
            w_string(w, doc->nodes[best].key, doc->nodes[best].key_len);
            w_char(w, ':');
            w_value(w, doc, best);
            prev = &doc->nodes[best];
        }
        w_char(w, '}');
        break;
    }
    case OBDA_JSON_NUMBER:
    default:
        w->err = OBDA_ERR_PARSE; /* outside the canonical domain */
        break;
    }
}

obda_err_t obda_json_canonical(const obda_json_doc_t *doc, uint32_t node, char *out, size_t cap, size_t *out_len)
{
    if (doc == NULL || out == NULL || node >= doc->node_count) {
        return OBDA_ERR_INVALID_ARG;
    }
    writer_t w = {out, cap, 0u, OBDA_OK};
    w_value(&w, doc, node);
    if (w.err != OBDA_OK) {
        return w.err;
    }
    if (w.len < cap) {
        out[w.len] = '\0';
    }
    if (out_len != NULL) {
        *out_len = w.len;
    }
    return OBDA_OK;
}
