#include "obda_err.h"

const char *obda_err_name(obda_err_t err)
{
    switch (err) {
    case OBDA_OK:
        return "OK";
    case OBDA_ERR_INVALID_ARG:
        return "INVALID_ARG";
    case OBDA_ERR_PARSE:
        return "PARSE";
    case OBDA_ERR_NOT_FOUND:
        return "NOT_FOUND";
    case OBDA_ERR_RATE_LIMITED:
        return "RATE_LIMITED";
    case OBDA_ERR_NOT_IMPLEMENTED:
        return "NOT_IMPLEMENTED";
    }
    return "UNKNOWN";
}
