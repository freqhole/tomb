// plain lychgate doubles for stories and scenarios: they return fixed fixture data
// and report calls through optional callbacks, with no other behavior.
import type { GroupMember, GroupSummary, LychgateClient, LychgateTarget } from "../../lychgate/client.js";
import type { LychgateSelection } from "../../solid/lychgate/lychgate-selection.js";
import type { WhoamiOutcome } from "../../webauthn/transport.js";

export interface LychgateClientDoubleOptions {
  /** fixed whoami result; "pending" never settles and an Error rejects. */
  whoami?: WhoamiOutcome | Error | "pending";
  groups?: GroupSummary[];
  members?: GroupMember[];
  onCall?(method: string, ...args: unknown[]): void;
}

export function createLychgateClientDouble(options: LychgateClientDoubleOptions = {}): LychgateClient {
  const whoami = options.whoami ?? { authenticated: false };
  const call = (method: string, ...args: unknown[]) => options.onCall?.(method, ...args);
  const unavailable = (method: string) => () => {
    call(method);
    return Promise.reject(new Error("passkey ceremonies are not available in this double"));
  };
  return {
    transport: {
      registerStart: unavailable("registerStart"),
      registerFinish: unavailable("registerFinish"),
      loginStart: unavailable("loginStart"),
      loginFinish: unavailable("loginFinish"),
      whoami() {
        call("whoami");
        if (whoami === "pending") return new Promise(() => {});
        if (whoami instanceof Error) return Promise.reject(whoami);
        return Promise.resolve(whoami);
      },
    },
    async groups() {
      call("groups");
      return options.groups ?? [];
    },
    async members(group) {
      call("members", group);
      return options.members ?? [];
    },
    async createGroup(name) {
      call("createGroup", name);
      return { id: "00000000-0000-4000-8000-000000000000", name, color: null, created_at: 0 };
    },
    async changeMember(group, identity, action) {
      call("changeMember", group, identity, action);
    },
    async logout() {
      call("logout");
    },
  };
}

export interface LychgateSelectionDoubleOptions {
  targets?: LychgateTarget[];
  selected?: LychgateTarget | null;
  loading?: boolean;
  error?: string | null;
  onCall?(method: string, ...args: unknown[]): void;
}

export function createLychgateSelectionDouble(options: LychgateSelectionDoubleOptions = {}): LychgateSelection {
  const call = (method: string, ...args: unknown[]) => options.onCall?.(method, ...args);
  return {
    targets: () => options.targets ?? [],
    selected: () => options.selected ?? null,
    error: () => options.error ?? null,
    loading: () => options.loading ?? false,
    async load() {
      call("load");
    },
    async add(input) {
      call("add", input);
    },
    select(target) {
      call("select", target);
    },
  };
}
