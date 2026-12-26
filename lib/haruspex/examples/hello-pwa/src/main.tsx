import { render } from "solid-js/web";
import "@freqhole/haruspex/theme.css";
import { FirstRunFlow, Workspace } from "@freqhole/haruspex/solid/ui";
import { bootstrap } from "./peer.js";
import "./style.css";

const root = document.getElementById("root");
if (!root) throw new Error("hello root element is missing");
if ("serviceWorker" in navigator) void navigator.serviceWorker.register("/sw.js");

render(
  () => <FirstRunFlow bootstrap={bootstrap}>{peer => <Workspace peer={peer} chat="tab" />}</FirstRunFlow>,
  root,
);
