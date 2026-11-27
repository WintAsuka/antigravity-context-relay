#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeLanguage, syncStaticLocaleFiles } from "../lib/i18n.mjs";
import { isMainEntry } from "../lib/paths.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

export function parseLangArg(argv = process.argv.slice(2)) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--lang" && i + 1 < argv.length) {
      return argv[i + 1];
    }
    if (arg.startsWith("--lang=")) {
      return arg.slice(7);
    }
  }
  return "en";
}

export function checkStaticLocaleSync(pluginRoot = ROOT, lang = "en") {
  const code = normalizeLanguage(lang);
  const srcDir = path.join(pluginRoot, "locales", code);
  const mappings = [
    ["plugin.json", path.join(pluginRoot, "plugin.json")],
    ["AGENTS.md", path.join(pluginRoot, "rules", "AGENTS.md")],
    ["SKILL.md", path.join(pluginRoot, "skills", "handoff", "SKILL.md")],
  ];
  const mismatched = [];
  const files = [];
  for (const [srcName, destPath] of mappings) {
    const srcPath = path.join(srcDir, srcName);
    if (!fs.existsSync(srcPath) || !fs.existsSync(destPath)) {
      mismatched.push(path.relative(pluginRoot, destPath));
      continue;
    }
    const srcContent = fs.readFileSync(srcPath, "utf8");
    const destContent = fs.readFileSync(destPath, "utf8");
    if (srcContent !== destContent) {
      mismatched.push(path.relative(pluginRoot, destPath));
    } else {
      files.push(destPath);
    }
  }
  return {
    ok: mismatched.length === 0,
    check: true,
    language: code,
    files,
    mismatched,
  };
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(`Sync static locale files into repository root

Usage:
  node scripts/sync-locales.mjs [--lang <en|zh>] [--check]

Options:
  --lang <en|zh>    Source locale directory under locales/ (default: en)
  --check           Verify root static files match locales/<lang>/ byte-for-byte
  --help, -h        Show this help message`);
    return;
  }

  const lang = parseLangArg(argv);
  if (argv.includes("--check")) {
    const res = checkStaticLocaleSync(ROOT, lang);
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  const res = syncStaticLocaleFiles(ROOT, lang, { allowGitRepo: true });
  console.log(JSON.stringify({ ok: true, ...res }, null, 2));
}

if (isMainEntry(import.meta.url)) {
  main();
}
