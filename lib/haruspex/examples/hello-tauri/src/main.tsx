import { render } from "solid-js/web";
import { createRemoteBootstrap } from "../../../ts/src/peer/bootstrap/remote.js";
import { FirstRunFlow } from "../../../ts/src/solid/ui/index.js";
import "../../../ts/src/solid/ui/theme.css";
import { channel } from "./shell.js";
import { HelloTauriUi } from "./ui.jsx";
import "./style.css";

const root = document.getElementById("root");
if (!root) throw new Error("hello root element is missing");

const bootstrap = createRemoteBootstrap(channel);
render(() => (
  <FirstRunFlow bootstrap={bootstrap}>
    {peer => <HelloTauriUi peer={peer} />}
  </FirstRunFlow>
), root);
