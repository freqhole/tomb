// mount the full browser reference app.
import { render } from "solid-js/web";
import { HelloApp } from "./ui.jsx";
import { HELLO_HARUSPEX_APP } from "./apps.js";
import "./hello.css";

const root = document.getElementById("root");
if (!root) throw new Error("hello root element is missing");
if ("serviceWorker" in navigator) {
  void navigator.serviceWorker.register("/sw.js");
}

void import("./web.js")
  .then(({ createWebApi }) => createWebApi(HELLO_HARUSPEX_APP))
  .then((client) => render(() => <HelloApp api={client} />, root));
