#!/usr/bin/env node
// Regenerates one SDK: fetch the spec, check it, run the pinned Kiota, emit the facade.
//   node codegen/generate.mjs --lang typescript|csharp|java|php [--spec <url|file>] [--out <repo root>]
import { execFileSync } from "node:child_process";
import { inflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildOperations, loadSpec, validateSpec } from "./spec.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(readFileSync(join(here, "config.json"), "utf8"));

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
const lang = args.lang;
const target = config.languages[lang];
if (!target) throw new Error(`--lang must be one of ${Object.keys(config.languages).join(", ")}`);
const root = resolve(args.out ?? join(here, ".."));
const specSource = args.spec ?? process.env.TILLOR_OPENAPI_URL ?? config.specUrl;

/** Extracts a zip (stored or deflated entries) without unzip or python on the machine. */
function extractZip(zip, dir) {
  let eocd = zip.length - 22;
  while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error("kiota zip: no end of central directory");
  let entry = zip.readUInt32LE(eocd + 16);
  for (let i = 0, count = zip.readUInt16LE(eocd + 10); i < count; i++) {
    const method = zip.readUInt16LE(entry + 10);
    const size = zip.readUInt32LE(entry + 20);
    const nameLength = zip.readUInt16LE(entry + 28);
    const extraLength = zip.readUInt16LE(entry + 30);
    const commentLength = zip.readUInt16LE(entry + 32);
    const local = zip.readUInt32LE(entry + 42);
    const name = zip.toString("utf8", entry + 46, entry + 46 + nameLength);
    entry += 46 + nameLength + extraLength + commentLength;
    const target = resolve(dir, name);
    if (!target.startsWith(resolve(dir) + "/")) throw new Error(`kiota zip: unsafe path ${name}`);
    if (name.endsWith("/")) {
      mkdirSync(target, { recursive: true });
      continue;
    }
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + size);
    mkdirSync(dirname(target), { recursive: true });
    if (method === 0) writeFileSync(target, data);
    else if (method === 8) writeFileSync(target, inflateRawSync(data));
    else throw new Error(`kiota zip: unsupported compression ${method} for ${name}`);
  }
}

async function kiotaBinary() {
  if (process.env.KIOTA_BIN) return process.env.KIOTA_BIN;
  const { version, url, sha256 } = config.kiota;
  const dir = join(here, ".cache", `kiota-${version}`);
  const bin = join(dir, "kiota");
  if (existsSync(bin)) return bin;
  mkdirSync(dir, { recursive: true });
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download ${url}: ${res.status}`);
  const zip = Buffer.from(await res.arrayBuffer());
  const actual = createHash("sha256").update(zip).digest("hex");
  if (actual !== sha256) throw new Error(`kiota ${version}: sha256 ${actual}, expected ${sha256}`);
  extractZip(zip, dir);
  chmodSync(bin, 0o755);
  return bin;
}

const spec = await loadSpec(specSource);
const problems = validateSpec(spec);
if (problems.length) {
  console.error(`The spec at ${specSource} has ${problems.length} problem(s) to fix upstream:`);
  for (const p of problems.slice(0, 50)) console.error(`  - ${p}`);
  process.exit(1);
}
const ops = buildOperations(spec);

const specDir = join(root, "openapi");
mkdirSync(specDir, { recursive: true });
writeFileSync(join(specDir, "openapi.json"), `${JSON.stringify(spec, null, 2)}\n`);
rmSync(join(specDir, "patches.json"), { force: true });

const generatedDir = join(root, target.generatedDir);
rmSync(generatedDir, { recursive: true, force: true });
execFileSync(
  await kiotaBinary(),
  [
    "generate",
    "--openapi", join(specDir, "openapi.json"),
    "--language", target.kiotaLanguage,
    "--output", generatedDir,
    "--class-name", target.clientClass,
    "--namespace-name", target.namespace,
    "--exclude-backward-compatible",
    "--clean-output",
    "--log-level", "Error",
  ],
  { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, KIOTA_TUTORIAL_ENABLED: "false", KIOTA_OFFLINE_ENABLED: "true", DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: "1" } },
);
rmSync(join(generatedDir, "kiota-lock.json"), { force: true });

const emitter = await import(`./emit/${lang}.mjs`);
const files = emitter.emit({ ops, spec, root, target, config });
for (const [path, content] of Object.entries(files)) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}
const summary = {
  operations: ops.length,
  resources: new Set(ops.map((o) => o.resource)).size,
  paginated: ops.filter((o) => o.paginated).length,
  files: Object.keys(files),
};
console.log(JSON.stringify(summary, null, 2));
