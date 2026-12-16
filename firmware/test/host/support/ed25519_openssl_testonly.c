/*
 * TEST ONLY. Never part of the firmware build.
 *
 * The firmware has no Ed25519 yet (mbedTLS 3.6 has none; the library choice is an owner
 * decision, docs/OWNER-ACTIONS.md section 1), so components/crypto ships a verifier that always
 * fails. To prove the rest of the MQTT path against mqtt-v1.json, test_mqtt links this verifier
 * instead. It uses OpenSSL, the same backend that Python `cryptography` used to generate the
 * vectors, so "strict RFC 8032" means the same thing on both sides.
 */
#include <openssl/evp.h>

#include "obda_crypto.h"

obda_err_t obda_crypto_ed25519_verify(const uint8_t pk[OBDA_CRYPTO_ED25519_PK_LEN], const uint8_t *msg,
                                      size_t msg_len, const uint8_t sig[OBDA_CRYPTO_ED25519_SIG_LEN])
{
    if (pk == NULL || sig == NULL || (msg == NULL && msg_len > 0u)) {
        return OBDA_ERR_INVALID_ARG;
    }
    obda_err_t result = OBDA_ERR_PARSE;
    EVP_PKEY *key = EVP_PKEY_new_raw_public_key(EVP_PKEY_ED25519, NULL, pk, OBDA_CRYPTO_ED25519_PK_LEN);
    EVP_MD_CTX *ctx = EVP_MD_CTX_new();
    static const uint8_t empty = 0u;
    if (key != NULL && ctx != NULL && EVP_DigestVerifyInit(ctx, NULL, NULL, NULL, key) == 1 &&
        EVP_DigestVerify(ctx, sig, OBDA_CRYPTO_ED25519_SIG_LEN, msg != NULL ? msg : &empty, msg_len) == 1) {
        result = OBDA_OK;
    }
    EVP_MD_CTX_free(ctx);
    EVP_PKEY_free(key);
    return result;
}

/* TEST ONLY: signs msg with a 32-byte Ed25519 seed, so tests can build their own envelopes. */
int test_ed25519_sign(const uint8_t seed[32], const uint8_t *msg, size_t msg_len, uint8_t sig[64]);

int test_ed25519_sign(const uint8_t seed[32], const uint8_t *msg, size_t msg_len, uint8_t sig[64])
{
    int ok = 0;
    size_t sig_len = 64u;
    EVP_PKEY *key = EVP_PKEY_new_raw_private_key(EVP_PKEY_ED25519, NULL, seed, 32u);
    EVP_MD_CTX *ctx = EVP_MD_CTX_new();
    if (key != NULL && ctx != NULL && EVP_DigestSignInit(ctx, NULL, NULL, NULL, key) == 1 &&
        EVP_DigestSign(ctx, sig, &sig_len, msg, msg_len) == 1 && sig_len == 64u) {
        ok = 1;
    }
    EVP_MD_CTX_free(ctx);
    EVP_PKEY_free(key);
    return ok;
}
