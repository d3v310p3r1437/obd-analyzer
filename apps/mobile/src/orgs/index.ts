// App wiring of the organization screens (docs/specs/access-control.md §6).

import { createOrgsApi, createStepUpApi } from "../api/endpoints";
import { apiClient, sessionStore } from "../auth";
import { createServerStepUp } from "../remote/server-step-up";
import { expoStepUp } from "../remote/step-up-expo";
import type { OrgFlowDeps } from "./org-flow";

export {
  type OrgErrorKey,
  ENGINE_ROLES,
  SERVICE_DURATIONS,
  addCar,
  assignableGroups,
  needsGroup,
  carTitle,
  engineCandidates,
  invitableRoles,
  inviteMember,
  makeServiceCode,
  managesOrg,
  memberChange,
  orgErrorOf,
  parseCode,
  setEngine,
  showsFleetLocationNotice,
  transferOrg,
} from "./org-flow";

export const orgsApi = createOrgsApi(apiClient);

export const orgFlowDeps: OrgFlowDeps = {
  api: orgsApi,
  stepUp: expoStepUp,
  serverStepUp: createServerStepUp({
    api: createStepUpApi(apiClient),
    key: () => sessionStore.getState().stepUpKey(),
  }),
};
