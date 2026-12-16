idf_component_register(
    SRCS "src/crypto_mbedtls.c" "src/crypto_ed25519_unavailable.c"
    INCLUDE_DIRS "include"
    REQUIRES obda_common
    PRIV_REQUIRES mbedtls
)
