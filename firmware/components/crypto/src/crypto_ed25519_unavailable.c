/*
 * SECURITY-REVIEW: Ed25519 is not available in the firmware yet (mbedTLS 3.6 has no EdDSA).
 * The owner decides between another library and a switch to ECDSA P-256
 * (docs/OWNER-ACTIONS.md section 1). Until then every MQTT signature check fails closed.
 * Do not replace this with a hand-written implementation (CLAUDE.md rule 5).
 */
#include "obda_crypto.h"

obda_err_t obda_crypto_ed25519_verify(const uint8_t pk[OBDA_CRYPTO_ED25519_PK_LEN], const uint8_t *msg,
                                      size_t msg_len, const uint8_t sig[OBDA_CRYPTO_ED25519_SIG_LEN])
{
    (void)pk;
    (void)msg;
    (void)msg_len;
    (void)sig;
    return OBDA_ERR_NOT_IMPLEMENTED;
}
