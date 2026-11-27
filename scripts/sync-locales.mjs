#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syncStaticLocaleFiles } from "../lib/i18n.mjs";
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

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(`Sync static locale files into repository root

Usage:
  node scripts/sync-locales.mjs [--lang <en|zh>]

Options:
  --lang <en|zh>    Source locale directory under locales/ (default: en)
  --help, -h        Show this help message`);
    return;
  }

  const lang = parseLangArg(argv);
  const res = syncStaticLocaleFiles(ROOT, lang, { allowGitRepo: true });
  console.log(JSON.stringify({ ok: true, ...res }, null, 2));
}

if (isMainEntry(import.meta.url)) {
  main();
}
