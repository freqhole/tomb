import { createSignal, onMount, Show } from "solid-js";
import type { HelloApi, HelloIdentity } from "./api.js";
import "./style.css";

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
  const [identity, setIdentity] = createSignal<HelloIdentity>();
  const [notice, setNotice] = createSignal("");
  const [peer, setPeer] = createSignal("");
  const [message, setMessage] = createSignal("");
  const [fileName, setFileName] = createSignal("");

  onMount(() => {
    void props.api.whoami().then(setIdentity).catch((error: unknown) => {
      setNotice(error instanceof Error ? error.message : String(error));
    });
  });

  return (
    <main>
      <header>
        <p class="eyebrow">hello tauri</p>
        <h1>hello haruspex</h1>
      </header>
      <Show when={notice()}><p role="alert">{notice()}</p></Show>
      <section aria-label="this device">
        <h2>this device</h2>
        <Show when={identity()} fallback={<p>loading the local identity…</p>}>
          {(current) => (
            <>
              <p>instance name: {current().name}</p>
              <CopyValue label="iroh node ID" value={current().nodeId} />
              <PeerKey value={current().peerKey} nodeId={current().nodeId} />
              <Show when={current().hubUrl} fallback={<p>no account hub is embedded</p>}>
                {(hubUrl) => <CopyValue label="account hub URL" value={hubUrl()} />}
              </Show>
            </>
          )}
        </Show>
      </section>
      <section aria-label="chat">
        <h2>chat</h2>
        <label>peer iroh node ID<input value={peer()} onInput={(event) => setPeer(event.currentTarget.value)} /></label>
        <label>message<textarea value={message()} onInput={(event) => setMessage(event.currentTarget.value)} /></label>
        <button disabled>send message</button>
        <p>sending is unavailable: this app has no authorized inbox-delivery path.</p>
      </section>
      <section aria-label="files">
        <h2>files</h2>
        <label>choose a file<input type="file" onChange={(event) => setFileName(event.currentTarget.files?.[0]?.name ?? "")} /></label>
        <Show when={fileName()}><p>selected: {fileName()}</p></Show>
        <button disabled>send file</button>
        <p>file delivery is unavailable because no verified blob offer and receiver are configured.</p>
      </section>
    </main>
  );
}
