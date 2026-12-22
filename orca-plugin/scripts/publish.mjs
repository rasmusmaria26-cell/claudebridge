// Stages (and, only when asked, publishes) the public release repository for the ORCA plugin.
//
//   npm run release:stage                      stage + validate; writes nothing outside .release/ (safe, default)
//   node scripts/publish.mjs --publish --confirm <owner/repo>@v<version>
//                                              create/update the GitHub repo, push main, tag, add the topic
//
// The release repo root holds ONLY: orca-plugin.json, worker.mjs, panel/ (a copy of dist/), plus LICENSE and
// README.md from ./release. dist/ itself stays exactly what ORCA hashes and the user approves.
// Publishing is public and uses the caller's own GitHub login, so it needs the exact --confirm string.
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, access } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, extname } from "node:path";
import { tmpdir } from "node:os";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const stage = join(root, ".release");

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
};

const repo = opt("--repo") ?? "rasmusmaria26-cell/claudebridge-orca-plugin";
const remote = opt("--remote") ?? `https://github.com/${repo}.git`; // override for a rehearsal against a local bare repo
const useGh = !flag("--no-gh");
const ALLOWED_ROOT = new Set(["orca-plugin.json", "worker.mjs", "panel", "LICENSE", "README.md"]);
const BANNED_EXT = new Set([".ttf", ".otf", ".woff", ".woff2", ".exe", ".dll", ".node", ".so", ".dylib", ".bin", ".pem", ".key"]);
const MAX_BYTES = 50 * 1024 * 1024;

const fail = (m) => {
  console.error(`\nERROR: ${m}`);
  process.exit(1);
};
const run = (cmd, args, o = {}) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", shell: process.platform === "win32" && cmd === "orca", ...o });
  if (r.error) fail(`${cmd}: ${r.error.message}`);
  return r;
};
const must = (cmd, args, o) => {
  const r = run(cmd, args, o);
  if (r.status !== 0) fail(`${cmd} ${args.join(" ")} failed:\n${r.stdout}${r.stderr}`);
  return r.stdout.trim();
};

async function walk(dir, base = dir, out = []) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await walk(p, base, out);
    else out.push({ rel: p.slice(base.length + 1).replaceAll("\\", "/"), size: (await stat(p)).size });
  }
  return out;
}

const manifest = JSON.parse(await readFile(join(root, "orca-plugin.json"), "utf8"));
const version = manifest.version;
const tag = `v${version}`;
if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`version "${version}" is not X.Y.Z`);
if (manifest.license !== "MIT") fail(`manifest license is "${manifest.license}", expected MIT to match release/LICENSE`);

try {
  await access(join(dist, "worker.mjs"));
} catch {
  fail('dist/ is missing. Run "npm run build" and "npm run package" here (and "npm run build:panel" in ../frontend) first.');
}
const distManifest = JSON.parse(await readFile(join(dist, "orca-plugin.json"), "utf8"));
if (distManifest.version !== version) fail(`dist/ is stale (version ${distManifest.version}, source ${version}). Re-run "npm run package".`);

// 1. Stage: dist/ + LICENSE + README.md
await rm(stage, { recursive: true, force: true });
await mkdir(stage, { recursive: true });
await cp(dist, stage, { recursive: true });
for (const f of ["LICENSE", "README.md"]) await cp(join(root, "release", f), join(stage, f));

