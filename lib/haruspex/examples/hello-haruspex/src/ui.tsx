// mounts public haruspex views around the browser and tauri ports.
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import type { HelloApi, HelloEvent, HelloIdentity } from "./api.js";
import { InboxPanel } from "@freqhole/haruspex/solid/panel";
import { LychgateAccountPanel, LychgateSelector } from "@freqhole/haruspex/solid/views";
import { createLychgateSelection } from "@freqhole/haruspex/solid";
import { createHttpLychgateClient, createIdbLychgateDirectoryStore } from "@freqhole/haruspex/lychgate";
import type { InboxPanelInput } from "@freqhole/haruspex/panel";

function CopyValue(props: { label: string; value: string }) {
  const [feedback, setFeedback] = createSignal("");
  let valueElement!: HTMLElement;

  async function copy() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard access is unavailable");
      await navigator.clipboard.writeText(props.value);
      setFeedback("copied");
    } catch {
      valueElement.focus();
      const selection = window.getSelection();
      if (selection) {
        selection.selectAllChildren(valueElement);
        setFeedback("copy failed; text selected for manual copy.");
      } else {
        setFeedback("copy failed; select the text to copy it.");
      }
    }
  }

  return (
    <div class="copy-field">
      <div class="copy-header">
        <span class="copy-label">{props.label}</span>
        <button type="button" aria-label={`copy ${props.label}`} onClick={() => void copy()}>copy</button>
      </div>
      <code class="copy-value" ref={valueElement} tabindex="-1">{props.value}</code>
      <p class="copy-feedback" role="status">{feedback()}</p>
    </div>
  );
}

function PeerKey(props: { value: string | null; nodeId: string }) {
  return (
    <Show when={props.value} fallback={<small class="peer-meta">peer key unavailable</small>}>
      {(key) => (
        <Show when={key() === `ed25519-v1:${props.nodeId}`} fallback={
          <details><summary>peer key</summary><CopyValue label="peer key" value={key()} /></details>
        }>
          <small class="peer-meta">peer key scheme: ed25519-v1</small>
        </Show>
      )}
    </Show>
  );
}

