import { render } from "solid-js/web";
import { createSignal } from "solid-js";
import "@freqhole/haruspex/theme.css";
import { Button, FirstRunFlow, Icon, navigate, Workspace, type SocialPanelRoute } from "@freqhole/haruspex/solid/ui";
import type { Peer, RemotePeer } from "@freqhole/haruspex/peer";
import { defaultUiTranslator as t } from "../../../ts/src/i18n/index.js";
import { notificationSink } from "../../../ts/src/peer/notification-sink.js";
import { bootstrap } from "./peer.js";
import "./style.css";

function HelloPwa(props: { peer: Peer | RemotePeer }) {
  const hostShareConfig = { shareUrls: [new URL(import.meta.env.BASE_URL, window.location.href).href] };
  const [route, setRoute] = createSignal<SocialPanelRoute>({ tab: "friends" });
  const [prompt, setPrompt] = createSignal(
    "Notification" in window && Notification.permission === "default" &&
      localStorage.getItem("hello-notifications-not-now") !== "yes",
  );
  const show = notificationSink((title, body, target) => {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    const notification = new Notification(title, { body, tag: `${target.kind}:${target.id}` });
    notification.onclick = () => {
      window.focus();
      setRoute(navigate(target));
      notification.close();
    };
  });
  const allow = () => {
    void Notification.requestPermission().then(() => setPrompt(false)).catch(console.error);
  };
  const later = () => {
    localStorage.setItem("hello-notifications-not-now", "yes");
    setPrompt(false);
  };
  return <main class="app-shell">
    {prompt() && <div class="notification-prompt" role="group" aria-label={t("inbox-notification-permission")}>
      <div class="notification-prompt__message">
        <span class="notification-prompt__icon"><Icon name="bell" /></span>
        <span>{t("inbox-notification-permission")}</span>
      </div>
      <div class="notification-prompt__actions">
        <Button variant="ghost" onClick={later}>{t("inbox-notification-permission-later")}</Button>
        <Button variant="primary" onClick={allow}>{t("inbox-notification-permission-allow")}</Button>
      </div>
    </div>}
    <Workspace peer={props.peer} chat="tab" route={route()} onRouteChange={setRoute} openFriendLinks
      hostShareConfig={hostShareConfig} notificationSink={show} />
  </main>;
}

const root = document.getElementById("root");
if (!root) throw new Error("hello root element is missing");
if ("serviceWorker" in navigator) void navigator.serviceWorker.register("/sw.js");

render(
  () => <FirstRunFlow bootstrap={bootstrap}>{peer => <HelloPwa peer={peer} />}</FirstRunFlow>,
  root,
);
