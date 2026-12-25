// App wiring of the share screens (docs/specs/access-control.md).

import { createAccessApi, createStepUpApi } from "../api/endpoints";
import { apiClient, sessionStore } from "../auth";
import { createServerStepUp } from "../remote/server-step-up";
import { expoStepUp } from "../remote/step-up-expo";
import type { CreateInviteDeps, ShareChangeDeps } from "./access-flow";

export {
  type AccessErrorKey,
  GUEST_DURATIONS,
  type InviteDraft,
  accessErrorOf,
  activityActor,
  activityWhat,
  approveShare,
  defaultLocationAllowed,
  setShareLocation,
  createInvite,
  inviteBody,
  parseInviteCode,
} from "./access-flow";

export const accessApi = createAccessApi(apiClient);

export const inviteDeps: CreateInviteDeps = {
  api: accessApi,
  stepUp: expoStepUp,
  serverStepUp: createServerStepUp({
    api: createStepUpApi(apiClient),
    key: () => sessionStore.getState().stepUpKey(),
  }),
};

export const shareChangeDeps: ShareChangeDeps = {
  api: accessApi,
  stepUp: inviteDeps.stepUp,
  ...(inviteDeps.serverStepUp === undefined ? {} : { serverStepUp: inviteDeps.serverStepUp }),
};
