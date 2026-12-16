#!/usr/bin/env node
// Reads or bumps the SDK version in every file that carries it.
//   node codegen/version.mjs --lang typescript|csharp|java|php            prints the version
//   node codegen/version.mjs --lang <lang> --bump major|minor|patch       bumps and prints it
//   node codegen/version.mjs --lang <lang> --check v1.2.3                 fails unless the tag matches
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);

// Per language: [file, pattern whose group 2 is the version]. The first entry is the source of truth.
const FILES = {
  typescript: [
    ["package.json", /^(  "version": ")([^"]+)(")/m],
    ["package-lock.json", /^(  "version": ")([^"]+)(")/m],
    ["package-lock.json", /("packages": \{\s*"": \{\s*"name": "[^"]+",\s*"version": ")([^"]+)(")/],
    ["src/version.ts", /(SDK_VERSION = ")([^"]+)(")/],
  ],
  csharp: [["src/Tillor/Tillor.csproj", /(<Version>)([^<]+)(<\/Version>)/]],
  java: [
    ["pom.xml", /(<artifactId>tillor-java<\/artifactId>\s*<version>)([^<]+)(<\/version>)/],
    ["src/main/java/eu/tillor/sdk/Tillor.java", /(VERSION = ")([^"]+)(")/],
  ],
  php: [["src/Tillor.php", /(const VERSION = ')([^']+)(')/]],
};

const files = FILES[args.lang];
if (!files) throw new Error(`--lang must be one of ${Object.keys(FILES).join(", ")}`);
const read = (f) => readFileSync(join(root, f), "utf8");
const current = read(files[0][0]).match(files[0][1])?.[2];
if (!current) throw new Error(`no version in ${files[0][0]}`);

if (args.check) {
  const tag = args.check.replace(/^refs\/tags\//, "").replace(/^v/, "");
  for (const [file, re] of files) {
    if (!existsSync(join(root, file))) continue;
    const v = read(file).match(re)?.[2];
    if (v !== tag) {
      console.error(`Tag v${tag} does not match ${file} (${v}). Bump the version on main before tagging.`);
      process.exit(1);
    }
  }
  console.log(tag);
} else if (args.bump) {
  const [major, minor, patch] = current.split(/[.-]/).map(Number);
  const next = { major: `${major + 1}.0.0`, minor: `${major}.${minor + 1}.0`, patch: `${major}.${minor}.${patch + 1}` }[args.bump];
  if (!next) throw new Error("--bump must be major, minor or patch");
  for (const [file, re] of files) {
    if (!existsSync(join(root, file))) continue;
    const text = read(file);
    if (!re.test(text)) throw new Error(`no version in ${file}`);
    writeFileSync(join(root, file), text.replace(re, `$1${next}$3`));
  }
  console.log(next);
} else {
  console.log(current);
}
