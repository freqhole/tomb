import { render } from "solid-js/web";
import { createRemotePeer } from "../../../ts/src/peer/peer.js";
import "../../../ts/src/solid/ui/theme.css";
import { channel } from "./shell.js";
import { HelloTauriUi } from "./ui.jsx";

const root = document.getElementById("root");
if (!root) throw new Error("hello root element is missing");

const peer = createRemotePeer(channel);
render(() => <HelloTauriUi peer={peer} />, root);
