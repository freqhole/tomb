import { render } from "solid-js/web";
import "@freqhole/haruspex/theme.css";
import { FirstRunFlow } from "@freqhole/haruspex/solid/ui";
import { bootstrap } from "./peer.js";
import { HelloApp } from "./ui.jsx";
import "./style.css";

const root = document.getElementById("root");
if (!root) throw new Error("hello root element is missing");
if ("serviceWorker" in navigator) void navigator.serviceWorker.register("/sw.js");

render(
  () => <FirstRunFlow bootstrap={bootstrap}>{peer => <HelloApp peer={peer} />}</FirstRunFlow>,
  root,
);
