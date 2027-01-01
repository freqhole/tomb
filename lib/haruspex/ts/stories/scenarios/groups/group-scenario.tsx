import type { Peer } from "@freqhole/haruspex/peer";
import { CreateGroup, GroupDetail, GroupList } from "@freqhole/haruspex/solid/ui";
import { cast } from "@freqhole/haruspex/testing";
import { createResource, createSignal, onCleanup, Show } from "solid-js";
import "../../_stage/scenario-surface.css";

export function GroupScenario(props: {
  peer: Peer;
  onStatus: (message: string) => void;
  onBusy: (busy: boolean) => void;
  onTask?: (task: Promise<void>) => void;
}) {
  const [revision, setRevision] = createSignal(0);
  const [snapshot] = createResource(revision, () => props.peer.snapshot());
  const [selected, setSelected] = createSignal<string>();
  const [preview, setPreview] = createSignal(false);
  const [leaving, setLeaving] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  let disposed = false;
  onCleanup(() => { disposed = true; });
  onCleanup(props.peer.subscribe(() => setRevision(value => value + 1)));
  const group = () => snapshot.latest?.groups.owned.find(item => item.id === selected());
  const friend = () => snapshot.latest?.friends.groups.flatMap(item => item.friends)
    .find(item => item.person.id === cast.sluggo.key)?.person;
  const invite = () => {
    const person = friend();
    return preview() && person ? { person, role: "member" as const, grants: [] } : undefined;
  };
  const run = (action: () => Promise<{ ok: true } | { ok: false; detail: string }>, message: string) => {
    if (busy()) return Promise.resolve(false);
    setBusy(true);
    props.onBusy(true);
    setError(undefined);
    const task = (async () => {
      try {
        const result = await action();
        if (!result.ok) throw new Error(result.detail);
        if (!disposed) {
          setRevision(value => value + 1);
          props.onStatus(message);
        }
        return true;
      } catch (cause) {
        console.error("group scenario action failed", cause);
        if (!disposed) setError(cause instanceof Error ? cause.message : String(cause));
        return false;
      } finally {
        if (!disposed) {
          setBusy(false);
          props.onBusy(false);
        }
      }
    })();
    props.onTask?.(task.then(() => {}));
    return task;
  };
  return (
    <div class="sb-scenario-surface sb-scenario-surface--padded">
      <Show when={error()}>{message => <p role="alert">{message()}</p>}</Show>
      <Show when={group()} fallback={
        <>
          <Show when={snapshot.latest}>
            <CreateGroup open={snapshot.latest?.groups.owned.length === 0} status={busy() ? "saving" : undefined} onCreate={value =>
              run(() => props.peer.groups.create(value.name, { description: value.description }), "the sample group was created.")} />
          </Show>
          <GroupList groups={snapshot.latest?.groups.owned ?? []} selectedId={selected()} onOpen={setSelected} />
        </>
      }>{current => (
        <GroupDetail group={{ ...current(), leavePending: leaving(), invite: invite() }} onAction={action => {
          if (action === "back") { setSelected(undefined); setPreview(false); setLeaving(false); }
          if (action === "preview-invite") setPreview(true);
          if (action === "cancel-invite") setPreview(false);
          if (action === "invite") {
            void run(() => props.peer.groups.invite(current().id, cast.sluggo.key), "sluggo was invited to the sample group.");
            setPreview(false);
          }
          if (action === "leave") setLeaving(true);
          if (action === "cancel-leave") setLeaving(false);
          if (action === "confirm-leave") {
            void run(() => props.peer.groups.leave(current().id), "the sample group was left.");
          }
        }} />
      )}</Show>
    </div>
  );
}
