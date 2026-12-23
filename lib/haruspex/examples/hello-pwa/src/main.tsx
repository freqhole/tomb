import { render } from "solid-js/web";
import "@freqhole/haruspex/theme.css";
import { openPeer } from "./peer.js";
import { HelloApp } from "./ui.jsx";
import "./style.css";

const root = document.getElementById("root");
if (!root) throw new Error("hello root element is missing");
if ("serviceWorker" in navigator) void navigator.serviceWorker.register("/sw.js");

void openPeer().then(
  peer => render(() => <HelloApp peer={peer} />, root),
  error => console.error("hello-pwa could not open its peer", error),
);
