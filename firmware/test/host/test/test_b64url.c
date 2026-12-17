#include <string.h>

#include "obda_b64url.h"
#include "unity.h"

void setUp(void) {}
void tearDown(void) {}

static void check_roundtrip(const char *bytes, const char *text)
{
    char enc[32];
    uint8_t dec[32];
    size_t n = 0;
    size_t len = strlen(bytes);
    TEST_ASSERT_EQUAL_UINT(strlen(text), OBDA_B64URL_ENCODED_LEN(len));
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_b64url_encode((const uint8_t *)bytes, len, enc, sizeof enc, &n));
    TEST_ASSERT_EQUAL_STRING(text, enc);
    TEST_ASSERT_EQUAL_UINT(strlen(text), n);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_b64url_decode(text, strlen(text), dec, sizeof dec, &n));
    TEST_ASSERT_EQUAL_UINT(len, n);
    if (len > 0u) {
        TEST_ASSERT_EQUAL_MEMORY(bytes, dec, len);
    }
}

/* RFC 4648 section 10 (no padding). */
static void test_rfc4648_examples(void)
{
    check_roundtrip("", "");
    check_roundtrip("f", "Zg");
    check_roundtrip("fo", "Zm8");
    check_roundtrip("foo", "Zm9v");
    check_roundtrip("foob", "Zm9vYg");
    check_roundtrip("fooba", "Zm9vYmE");
    check_roundtrip("foobar", "Zm9vYmFy");
}

static void test_url_alphabet(void)
{
    static const uint8_t bytes[3] = {0xfb, 0xff, 0xbf};
    char enc[8];
    uint8_t dec[3];
    size_t n = 0;
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_b64url_encode(bytes, sizeof bytes, enc, sizeof enc, &n));
    TEST_ASSERT_EQUAL_STRING("-_-_", enc);
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_b64url_decode("-_-_", 4u, dec, sizeof dec, &n));
    TEST_ASSERT_EQUAL_MEMORY(bytes, dec, sizeof bytes);
}

static void test_decode_is_strict(void)
{
    uint8_t dec[16];
    size_t n = 0;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_b64url_decode("Zm9vY", 5u, dec, sizeof dec, &n)); /* len % 4 == 1 */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_b64url_decode("Zg==", 4u, dec, sizeof dec, &n));  /* padding */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_b64url_decode("+/8", 3u, dec, sizeof dec, &n));   /* std alphabet */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_b64url_decode("Zh", 2u, dec, sizeof dec, &n));    /* trailing bits */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_b64url_decode("Zm9", 3u, dec, sizeof dec, &n)); /* "fo" is Zm8 */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_b64url_decode("Zm-", 3u, dec, sizeof dec, &n)); /* low bits set */
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_b64url_decode("Zm 9", 4u, dec, sizeof dec, &n));
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_PARSE, obda_b64url_decode("Zm\0v", 4u, dec, sizeof dec, &n));
}

static void test_buffers_too_small(void)
{
    char enc[4];
    uint8_t dec[2];
    size_t n = 0;
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_b64url_encode((const uint8_t *)"foobar", 6u, enc, sizeof enc, &n));
    /* Exactly enough room for the text: no NUL is written, but the call succeeds. */
    TEST_ASSERT_EQUAL_INT(OBDA_OK, obda_b64url_encode((const uint8_t *)"foo", 3u, enc, sizeof enc, &n));
    TEST_ASSERT_EQUAL_MEMORY("Zm9v", enc, 4u);
    TEST_ASSERT_EQUAL_INT(OBDA_ERR_INVALID_ARG, obda_b64url_decode("Zm9v", 4u, dec, sizeof dec, &n));
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_rfc4648_examples);
    RUN_TEST(test_url_alphabet);
    RUN_TEST(test_decode_is_strict);
    RUN_TEST(test_buffers_too_small);
    return UNITY_END();
}
