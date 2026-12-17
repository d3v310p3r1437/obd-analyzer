idf_component_register(
    SRCS "src/crypto_mbedtls.c"
    INCLUDE_DIRS "include"
    REQUIRES obda_common
    PRIV_REQUIRES mbedtls
)
