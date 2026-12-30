import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { necropolisFrontend } from "../web/vite.config.ts";

const bootstrap = fileURLToPath(new URL("../web/src/bootstrap-shell.ts", import.meta.url));

export default function shellFrontend(env: Parameters<typeof necropolisFrontend>[0]): ReturnType<typeof necropolisFrontend> {
  const config = necropolisFrontend(env);
  return {
    ...config,
    resolve: {
      ...config.resolve,
      alias: [
        // keep the web HTML and wall view; replace only their peer startup.
        { find: /^\.\/bootstrap-web\.ts$/, replacement: bootstrap },
        ...(Array.isArray(config.resolve?.alias) ? config.resolve.alias : []),
      ],
    },
    build: { ...config.build, outDir: "../shell/dist" },
    plugins: [
      ...(config.plugins ?? []),
      {
        name: "necropolis-shell-no-wasm",
        apply: "build",
        writeBundle({ dir }) {
          if (!dir) this.error("shell frontend must build to a directory");
          const files = readdirSync(dir, { recursive: true }).filter(file => /\.wasm$/i.test(file));
          if (files.length) this.error(`shell frontend must not contain Wasm: ${files.join(", ")}`);
        },
      },
    ],
  };
}
