#include <string.h>

#include "obda_json.h"
#include "unity.h"
#include "vectors.h"

void setUp(void) {}
void tearDown(void) {}

static obda_json_node_t g_nodes[64];
static char g_str[512];
static char g_out[512];

static obda_err_t parse(const char *text)
{
    obda_json_doc_t doc = {g_nodes, 64u, 0u, g_str, sizeof g_str, 0u, 8u};
    return obda_json_parse(&doc, text, strlen(text));
}

/* Parses text and returns its canonical form in g_out, or the first error. */
static obda_err_t canon(const char *text)
{
    obda_json_doc_t doc = {g_nodes, 64u, 0u, g_str, sizeof g_str, 0u, 8u};
    obda_err_t err = obda_json_parse(&doc, text, strlen(text));
    if (err != OBDA_OK) {
        return err;
    }
    size_t n = 0;
    return obda_json_canonical(&doc, 0u, g_out, sizeof g_out, &n);
}

/* mqtt-v1.json canonical_json: canonical(input) must equal the expected bytes exactly. */
static void test_canonical_json_vectors(void)
{
    vec_file_t v;
    vec_load(&v, "mqtt-v1.json");
    uint32_t list = vec_get(&v, 0u, "canonical_json");
    unsigned seen = 0;
    for (uint32_t c = v.doc.nodes[list].first_child; c != OBDA_JSON_NONE; c = v.doc.nodes[c].next) {
        size_t exp_len;
        const char *expected = vec_str(&v, c, "canonical", &exp_len);
        size_t n = 0;
        TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_json_canonical(&v.doc, vec_get(&v, c, "input"), g_out, sizeof g_out, &n));
        TEST_ASSERT_EQUAL_UINT(exp_len, n);
        TEST_ASSERT_EQUAL_MEMORY(expected, g_out, n);
        seen++;
    }
    TEST_ASSERT_EQUAL_UINT(4u, seen);
    /* And every signed command payload re-encodes to the canonical text that was signed. */
    list = vec_get(&v, 0u, "vectors");
    for (uint32_t c = v.doc.nodes[list].first_child; c != OBDA_JSON_NONE; c = v.doc.nodes[c].next) {
        size_t exp_len;
        const char *expected = vec_str(&v, c, "canonical", &exp_len);
        size_t n = 0;
        TEST_ASSERT_EQUAL_INT(OBDA_OK,
                              obda_json_canonical(&v.doc, vec_get(&v, c, "payload"), g_out, sizeof g_out, &n));
        TEST_ASSERT_EQUAL_UINT(exp_len, n);
        TEST_ASSERT_EQUAL_MEMORY(expected, g_out, n);
    }
    vec_free(&v);
}

static void test_whitespace_order_and_escapes_normalise(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_OK, canon(" { \"b\" : [ 1 , true ,null ] ,\n\t\"a\":\"x\\/y\\u00e9\" } "));
    TEST_ASSERT_EQUAL_STRING("{\"a\":\"x/y\xc3\xa9\",\"b\":[1,true,null]}", g_out);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, canon("\"\\ud83d\\ude97\\u0000\\u001f\\b\""));
    TEST_ASSERT_EQUAL_STRING("\"\xf0\x9f\x9a\x97\\u0000\\u001f\\b\"", g_out);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, canon("{\"B\":1,\"a\":2,\"_\":3,\"A1\":4,\"A\":5}"));
    TEST_ASSERT_EQUAL_STRING("{\"A\":5,\"A1\":4,\"B\":1,\"_\":3,\"a\":2}", g_out);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, canon("[-9007199254740991,0,9007199254740991,{},[]]"));
    TEST_ASSERT_EQUAL_STRING("[-9007199254740991,0,9007199254740991,{},[]]", g_out);
}

