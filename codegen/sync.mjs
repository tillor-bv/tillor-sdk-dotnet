#!/usr/bin/env node
// Spec sync for the release workflow (.forgejo/workflows/sync.yml).
//   node codegen/sync.mjs plan  --lang <lang>   compares the live spec with openapi/openapi.json
//   node codegen/sync.mjs apply --lang <lang>   regenerates from it, bumps the version, adds a changelog entry
// Both write key=value lines to $GITHUB_OUTPUT (and print them).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildOperations, loadSpec } from "./spec.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const config = JSON.parse(readFileSync(join(here, "config.json"), "utf8"));
const [command, ...rest] = process.argv.slice(2);
const args = Object.fromEntries(rest.reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
const lang = args.lang;
const cache = join(here, ".cache");
const livePath = join(cache, "live-openapi.json");
const committedPath = join(root, "openapi", "openapi.json");

const output = (values) => {
  for (const [k, v] of Object.entries(values)) {
    console.log(`${k}=${v}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
  }
};
const canonical = (spec) => JSON.stringify(spec);
const hashOf = (spec) => createHash("sha256").update(canonical(spec)).digest("hex").slice(0, 12);
const node = (script, ...a) => execFileSync(process.execPath, [join(here, script), ...a], { cwd: root, encoding: "utf8" }).trim();

if (command === "plan") {
  mkdirSync(cache, { recursive: true });
  const live = await loadSpec(process.env.TILLOR_OPENAPI_URL ?? config.specUrl);
  writeFileSync(livePath, `${JSON.stringify(live, null, 2)}\n`);
  const committed = JSON.parse(readFileSync(committedPath, "utf8"));
  const version = node("version.mjs", "--lang", lang);
  const tagged = execFileSync("git", ["tag", "--list", `v${version}`], { cwd: root, encoding: "utf8" }).trim() !== "";
  output({ changed: canonical(live) !== canonical(committed), version, tagged, spec_hash: hashOf(live) });
} else if (command === "apply") {
  if (!existsSync(livePath)) throw new Error("run plan first");
  const live = JSON.parse(readFileSync(livePath, "utf8"));
  const committed = JSON.parse(readFileSync(committedPath, "utf8"));
  const before = new Set(buildOperations(committed).map((o) => `${o.httpMethod.toUpperCase()} ${o.path}`));
  const after = new Set(buildOperations(live).map((o) => `${o.httpMethod.toUpperCase()} ${o.path}`));
  const added = [...after].filter((k) => !before.has(k));
  const removed = [...before].filter((k) => !after.has(k));

  const breaking = await breakingChanges(committedPath, livePath);
  // oasdiff ignores x-tillor-sdk, yet it decides the SDK surface: a renamed or moved method
  // (resource/method) and a changed redirect mode (bytes or a URL) break callers.
  const surface = (ops) =>
    new Map(ops.map((o) => [`${o.httpMethod.toUpperCase()} ${o.path}`, { key: o.key, mode: o.locationRedirect ? "location" : o.fileRedirect ? "follow" : "none" }]));
  const surfaceBefore = surface(buildOperations(committed));
  const sdkChanges = [];
  for (const [op, now] of surface(buildOperations(live))) {
    const was = surfaceBefore.get(op);
    if (!was) continue;
    if (was.key !== now.key) sdkChanges.push(`${was.key} is now ${now.key}`);
    else if (was.mode !== now.mode) sdkChanges.push(`${now.key} now returns ${now.mode === "location" ? "the redirect URL" : "a different result"}`);
  }
  if (sdkChanges.length) {
    breaking.count += sdkChanges.length;
    breaking.summary ||= sdkChanges[0];
  }
  execFileSync(process.execPath, [join(here, "generate.mjs"), "--lang", lang, "--spec", livePath], { cwd: root, stdio: "inherit" });
  // 0.x: a breaking change bumps the minor version, anything else the patch version.
  const [major] = node("version.mjs", "--lang", lang).split(".").map(Number);
  const bump = breaking.count > 0 ? (major === 0 ? "minor" : "major") : major === 0 ? "patch" : "minor";
  const version = node("version.mjs", "--lang", lang, "--bump", bump);
  const hash = hashOf(live);

  const lines = [
    `## ${version} (${new Date().toISOString().slice(0, 10)})`,
    "",
    `- Sync with API spec ${hash} (info.version ${live.info?.version ?? "unknown"}).`,
    ...(breaking.count > 0 ? [`- Breaking: ${breaking.count} change(s) found by oasdiff and in the SDK names${breaking.summary ? `, e.g. ${breaking.summary}` : ""}.`] : []),
    ...(added.length ? [`- Added: ${added.slice(0, 10).join(", ")}${added.length > 10 ? ` and ${added.length - 10} more` : ""}.`] : []),
    ...(removed.length ? [`- Removed: ${removed.slice(0, 10).join(", ")}${removed.length > 10 ? ` and ${removed.length - 10} more` : ""}.`] : []),
    "",
  ];
  const changelog = join(root, "CHANGELOG.md");
  const head = "# Changelog\n\n";
  const existing = existsSync(changelog) ? readFileSync(changelog, "utf8").replace(head, "") : "";
  writeFileSync(changelog, head + lines.join("\n") + "\n" + existing);
  output({ version, spec_hash: hash, breaking: breaking.count, bump });
} else {
  throw new Error("usage: sync.mjs plan|apply --lang <lang>");
}

/** Breaking changes between two specs, by the pinned oasdiff. A failing oasdiff counts as breaking. */
async function breakingChanges(base, revision) {
  const { version, url, sha256 } = config.oasdiff;
  const dir = join(cache, `oasdiff-${version}`);
  const bin = process.env.OASDIFF_BIN ?? join(dir, "oasdiff");
  if (!existsSync(bin)) {
    mkdirSync(dir, { recursive: true });
    const res = await fetch(url);
    if (!res.ok) throw new Error(`download ${url}: ${res.status}`);
    const tgz = Buffer.from(await res.arrayBuffer());
    const actual = createHash("sha256").update(tgz).digest("hex");
    if (actual !== sha256) throw new Error(`oasdiff ${version}: sha256 ${actual}, expected ${sha256}`);
    writeFileSync(join(dir, "oasdiff.tar.gz"), tgz);
    execFileSync("tar", ["xzf", "oasdiff.tar.gz", "oasdiff"], { cwd: dir });
    chmodSync(bin, 0o755);
  }
  try {
    const out = execFileSync(bin, ["breaking", base, revision, "--format", "json"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const changes = JSON.parse(out || "[]").filter((c) => (c.level ?? 3) >= 3);
    return { count: changes.length, summary: changes[0] ? `${changes[0].operation ?? ""} ${changes[0].path ?? ""}: ${changes[0].text ?? changes[0].id}`.trim() : "" };
  } catch (error) {
    console.warn(`::warning::oasdiff failed (${error.message?.split("\n")[0]}); treating the change as breaking.`);
    return { count: 1, summary: "oasdiff could not compare the specs" };
  }
}
