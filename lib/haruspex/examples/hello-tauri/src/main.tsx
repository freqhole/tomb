import { render } from "solid-js/web";
import { HelloApp } from "./ui.jsx";
import { createTauriApi } from "./tauri.js";

const root = document.getElementById("root");
if (!root) throw new Error("hello root element is missing");

render(() => <HelloApp api={createTauriApi()} />, root);
