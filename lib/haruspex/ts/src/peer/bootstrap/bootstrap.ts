import { isAvatarData } from "../../avatar/value.js";
import type { LinkBundle } from "../../devices/link/messages.js";
import { logger } from "../../log.js";
import { createMemoryDeviceOpStore } from "../../devices/memory.js";
import type { DeviceOp, IdentityRef } from "../../devices/ops.js";
import { createGenesis } from "../../devices/statement.js";
import type { Signer } from "../../identity/signing.js";
import type { P2PIdentity } from "../../identity/types.js";
import type { SocialStore } from "../../social/core/contracts.js";
import { ProfileRules, type ProfileRulesError } from "../../social/profile/profile.js";
import type { Peer, PresenceAudience, Reachability, RequestsAnswer, SettingsPatch } from "../api.js";
import { createLinkHost, type LinkHost, type LinkHostOptions } from "../link-host.js";
import { createPeerFromLink, type PeerFromLinkOptions, type PeerOptions } from "../assemble.js";
import type { LocalPeer } from "../api.js";
import type { Cancel, Clock, IdSource } from "../ports.js";
import type { ProfilePatch } from "../core/profile/rules.js";
import type { BackupCopyFound, BackupImported, BackupReasonCode, BackupResult } from "../backup.js";
import {
  openBackup, previewBackup, recoverFromBackup, restoreRefusal, type BackupPreview, type OpenedBackup, type RestoreRefusal,
} from "../core/backup/restore.js";

const log = logger("peer.bootstrap");

export interface CreateIdentityInput {
  readonly name: string;
  readonly bio?: string;
  readonly avatar?: string;
  readonly accent?: number;
  /** the first-run answers, written through `peer.settings` once the identity exists; a setting the app locked keeps its lock. */
  readonly settings?: {
    readonly reachability?: Reachability;
    readonly presenceAudience?: PresenceAudience;
    readonly requests?: RequestsAnswer;
  };
}

export interface SeedStores {
  readonly social: SocialStore;
  options(): Promise<PeerOptions>;
}

export interface Seed {
  secret(): Uint8Array;
  profile(): CreateIdentityInput;
  populate(stores: SeedStores, material: BootstrapMaterial<P2PIdentity>, clock: Clock): Promise<{
    readonly directory?: PeerOptions["directory"];
    finish(peer: LocalPeer): Promise<void>;
  }>;
}

export class SeedBootstrapError<Code extends string = "persistent_seed" | "seed_ports_override"> extends Error {
  constructor(readonly code: Code, message: string) {
    super(message);
    this.name = "SeedBootstrapError";
  }
}

/** stores the picture and accent the card cannot carry; a refused change fails the creation. */
async function writeProfile(peer: Peer, { avatar, accent }: CreateIdentityInput) {
  if (avatar === undefined && accent === undefined) return;
  const written = await peer.profile.update({ avatar, accent });
  if (!written.ok) {
    await peer.close();
    throw new Error(`could not write the first-run profile: ${written.reason}`);
  }
}

/** writes the first-run answers the app has not locked; a refused answer fails the creation. */
async function writeAnswers(peer: Peer, settings: NonNullable<CreateIdentityInput["settings"]>) {
  const { locks } = await peer.settings.get();
  const answers: SettingsPatch = {
    presence: settings.presenceAudience, requests: settings.requests, reachability: settings.reachability,
  };
  const patch = Object.fromEntries(Object.entries(answers)
    .filter(([name, value]) => value !== undefined && locks[name as keyof SettingsPatch] === undefined));
  const written = await peer.settings.update(patch);
  if (!written.ok) {
    await peer.close();
    throw new Error(`could not write the first-run settings: ${written.reason}`);
  }
}

