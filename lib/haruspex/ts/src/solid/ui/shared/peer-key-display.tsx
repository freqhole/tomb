import { createEffect, createSignal, onCleanup, Show, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import QRCode from "qrcode";
import { logger } from "../../../log.js";
import { buildFriendShareUrl } from "../../../share/peer-addr.js";
import { useT } from "../i18n/context.jsx";
import { Divider } from "../primitives/divider/index.jsx";
import { Icon } from "../primitives/icon/index.jsx";
import { Loading } from "../primitives/loading/index.js";
import { CopyButton } from "./copy-button.jsx";

const log = logger("solid.shared.peer-key");

type PeerKeyKind = "peer-id" | "profile" | "link-offer" | "invite" | "recovery";

const LABELS = {
  "peer-id": { label: "friends-detail-peer-id", copy: "friends-detail-copy-id", copyName: "panel-copy-peer-id", qr: "panel-peer-id-qr-title", failed: "panel-copy-failed" },
  // your own id, shown so someone else can add you; same display as "peer-id", plainer labels.
  profile: { label: "friends-share-profile", copy: "friends-detail-copy-id", copyName: "friends-share-profile-copy", qr: "friends-share-profile-qr", failed: "friends-share-profile-copy-failed" },
  "link-offer": { label: "devices-link-offer", copy: "devices-link-copy", copyName: "devices-link-copy", qr: "devices-link-offer-qr", failed: "devices-link-copy-failed" },
  invite: { label: "apps-invite-link", copy: "apps-invite-copy", copyName: "apps-invite-copy", qr: "apps-invite-qr", failed: "apps-invite-copy-failed" },
  recovery: { label: "devices-backup-code", copy: "devices-backup-copy", copyName: "devices-backup-copy", qr: "devices-backup-qr", failed: "backup-code-copy-failed" },
} as const;

export function PeerKeyDisplay(props: { value: string; kind?: PeerKeyKind; inlineQr?: boolean }) {
  const t = useT();
  const labels = () => LABELS[props.kind ?? "peer-id"];
  const idLike = () => (props.kind ?? "peer-id") === "peer-id" || props.kind === "profile";
  const [qrImage, setQrImage] = createSignal("");
  const [qrFailed, setQrFailed] = createSignal(false);
  createEffect(() => {
    if (!props.inlineQr) return;
    const value = props.value;
    let active = true;
    setQrImage("");
    setQrFailed(false);
    void QRCode.toDataURL(value, { errorCorrectionLevel: props.inlineQr ? "H" : "M", margin: 4, width: props.inlineQr ? 512 : 256 }).then(
      image => { if (active) setQrImage(image); },
      () => {
        if (active) setQrFailed(true);
      },
    );
    onCleanup(() => { active = false; });
  });
  const image = () => <Show when={qrImage()} fallback={
    qrFailed() ? <p role="alert">{t("panel-peer-id-qr-error")}</p> : <Loading />
  }>{src => <img src={src()} class={props.inlineQr ? "hx-device-qr" : undefined}
    alt={t(labels().qr)} width="256" height="256" />}</Show>;
  // cut in the middle; your own id has the row to itself, so it keeps more of both ends.
  const short = () => {
    const [head, tail] = props.kind === "profile" ? [22, 10] : [14, 6];
    return idLike() && props.value.length > head + tail + 1
      ? `${props.value.slice(0, head)}…${props.value.slice(-tail)}` : props.value;
  };
  return (
    <div class={idLike() ? "hx-peer-key" : "hx-peer-key hx-peer-key--offer"}>
      {/* an id speaks for itself; links and offers keep their label. */}
      <Show when={!idLike()}><span>{t(labels().label)}</span></Show>
      <code title={props.value}>{short()}</code>
      <CopyButton value={props.value} label={t(labels().copy)} ariaLabel={t(labels().copyName)} failed={t(labels().failed)} />
      <Show when={props.inlineQr && props.kind === "profile"}>
        <div class="hx-peer-key__or"><Divider decorative /><p>{t("friends-share-profile-scan")}</p></div>
      </Show>
      <Show when={props.inlineQr}><div class="hx-peer-key__qr">
        <Show when={qrImage()} fallback={image()}>
          <QrLightboxButton value={props.value} label={t(labels().qr)} class="hx-peer-key__enlarge">{image()}</QrLightboxButton>
        </Show>
      </div></Show>
      <Show when={idLike() && !props.inlineQr}>
        <QrLightboxButton value={props.value} label={t(labels().qr)} />
      </Show>
    </div>
  );
}

/** your own profile link or id, so someone else can send you a friend request. */
export function ShareProfile(props: { id: string; shareUrls?: readonly string[] }) {
  const t = useT();
  return <>
    <p>{t("friends-share-profile-detail")}</p>
    <PeerKeyDisplay value={buildFriendShareUrl(props.id, props.shareUrls) ?? props.id} kind="profile" inlineQr />
  </>;
}

/**
 * a qr code shown as big as the screen allows, for scanning across a room. the trigger is a qr icon
 * unless `children` gives it something else (the share screen's inline code).
 */
export function QrLightboxButton(props: { value: string; label: string; class?: string; children?: JSX.Element }) {
  const t = useT();
  const [qr, setQr] = createSignal<{ value: string; src: string }>();
  const src = () => {
    const cached = qr();
    return cached?.value === props.value ? cached.src : undefined;
  };
  let lightbox: HTMLDivElement | undefined;
  const open = () => {
    lightbox?.showPopover?.();
    if (src()) return;
    const value = props.value;
    void QRCode.toDataURL(value, { errorCorrectionLevel: "M", margin: 4, width: 1024 })
      .then(src => { if (props.value === value) setQr({ value, src }); }, () => log.error("qr", "qr code failed"));
  };
  return <>
    <button type="button" class={props.children ? props.class : `hx-button hx-button--ghost ${props.class ?? ""}`}
      data-icon-only={props.children ? undefined : ""} aria-label={t(props.children ? "panel-qr-enlarge" : "panel-peer-id-qr")}
      title={t(props.children ? "panel-qr-enlarge" : "panel-peer-id-qr")}
      onClick={open}>{props.children ?? <Icon name="qr" />}</button>
    <Portal><div ref={element => { lightbox = element; element.setAttribute("popover", "auto"); }}
      class="hx-peer-key__lightbox" role="dialog" aria-label={props.label}>
      <button type="button" aria-label={t("panel-peer-id-qr-close")} onClick={() => lightbox?.hidePopover?.()}>
        <Show when={src()} fallback={<Loading />}>{image => <img src={image()} alt={props.label} />}</Show>
      </button>
    </div></Portal>
  </>;
}
