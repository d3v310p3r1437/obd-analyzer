/*
 * TEST ONLY. Never part of the firmware build: the device only verifies signatures.
 *
 * Signs msg the way the protocol's server does (packages/protocol signCommand and the Python
 * vector generator): ECDSA P-256 over SHA-256, deterministic k (RFC 6979), s normalized to the
 * low half, sig = r || s. Uses mbedTLS, so the tests can build signed envelopes of their own.
 */
#pragma once

#include <stddef.h>
#include <stdint.h>

/* Returns 1 on success, 0 on any error. */
int test_p256_sign(const uint8_t sk[32], const uint8_t *msg, size_t msg_len, uint8_t sig[64]);