/** persisted together in one create-if-absent operation; the app chooses the key representation. */
export type BootstrapMaterial<Key> = {
  readonly key: Key;
  readonly identity: IdentityRef;
  readonly ops: readonly DeviceOp[];
} & (
  | { readonly kind: "created"; readonly profile: CreateIdentityInput }
  /** recovered from a backup file: the history holds the recovery that vouches for `key`. */
  | { readonly kind: "recovered"; readonly profile: CreateIdentityInput }
  | { readonly kind: "linked"; readonly bundle: LinkBundle }
);

type IdentityExists = { readonly ok: false; readonly reason: "identity_exists" };
export type BootstrapError =
  | IdentityExists
  | { readonly ok: false; readonly reason: "busy" | "link_unavailable" }
  | { readonly ok: false; readonly reason: "failed"; readonly detail: string }
  | { readonly ok: false; readonly reason: "restore_refused"; readonly refusal: RestoreRefusal; readonly detail: string }
  | {
    readonly ok: false; readonly reason: "invalid_profile";
    readonly field: "name" | "bio" | "avatar" | "accent";
    readonly error: ProfileRulesError | "display_name_required" | "accent_invalid";
  };
export type BootstrapResult<T = void> =
  | ([T] extends [void] ? { readonly ok: true } : { readonly ok: true; readonly value: T })
  | BootstrapError;

export interface BootstrapStore<Key> {
  /** absence is undefined; read errors reject. must not create storage. */
  find(): Promise<BootstrapMaterial<Key> | undefined>;
  /** atomic even if another writer does not share the app's lock; never replaces a record. */
  createIfAbsent(material: BootstrapMaterial<Key>): Promise<{ readonly ok: true } | IdentityExists>;
}

export interface BootstrapPorts<Key> {
  readonly store: BootstrapStore<Key>;
  readonly clock: Clock;
  readonly ids: IdSource;
  readonly rules?: ProfileRules;
  generate(): Promise<{ readonly key: Key; readonly signer: Signer }>;
  /** opens the committed identity and seeds its profile, settings and ops on first use. retryable. */
  start(material: BootstrapMaterial<Key>): Promise<Peer>;
  exclusive<T>(run: () => Promise<T>): Promise<T>;
  /** fetches only from the hubs in `code`, using a throwaway key that is never persisted or reused. */
  findBackupCopy?(code: string): Promise<BackupResult<BackupCopyFound>>;
  readonly link?: {
    /** starts temporary transport; optional ops must stage in memory until options() promotes them. */
    prepare(signer: Signer, key: Key): Promise<Omit<LinkHostOptions, "clock" | "signer" | "ops" | "importBundle"> &
      Partial<Pick<LinkHostOptions, "ops">> & {
      /** releases the temporary transport on cancellation or failure; the peer takes it on success. */
      discard(): void | Promise<void>;
    }>;
    /** opens peer storage from committed material, reusing the live link transport. */
    options(material: Extract<BootstrapMaterial<Key>, { kind: "linked" }>): Promise<Omit<PeerFromLinkOptions, "ids">>;
  };
}

type LinkControls = ReturnType<LinkHost["openOffer"]>["link"];
export interface BootstrapOffer {
  readonly text: string;
  readonly phase: ReturnType<LinkControls["state"]>["phase"];
  readonly words?: readonly string[];
}
export type BootstrapState =
  | { readonly phase: "checking" | "empty" | "creating" }
  | { readonly phase: "linking"; readonly offer?: BootstrapOffer }
  | { readonly phase: "ready"; readonly peer: Peer }
  | { readonly phase: "failed"; readonly error: BootstrapError };

export interface RestoreChoices {
  /** fill the saved picture and accent; never on by default. */
  readonly cosmetics?: boolean;
}

