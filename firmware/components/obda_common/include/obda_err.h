/* Shared error codes and the fail-safe tri-state used by every obda component. */
#pragma once

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    OBDA_OK = 0,
    OBDA_ERR_INVALID_ARG = -1,
    OBDA_ERR_PARSE = -2,
    OBDA_ERR_NOT_FOUND = -3,
    OBDA_ERR_RATE_LIMITED = -4,
    OBDA_ERR_NOT_IMPLEMENTED = -5,
} obda_err_t;

/* Short, stable name for logs ("OK", "INVALID_ARG", ...). Never returns NULL. */
const char *obda_err_name(obda_err_t err);

/*
 * A vehicle condition read from CAN (speed is zero, door is closed, ...). The zero value is
 * UNKNOWN on purpose: a condition nobody has read is treated as unsafe (SECURITY.md section 2,
 * CLAUDE.md rule 3), so a zero-initialised struct can never allow a command.
 */
typedef enum {
    OBDA_UNKNOWN = 0,
    OBDA_NO = 1,
    OBDA_YES = 2,
} obda_tristate_t;

#ifdef __cplusplus
}
#endif
