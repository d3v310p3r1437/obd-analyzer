/* SECURITY-REVIEW: interlock minimums and the action-service allow list. Keep in step with
 * packages/vehicle-profiles/src/validate.ts (REQUIRED_PRECONDITIONS, ACTION_SERVICE_MIN_BYTES). */
#include "obda_profile.h"

uint32_t obda_precond_required(obda_cmd_id_t id)
{
    switch (id) {
    case OBDA_CMD_LOCK:
    case OBDA_CMD_MIRROR_FOLD:
    case OBDA_CMD_MIRROR_UNFOLD:
        return OBDA_PRECOND_SPEED_ZERO;
    case OBDA_CMD_UNLOCK:
        return OBDA_PRECOND_SPEED_ZERO | OBDA_PRECOND_ENGINE_OFF_OR_IGNITION_OFF;
    case OBDA_CMD_ENGINE_START:
        return OBDA_PRECOND_SPEED_ZERO | OBDA_PRECOND_DOORS_CLOSED | OBDA_PRECOND_BATTERY_OK |
               OBDA_PRECOND_GARAGE_WARNING_ACK;
    case OBDA_CMD_ENGINE_STOP:
        return OBDA_PRECOND_SPEED_ZERO | OBDA_PRECOND_REMOTE_STARTED;
    case OBDA_CMD_STATUS:
    case OBDA_CMD_LOCATE:
    case OBDA_CMD_COUNT:
    default:
        return 0u;
    }
}

const obda_profile_action_t *obda_profile_action(const obda_profile_t *profile, obda_cmd_id_t id)
{
    if (profile == NULL || (unsigned)id >= (unsigned)OBDA_CMD_COUNT) {
        return NULL;
    }
    if (id == OBDA_CMD_STATUS || id == OBDA_CMD_LOCATE) {
        return NULL;
    }
    const obda_profile_action_t *action = &profile->actions[id];
    return action->defined ? action : NULL;
}

bool obda_action_request_allowed(const uint8_t *request, size_t len)
{
    if (request == NULL || len == 0u || len > OBDA_PROFILE_MAX_REQUEST) {
        return false;
    }
    switch (request[0]) {
    case 0x2Fu: /* UDS IOControlByIdentifier: SID, DID (2), control option */
        return len >= 4u;
    case 0x31u: /* UDS RoutineControl: SID, sub-function, routine id (2) */
        /* 0xFF00 eraseMemory, 0xFF01 checkProgrammingDependencies: reprogramming, never a body action */
        return len >= 4u && !(request[2] == 0xFFu && (request[3] == 0x00u || request[3] == 0x01u));
    case 0x30u: /* KWP IOControlByLocalIdentifier: SID, local id, control option */
    case 0x3Bu: /* KWP WriteDataByLocalIdentifier: SID, local id, data */
        return len >= 3u;
    case 0x10u: /* session change: default or extended only, never programming */
        if (len != 2u) {
            return false;
        }
        switch (request[1]) {
        case 0x01u:
        case 0x03u:
        case 0x81u:
        case 0x83u:
            return true;
        default:
            return false;
        }
    default:
        return false;
    }
}

#define SID_IO_CONTROL 0x2Fu
#define IO_RETURN_CONTROL 0x00u

bool obda_action_is_return_control(const uint8_t *request, size_t len)
{
    return request != NULL && len >= 4u && request[0] == SID_IO_CONTROL && request[3] == IO_RETURN_CONTROL;
}

bool obda_action_io_control_returned(const obda_action_step_ref_t *steps, size_t count)
{
    if (steps == NULL) {
        return count == 0u;
    }
    for (size_t i = 0u; i < count; i++) {
        const obda_action_step_ref_t *s = &steps[i];
        if (s->request == NULL || s->len < 4u || s->request[0] != SID_IO_CONTROL ||
            obda_action_is_return_control(s->request, s->len)) {
            continue;
        }
        bool returned = false;
        for (size_t j = i + 1u; j < count && !returned; j++) {
            const obda_action_step_ref_t *t = &steps[j];
            returned = t->ecu == s->ecu && obda_action_is_return_control(t->request, t->len) &&
                       t->request[1] == s->request[1] && t->request[2] == s->request[2];
        }
        if (!returned) {
            return false;
        }
    }
    return true;
}
