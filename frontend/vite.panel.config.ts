import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { existsSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const root = fileURLToPath(new URL(".", import.meta.url));

/** The plugin manifest points at panel/index.html, so the emitted panel.html is renamed after the build. */
const indexHtml = (): Plugin => {
  let outDir = "";
  return {
    name: "panel-index-html",
    apply: "build",
    configResolved(c) {
      outDir = resolve(c.root, c.build.outDir);
    },
    closeBundle() {
      const from = resolve(outDir, "panel.html");
      if (existsSync(from)) renameSync(from, resolve(outDir, "index.html"));
    },
  };
};

// Builds the ORCA panel into the plugin folder. Relative URLs only: the frame is served from orca-plugin-frame://<key>/.
export default defineConfig({
  root,
  base: "./",
  publicDir: false,
  plugins: [react(), tailwindcss(), indexHtml()],
  build: {
    outDir: "../orca-plugin/panel",
    emptyOutDir: true,
    modulePreload: false,
    cssCodeSplit: false,
    rollupOptions: { input: fileURLToPath(new URL("./panel.html", import.meta.url)) },
  },
});