export function HelloApp(props: { api: HelloApi }) {
  const [identity, setIdentity] = createSignal<HelloIdentity | null>();
  const [friends, setFriends] = createSignal<Awaited<ReturnType<HelloApi["listFriends"]>>>([]);
  const [inbox, setInbox] = createSignal<InboxPanelInput>({});
  const [peer, setPeer] = createSignal("");
  const [friendLink, setFriendLink] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const [loading, setLoading] = createSignal(true);
  const [identityError, setIdentityError] = createSignal("");

  const lychgateSelection = createLychgateSelection({
    store: createIdbLychgateDirectoryStore("hello-hub-directory"),
    onError: (error) => setNotice(error instanceof Error ? error.message : String(error)),
  });
  const selectedLychgate = createMemo(() => {
    const target = lychgateSelection.selected();
    return target?.type === "http" ? createHttpLychgateClient(target.url) : null;
  });
  const selectedLychgateIsP2p = createMemo(() => lychgateSelection.selected()?.type === "p2p");
  const selectedP2pNodeId = createMemo(() => {
    const target = lychgateSelection.selected();
    return target?.type === "p2p" ? target.peerAddr : null;
  });

  const refresh = async () => {
    setLoading(true);
    try {
      const current = await props.api.whoami();
      setIdentityError("");
      setIdentity(current);
      if (!current) {
        setFriends([]);
        setInbox({});
        return;
      }
      const tasks: Promise<unknown>[] = [];
      if (props.api.capabilities.friends) {
        tasks.push(props.api.listFriends().then(setFriends));
      }
      if (props.api.capabilities.inbox) {
        tasks.push(props.api.listInbox().then(setInbox));
      }
      const results = await Promise.allSettled(tasks);
      const failures = results
        .filter((result): result is PromiseRejectedResult => result.status === "rejected")
        .map((result) => result.reason instanceof Error ? result.reason.message : String(result.reason));
      setNotice(failures.join(" · "));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setIdentityError(message);
      setNotice(message);
    } finally {
      setLoading(false);
    }
  };

  onMount(() => {
    void refresh();
    void lychgateSelection.load();
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    if (props.api.capabilities.events) {
      void props.api.subscribe((event: HelloEvent) => {
        if (event.kind === "presence" || event.kind === "nearby") {
          setFriends((people) => people.map((item) =>
            item.peer === event.peer ? { ...item, online: event.online === true } : item,
          ));
        }
      }).then((remove) => {
        if (disposed) remove();
        else unsubscribe = remove;
      }).catch((error: unknown) => {
        setNotice(`events failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    onCleanup(() => {
      disposed = true;
      unsubscribe?.();
    });
  });

  async function run(action: () => Promise<unknown>) {
    setNotice("");
    try {
      await action();
      await refresh();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <main>
      <header>
        <p class="eyebrow">{props.api.app.name}</p>
        <h1>hello haruspex</h1>
      </header>
      <Show when={notice()}><p role="status">{notice()}</p></Show>
      <section aria-label="this device">
        <h2>this device</h2>
        <Show when={identity()} fallback={
          loading()
            ? <p>checking for a saved identity…</p>
            : identityError()
              ? <p role="alert">could not load the saved identity: {identityError()}</p>
              : props.api.capabilities.createIdentity
                ? <>
                  <p>no identity exists yet. create one when you are ready.</p>
                  <button onClick={() => void run(() => props.api.createIdentity())}>create identity</button>
                </>
                : <p role="alert">no identity is available from this app mode.</p>
        }>
          {(current) => (
            <>
              <p>identity name (generated): {current().name}</p>
              <CopyValue label="iroh node ID" value={current().nodeId} />
              <PeerKey value={current().peerKey} nodeId={current().nodeId} />
              <button
                disabled={!props.api.capabilities.friendLink}
                onClick={() => void run(async () => setFriendLink(await props.api.friendLink()))}
              >
                create node link
              </button>
              <Show when={friendLink()}>
                <CopyValue label="generated node link" value={friendLink()} />
              </Show>
              <Show when={current().hubUrl} fallback={<p>no account lychgate is embedded</p>}>
                {(hubUrl) => <CopyValue label="account lychgate URL" value={hubUrl()} />}
              </Show>
            </>
          )}
        </Show>
      </section>
      <Show when={identity() && !props.api.capabilities.profile}>
        <section aria-label="profile setup">
          <h2>profile setup</h2>
          <p>{props.api.capabilities.profileNotice ?? "profile setup is carried in this app mode."}</p>
        </section>
      </Show>
      <LychgateSelector selection={lychgateSelection} />
      <Show when={selectedLychgate()}>
        {(client) => (
          <LychgateAccountPanel
            client={client()}
            onError={(error) => setNotice(error instanceof Error ? error.message : String(error))}
          />
        )}
      </Show>
      <Show when={selectedLychgateIsP2p()}>
        <p>this example has no iroh lychgate client. add an HTTP lychgate for account and group panels; the selected P2P node is only a candidate access-request target.</p>
      </Show>
      <Show when={identity() && props.api.capabilities.friends}>
        <section aria-label="people">
          <h2>people</h2>
          <For each={friends()} fallback={<p>no saved friends</p>}>
            {(friend) => (
              <>
                <p>{friend.name ?? "unnamed friend"} · {friend.status} · {friend.online ? "online" : "offline"}</p>
                <CopyValue label="friend peer ID" value={friend.peer} />
              </>
            )}
          </For>
          <form onSubmit={(event) => {
            event.preventDefault();
            void run(() => props.api.addFriend(friendLink()));
          }}>
            <label>friend node link<input value={friendLink()} onInput={(event) => setFriendLink(event.currentTarget.value)} /></label>
            <button type="submit" disabled={!props.api.capabilities.addFriend}>add friend</button>
          </form>
        </section>
      </Show>
      <Show when={identity() && props.api.capabilities.inbox}>
        <section aria-label="messages">
          <h2>inbox</h2>
          <InboxPanel input={inbox()} initialTab="shares" />
          <p>chat delivery is disabled until an authorized inbox delivery path is available.</p>
        </section>
      </Show>
      <Show when={identity()}>
        <section aria-label="access requests">
          <h2>ask for access</h2>
          <Show when={selectedP2pNodeId()} fallback={
            <p>select a P2P node ID in the lychgate selector above to choose an access-request target. an HTTP lychgate is not a P2P target.</p>
          }>
            {(nodeId) => (
              <>
                <CopyValue label="selected P2P node ID" value={nodeId()} />
                <p>
                  access requests cannot be sent from this app. <code>KnockRequestFields</code> only renders presentation fields;
                  sending requires a knock store, transport, and local node ID for <code>sendKnock</code>, which are not composed here.
                </p>
              </>
            )}
          </Show>
        </section>
        <section aria-label="file transfer">
          <h2>files</h2>
          <label>choose a file<input type="file" disabled={!props.api.capabilities.files} onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file) void run(() => props.api.sendFile(peer(), file));
          }} /></label>
          <Show when={!props.api.capabilities.files}><p>file transfer is not configured.</p></Show>
        </section>
      </Show>
    </main>
  );
}