// 2. Layout and content guard
const files = await walk(stage);
const top = new Set(files.map((f) => f.rel.split("/")[0]));
for (const t of top) if (!ALLOWED_ROOT.has(t)) fail(`unexpected item at release root: ${t}`);
for (const need of ALLOWED_ROOT) if (!top.has(need)) fail(`missing at release root: ${need}`);
let total = 0;
for (const f of files) {
  total += f.size;
  if (BANNED_EXT.has(extname(f.rel).toLowerCase())) fail(`banned file type: ${f.rel}`);
  if (/(^|\/)(node_modules|\.git|\.env[^/]*)(\/|$)/.test(f.rel)) fail(`banned path: ${f.rel}`);
}
if (total > MAX_BYTES) fail(`release is ${total} bytes; ORCA's limit is ${MAX_BYTES}`);
const SECRET = /(cb[ha]t_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;
for (const f of files) {
  if (/\.(js|mjs|json|html|css|svg|md)$/.test(f.rel) || f.rel === "LICENSE") {
    if (SECRET.test(await readFile(join(stage, f.rel), "utf8"))) fail(`possible secret in ${f.rel}`);
  }
}

// 3. ORCA's own validation of the exact folder that will be published
const validate = JSON.parse(must("orca", ["plugin", "validate", stage, "--json"]));
if (!validate.ok || !validate.result?.valid) fail(`orca plugin validate failed:\n${JSON.stringify(validate, null, 2)}`);
const inspect = JSON.parse(must("orca", ["plugin", "inspect", stage, "--json"]));
const grants = inspect.result.plugin.grants;

console.log(`Release  ${repo}  ${tag}`);
console.log(`Staged   ${stage}`);
console.log(`Hash     ${inspect.result.contentHash}  (${files.length} files, ${total} bytes)`);
console.log(`Grants   ${grants.execution}; ${grants.capabilities.map((c) => c.kind).join(", ")}`);
console.log("Files at the release root:");
for (const f of files.sort((a, b) => a.rel.localeCompare(b.rel))) console.log(`  ${f.rel}  (${f.size} B)`);

if (!flag("--publish")) {
  console.log(`\nDry run only. To publish: node scripts/publish.mjs --publish --confirm ${repo}@${tag}`);
  process.exit(0);
}

// 4. Publish (public; uses the caller's own git and gh credentials)
if (opt("--confirm") !== `${repo}@${tag}`) fail(`--confirm must be exactly "${repo}@${tag}"`);
const owner = repo.split("/")[0];
if (useGh) {
  const login = must("gh", ["api", "user", "-q", ".login"]);
  if (login.toLowerCase() !== owner.toLowerCase()) fail(`gh is signed in as "${login}", but the repository owner is "${owner}"`);
  const exists = run("gh", ["repo", "view", repo]).status === 0;
  if (!exists) {
    must("gh", ["repo", "create", repo, "--public", "--description", "ClaudeBridge panel for ORCA (built release of the ClaudeBridge monorepo's orca-plugin)"]);
    console.log(`Created public repository ${repo}`);
  }
}
const work = await mkdtemp(join(tmpdir(), "cb-plugin-release-"));
try {
  const git = (...a) => must("git", a, { cwd: work });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", remote);
  const remoteMain = run("git", ["ls-remote", "--exit-code", "--heads", "origin", "main"], { cwd: work });
  if (remoteMain.status === 0) {
    git("fetch", "-q", "origin", "main");
    git("reset", "-q", "--hard", "origin/main");
    for (const e of await readdir(work)) if (e !== ".git") await rm(join(work, e), { recursive: true, force: true });
  }
  const tags = run("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`], { cwd: work }).stdout.trim();
  if (tags) fail(`tag ${tag} already exists on ${repo}; bump "version" in orca-plugin.json first`);
  await cp(stage, work, { recursive: true });
  git("add", "-A");
  if (run("git", ["diff", "--cached", "--quiet"], { cwd: work }).status === 0) fail("nothing changed since the last release; bump the version first");
  git("commit", "-q", "-m", `Release ${tag}`);
  git("push", "origin", "main");
  git("tag", "-a", tag, "-m", tag);
  git("push", "origin", tag);
  console.log(`Pushed main and ${tag} (${git("rev-parse", "--short", "HEAD")})`);
} finally {
  await rm(work, { recursive: true, force: true });
}
if (useGh) must("gh", ["repo", "edit", repo, "--add-topic", "orca-plugin"]);
console.log(`\nDirectory:  https://www.onorca.dev/plugins/${repo}`);
console.log(`Verify:     orca plugin install ${repo}@${tag}   (ORCA will ask for approval; do not add --approve blindly)`);