export interface Bootstrap {
  state(): BootstrapState;
  subscribe(listener: (state: BootstrapState) => void): Cancel;
  capabilities(): { readonly connectExisting: boolean; readonly restore: boolean };
  open(): Promise<BootstrapResult>;
  createIdentity(input: CreateIdentityInput): Promise<BootstrapResult>;
  connectExisting(draft?: Omit<ProfilePatch, "ext">): Promise<BootstrapResult<string>>;
  confirmLink(accepted: boolean): Promise<BootstrapResult>;
  cancel(): Promise<BootstrapResult>;
  /** opens a backup file with its recovery code and says what it holds; signs and writes nothing. */
  previewRestore(bytes: Uint8Array, recoveryCode: string): Promise<BootstrapResult<BackupPreview>>;
  /** looks up a saved copy using only the relay hubs named in the recovery code. */
  findBackupCopy(recoveryCode: string): Promise<BackupResult<BackupCopyFound>>;
  /**
   * recovers the identity on this device from a backup file, then imports its chat history into
   * empty conversations. the code should be used on one device only: if two devices use it, only
   * one of them keeps working.
   */
  restoreFile(bytes: Uint8Array, recoveryCode: string, choices?: RestoreChoices): Promise<BootstrapResult<BackupImported>>;
}

const ok = { ok: true } as const;
const busy = { ok: false, reason: "busy" } as const;
const exists = { ok: false, reason: "identity_exists" } as const;
const failed = (cause: unknown): BootstrapError => {
  const refused = restoreRefusal(cause);
  if (refused) return { ok: false, reason: "restore_refused", refusal: refused.refusal, detail: refused.message };
  return { ok: false, reason: "failed", detail: cause instanceof Error ? cause.message : String(cause) };
};

const hasProfile = ({ name, bio, avatar, accent, status }: Omit<ProfilePatch, "ext">) =>
  !!(name?.trim() || bio?.trim() || avatar || accent != null || status);