static void test_numbers_outside_the_canonical_domain(void)
{
    /* Valid JSON, but canonicalJson refuses them. */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, canon("1.5"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, canon("1.0"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, canon("1e3"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, canon("-0"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, canon("9007199254740992"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, canon("-9007199254740992"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, canon("123456789012345678901234567890"));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, parse("1.5e-3"));
    /* Not JSON at all. */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("01"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("-"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("+1"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("1."));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse(".5"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("1e"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("NaN"));
}

static void test_keys_outside_the_canonical_domain(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, canon("{\"a-b\":1}"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, canon("{\"\":1}"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, canon("{\"\xc3\xa9\":1}"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, canon("[{\"ok\":{\"a b\":1}}]"));
    TEST_ASSERT_EQUAL_INT(OBDA_OK,
                          canon("{\"k123456789012345678901234567890123456789012345678901234567890123\":1}"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE,
                          canon("{\"k1234567890123456789012345678901234567890123456789012345678901234\":1}"));
}

static void test_parser_is_strict(void)
{
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse(""));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("   "));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("{} x"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("{}{}"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("{\"a\":1,}"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("[1,]"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("{a:1}"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("{\"a\" 1}"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("'a'"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("tru"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("nul"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("\"abc"));
    /* Duplicate keys are rejected (JSON.parse would silently keep the last one). */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("{\"a\":1,\"a\":2}"));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, parse("{\"a\":{\"a\":1}}"));
    /* Strings: control characters, bad escapes, surrogates, invalid UTF-8. */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("\"a\nb\""));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("\"\\x\""));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("\"\\u12\""));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("\"\\ud83d\""));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("\"\\ude97\""));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("\"\\ud83d\\u0041\""));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("\"\xc3\""));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("\"\xc0\xaf\""));         /* overlong */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("\"\xed\xa0\x80\""));     /* encoded surrogate */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("\"\xf4\x90\x80\x80\"")); /* > U+10FFFF */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("\"\xff\""));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, parse("\"\xe2\x82\xac \xf0\x9f\x9a\x97\""));
}

static void test_limits(void)
{
    /* Depth: 8 nested arrays fit, 9 do not. */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, parse("[[[[[[[[1]]]]]]]]"));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, parse("[[[[[[[[[1]]]]]]]]]"));
    /* Node capacity. */
    obda_json_node_t nodes[3];
    obda_json_doc_t small = {nodes, 3u, 0u, g_str, sizeof g_str, 0u, 8u};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_json_parse(&small, "[1,2]", 5u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_json_parse(&small, "[1,2,3]", 7u));
    /* String buffer. */
    char tiny[2];
    obda_json_doc_t short_str = {g_nodes, 64u, 0u, tiny, sizeof tiny, 0u, 8u};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_json_parse(&short_str, "\"ab\"", 4u));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_json_parse(&short_str, "\"abc\"", 5u));
    /* Output buffer. */
    obda_json_doc_t doc = {g_nodes, 64u, 0u, g_str, sizeof g_str, 0u, 8u};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_json_parse(&doc, "{\"a\":1}", 7u));
    char out[7];
    size_t n = 0;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_json_canonical(&doc, 0u, out, 6u, &n));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_json_canonical(&doc, 0u, out, 7u, &n));
    TEST_ASSERT_EQUAL_UINT(7u, n);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_json_canonical(&doc, 99u, out, sizeof out, &n));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_json_parse(NULL, "1", 1u));
}

static void test_lookup_and_source_spans(void)
{
    static const char text[] = "{ \"a\" : [1, 2], \"b\": \"x\" }";
    obda_json_doc_t doc = {g_nodes, 64u, 0u, g_str, sizeof g_str, 0u, 8u};
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_json_parse(&doc, text, sizeof text - 1u));
    uint32_t a = obda_json_get(&doc, 0u, "a");
    TEST_ASSERT_TRUE(a != OBDA_JSON_NONE);
    TEST_ASSERT_EQUAL_INT(OBDA_JSON_ARRAY, g_nodes[a].type);
    TEST_ASSERT_EQUAL_UINT(2u, g_nodes[a].count);
    TEST_ASSERT_EQUAL_MEMORY("[1, 2]", &text[g_nodes[a].src_off], g_nodes[a].src_len);
    TEST_ASSERT_EQUAL_UINT(OBDA_JSON_NONE, obda_json_get(&doc, 0u, "c"));
    TEST_ASSERT_EQUAL_UINT(OBDA_JSON_NONE, obda_json_get(&doc, a, "a")); /* not an object */
    TEST_ASSERT_EQUAL_UINT(sizeof text - 1u, g_nodes[0].src_len);
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_canonical_json_vectors);
    RUN_TEST(test_whitespace_order_and_escapes_normalise);
    RUN_TEST(test_numbers_outside_the_canonical_domain);
    RUN_TEST(test_keys_outside_the_canonical_domain);
    RUN_TEST(test_parser_is_strict);
    RUN_TEST(test_limits);
    RUN_TEST(test_lookup_and_source_spans);
    return UNITY_END();
}
