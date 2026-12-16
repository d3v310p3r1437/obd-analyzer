/* SECURITY-REVIEW: compiled-in command whitelist. Keep in step with command-protocol.md section 1. */
#include "obda_cmd.h"

#include <string.h>

static const obda_cmd_def_t k_commands[OBDA_CMD_COUNT] = {
    {OBDA_CMD_STATUS, "STATUS", "STA", OBDA_CMD_RISK_LOW, false, false},
    {OBDA_CMD_LOCATE, "LOCATE", "GPS", OBDA_CMD_RISK_LOW, false, false},
    {OBDA_CMD_LOCK, "LOCK", "LCK", OBDA_CMD_RISK_MEDIUM, true, true},
    {OBDA_CMD_UNLOCK, "UNLOCK", "UNL", OBDA_CMD_RISK_HIGH, true, true},
    {OBDA_CMD_MIRROR_FOLD, "MIRROR_FOLD", "MFD", OBDA_CMD_RISK_LOW, true, true},
    {OBDA_CMD_MIRROR_UNFOLD, "MIRROR_UNFOLD", "MUF", OBDA_CMD_RISK_LOW, true, true},
    {OBDA_CMD_ENGINE_START, "ENGINE_START", "EST", OBDA_CMD_RISK_HIGH, true, true},
    {OBDA_CMD_ENGINE_STOP, "ENGINE_STOP", "ESP", OBDA_CMD_RISK_MEDIUM, true, true},
};

static bool equals(const char *text, size_t len, const char *expected)
{
    size_t expected_len = strlen(expected);
    return text != NULL && len == expected_len && memcmp(text, expected, len) == 0;
}

const obda_cmd_def_t *obda_cmd_by_sms_code(const char *code, size_t len)
{
    for (size_t i = 0; i < (size_t)OBDA_CMD_COUNT; i++) {
        if (equals(code, len, k_commands[i].sms_code)) {
            return &k_commands[i];
        }
    }
    return NULL;
}

const obda_cmd_def_t *obda_cmd_by_name(const char *name, size_t len)
{
    for (size_t i = 0; i < (size_t)OBDA_CMD_COUNT; i++) {
        if (equals(name, len, k_commands[i].name)) {
            return &k_commands[i];
        }
    }
    return NULL;
}

const obda_cmd_def_t *obda_cmd_get(obda_cmd_id_t id)
{
    if ((unsigned)id >= (unsigned)OBDA_CMD_COUNT) {
        return NULL;
    }
    return &k_commands[id];
}
