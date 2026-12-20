import { render } from "solid-js/web";
import { HelloApp } from "./ui.jsx";
import { createWebApi } from "./web.js";

const root = document.getElementById("root");
if (!root) throw new Error("hello root element is missing");
if ("serviceWorker" in navigator) void navigator.serviceWorker.register("/sw.js");

render(() => <HelloApp api={createWebApi()} />, root);
