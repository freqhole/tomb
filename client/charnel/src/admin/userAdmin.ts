import { adminUserAdminClient, type AdminDispatch } from "@freqhole/haruspex/admin";
import { dispatchOrThrow, type AdminTarget } from "./transport";

function dispatchFor(target: AdminTarget): AdminDispatch {
  return {
    dispatchOrThrow: (command, args) => {
      if (target.kind === "remote" && !target.peerAddr) {
        return Promise.reject(new Error("missing peer address"));
      }
      return dispatchOrThrow(command, args, target);
    },
  };
}

export function userAdminClient(target: AdminTarget) {
  return adminUserAdminClient(dispatchFor(target), {
    includeDeleted: true,
    includeAllKnocks: true,
  });
}