export function createBootstrap<Key>(ports: BootstrapPorts<Key>): Bootstrap {
  const rules = ports.rules ?? new ProfileRules();
  const listeners = new Set<(state: BootstrapState) => void>();
  let state: BootstrapState = { phase: "checking" };
  let active = false;
  let attempt: {
    cancelled: boolean;
    committing: boolean;
    host?: LinkHost;
    controls?: LinkControls;
    work?: Promise<void>;
    error?: BootstrapError;
  } | undefined;

  function publish(next: BootstrapState) {
    state = next;
    for (const listener of listeners) {
      try {
        listener(next);
      } catch (_error) {
        log.error("change-listener", "bootstrap change listener failed");
      }
    }
  }

  function refuse(error: BootstrapError) {
    publish({ phase: "failed", error });
    return error;
  }

  async function run<T = void>(phase: "checking" | "creating", work: () => Promise<BootstrapResult<T>>): Promise<BootstrapResult<T>> {
    active = true;
    publish({ phase });
    try {
      return await work();
    } catch (error) {
      return refuse(failed(error));
    } finally {
      active = false;
    }
  }

  return {
    state: () => state,
    subscribe(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
    },
    capabilities: () => ({ connectExisting: ports.link !== undefined, restore: true }),
    async open() {
      if (active) return busy;
      if (state.phase === "ready") return ok;
      return run("checking", async () => {
        const material = await ports.store.find();
        publish(material ? { phase: "ready", peer: await ports.start(material) } : { phase: "empty" });
        return ok;
      });
    },
    async createIdentity(input) {
      if (active || state.phase === "checking") return busy;
      if (state.phase === "ready") return exists;
      const name = rules.validateDisplayName(input.name);
      if (!name.ok || name.value === "") return {
        ok: false, reason: "invalid_profile", field: "name", error: name.ok ? "display_name_required" : name.error,
      };
      const bio = rules.validateBio(input.bio ?? "");
      if (!bio.ok) return { ok: false, reason: "invalid_profile", field: "bio", error: bio.error };
      if (input.avatar !== undefined) {
        const avatar = rules.validateAvatar(input.avatar);
        if (!avatar.ok || !isAvatarData(input.avatar)) return {
          ok: false, reason: "invalid_profile", field: "avatar", error: avatar.ok ? "avatar_invalid" : avatar.error,
        };
      }
      if (input.accent !== undefined && !Number.isSafeInteger(input.accent)) return {
        ok: false, reason: "invalid_profile", field: "accent", error: "accent_invalid",
      };
      const profile = { ...input, name: name.value, bio: bio.value, settings: input.settings && { ...input.settings } };
      return run("creating", async () => {
        const saved = await ports.exclusive(async () => {
          if (await ports.store.find()) return exists;
          const { key, signer } = await ports.generate();
          const material: BootstrapMaterial<Key> = {
            kind: "created", key, profile, identity: signer.key, ops: [await createGenesis(signer)],
          };
          const result = await ports.store.createIfAbsent(material);
          return result.ok ? { ok: true as const, material } : result;
        });
        if (!saved.ok) return refuse(saved);
        const peer = await ports.start(saved.material);
        await writeProfile(peer, profile);
        if (profile.settings) await writeAnswers(peer, profile.settings);
        publish({ phase: "ready", peer });
        return ok;
      });
    },
    async connectExisting(draft) {
      if (active || state.phase === "checking") return busy;
      if (state.phase === "ready") return exists;
      const link = ports.link;
      if (!link) return { ok: false, reason: "link_unavailable" };
      active = true;
      const pending: NonNullable<typeof attempt> = { cancelled: false, committing: false };
      attempt = pending;
      let resolveOffer!: (result: BootstrapResult<string>) => void;
      const opened = new Promise<BootstrapResult<string>>((resolve) => { resolveOffer = resolve; });
      // schedule the work before publishing so a subscriber can cancel immediately.
      pending.work = Promise.resolve().then(async () => {
        let discard: (() => void | Promise<void>) | undefined;
        let error: BootstrapError | undefined;
        try {
          const existing = await ports.store.find();
          if (pending.cancelled) return;
          if (existing) {
            error = exists;
            return;
          }
          const { key, signer } = await ports.generate();
          if (pending.cancelled) return;
          const { discard: release, ops = createMemoryDeviceOpStore(), ...transport } = await link.prepare(signer, key);
          discard = release;
          if (pending.cancelled) return;
          let material: Extract<BootstrapMaterial<Key>, { kind: "linked" }> | undefined;
          let installing: Promise<void> | undefined;
          const host = pending.host = createLinkHost({
            ...transport, signer, clock: ports.clock, ops,
            async importBundle(bundle, identity) {
              const linked = { kind: "linked" as const, key, identity, bundle, ops: await ops.list(identity) };
              try {
                installing = ports.exclusive(async () => {
                  if (pending.cancelled || pending.controls?.state().phase !== "receiving")
                    throw new Error("device link ended before installation");
                  // persist verified material before the host acknowledges a successful link.
                  pending.committing = true;
                  const saved = await ports.store.createIfAbsent(linked);
                  if (!saved.ok) {
                    error = saved;
                    throw new Error("an identity already exists");
                  }
                  material = linked;
                });
                await installing;
              } catch (cause) {
                error ??= failed(cause);
                throw cause;
              }
            },
          });
          const { text, link: controls } = host.openOffer();
          pending.controls = controls;
          const showOffer = ({ phase }: ReturnType<LinkControls["state"]>) => {
            if (!pending.cancelled) publish({ phase: "linking", offer: { text, phase, words: controls.words() } });
          };
          const unsubscribe = controls.subscribe(showOffer);
          showOffer(controls.state());
          resolveOffer(pending.cancelled ? busy : { ok: true, value: text });
          const result = await host.waitForResult().finally(unsubscribe);
          if (pending.cancelled) return;
          if (pending.committing) await installing;
          if (!result || !material) throw new Error(`device link did not complete: ${controls.state().reason ?? "unknown"}`);
          const options = await link.options(material);
          const peer = await createPeerFromLink(host, { ...options, ids: ports.ids });
          try {
            if (draft && hasProfile(draft) && !hasProfile(await peer.profile.get())) {
              const written = await peer.profile.update(draft);
              if (!written.ok) throw new Error(`could not adopt the first-run profile: ${written.reason}`);
            }
            await peer.snapshot();
          } catch (cause) {
            await peer.close();
            throw cause;
          }
          discard = undefined;
          publish({ phase: "ready", peer });
        } catch (cause) {
          error ??= failed(cause);
        } finally {
          pending.host?.stop();
          try {
            await discard?.();
          } catch (cause) {
            error = failed(cause);
          }
          attempt = undefined;
          active = false;
          if (error) refuse(pending.error = error);
          else if (pending.cancelled) publish({ phase: "empty" });
          resolveOffer(error ?? busy);
        }
      });
      publish({ phase: "linking" });
      return opened;
    },
    async confirmLink(accepted) {
      const controls = attempt?.controls;
      if (attempt?.cancelled || controls?.state().phase !== "comparing_code") return busy;
      controls.confirm(accepted);
      return ok;
    },
    async cancel() {
      const pending = attempt;
      if (!pending) return active ? busy : ok;
      if (pending.committing) return busy;
      pending.cancelled = true;
      pending.host?.stop();
      await pending.work;
      return pending.error ?? ok;
    },
    async previewRestore(bytes, recoveryCode) {
      if (active || state.phase === "checking") return busy;
      if (state.phase === "ready") return exists;
      try {
        const opened = await openBackup(bytes, recoveryCode);
        try {
          return { ok: true, value: await previewBackup(opened) };
        } finally {
          opened.code.fill(0);
        }
      } catch (cause) {
        return failed(cause);
      }
    },
    async findBackupCopy(recoveryCode): Promise<BackupResult<BackupCopyFound>> {
      if (active || state.phase === "checking") return { ok: false, reason: "failed", detail: "bootstrap is busy" };
      if (state.phase === "ready") return { ok: false, reason: "failed", detail: "this device is already set up" };
      if (!ports.findBackupCopy) return { ok: false, reason: "no_hub", detail: "no backup lookup transport is available" };
      try {
        return await ports.findBackupCopy(recoveryCode);
      } catch (cause) {
        const reason: BackupReasonCode = "failed";
        return { ok: false, reason, detail: cause instanceof Error ? cause.message : String(cause) };
      }
    },
    async restoreFile(bytes, recoveryCode, choices) {
      if (active || state.phase === "checking") return busy;
      if (state.phase === "ready") return exists;
      return run<BackupImported>("creating", async () => {
        let opened: OpenedBackup | undefined;
        let saved;
        try {
          const file = opened = await openBackup(bytes, recoveryCode);
          saved = await ports.exclusive(async () => {
            if (await ports.store.find()) return exists;
            const { key, signer } = await ports.generate();
            const { identity, ops } = await recoverFromBackup(file, signer, ports.clock.now());
            const { name, bio } = file.payload.profile;
            const material: BootstrapMaterial<Key> = {
              kind: "recovered", key, identity, ops, profile: { name, ...(bio !== null && { bio }) },
            };
            const result = await ports.store.createIfAbsent(material);
            return result.ok ? { ok: true as const, material } : result;
          });
        } catch (cause) {
          const error = failed(cause);
          if (error.reason !== "restore_refused") throw cause;
          // nothing was written, so the person can try another code or file.
          publish({ phase: "empty" });
          return error;
        } finally {
          opened?.code.fill(0);
        }
        if (!saved.ok) return refuse(saved);
        const peer = await ports.start(saved.material);
        const { name, avatar, accent } = opened.payload.profile;
        if (choices?.cosmetics) await writeProfile(peer, { name, avatar: avatar?.data, accent: accent ?? undefined });
        const backup = "backup" in peer ? (peer as LocalPeer).backup : undefined;
        const history = backup ? await backup.importFile(bytes, recoveryCode)
          : { ok: false as const, detail: "this peer cannot import history" };
        publish({ phase: "ready", peer });
        return history.ok ? history : {
          ok: false, reason: "failed", detail: `the account was restored, but its history was not imported: ${history.detail}`,
        };
      });
    },
  };
}
