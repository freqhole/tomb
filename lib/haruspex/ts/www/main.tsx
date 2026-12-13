import { render } from "solid-js/web";
import { App } from "./app.jsx";
import { siteConfig } from "./site.config.js";
import "./style.css";

const root = document.getElementById("root");
if (!root) throw new Error("missing website root");
document.title = siteConfig.translate("site-title");
document.documentElement.lang = siteConfig.localization.locale;
for (const [token, value] of Object.entries(siteConfig.theme ?? {})) {
  document.documentElement.style.setProperty(token, value);
}
render(() => <App />, root);
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  void navigator.serviceWorker
    .register(`${import.meta.env.BASE_URL}sw.js`)
    .catch(siteConfig.onError);
}
