// Stages the folder ORCA should load: only the manifest, the bundled worker and the built panel.
// node_modules and sources stay out, so ORCA hashes (and the user approves) exactly what ships.
import { cp, mkdir, rm, access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "dist");

for (const f of ["worker.mjs", "panel/index.html"]) {
  try {
    await access(join(root, f));
  } catch {
    console.error(`Missing ${f}. Run "npm run build" here and "npm run build:panel" in ../frontend first.`);
    process.exit(1);
  }
}

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await cp(join(root, "orca-plugin.json"), join(out, "orca-plugin.json"));
await cp(join(root, "worker.mjs"), join(out, "worker.mjs"));
await cp(join(root, "panel"), join(out, "panel"), { recursive: true });
console.log(`Staged ${out}`);
