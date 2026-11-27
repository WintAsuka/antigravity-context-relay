import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, "..");

export function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function withEnv(envPatch, fn) {
  const prev = {};
  for (const key of Object.keys(envPatch)) {
    prev[key] = process.env[key];
    if (envPatch[key] === undefined || envPatch[key] === null) {
      delete process.env[key];
    } else {
      process.env[key] = String(envPatch[key]);
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, val] of Object.entries(prev)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

export function pbVarint(n) {
  let v = BigInt(n);
  const out = [];
  while (true) {
    const b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) out.push(b | 0x80);
    else {
      out.push(b);
      return Buffer.from(out);
    }
  }
}

export function pbBytes(fn, buf) {
  return Buffer.concat([pbVarint((fn << 3) | 2), pbVarint(buf.length), buf]);
}

export function pbStr(fn, s) {
  return pbBytes(fn, Buffer.from(s, "utf8"));
}

export function pbInt(fn, v) {
  return Buffer.concat([pbVarint((fn << 3) | 0), pbVarint(v)]);
}

export function runSubprocess(scriptPath, { args = [], stdin = "", env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env };
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined || v === null) {
        delete childEnv[k];
      } else {
        childEnv[k] = String(v);
      }
    }
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: ROOT,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
    if (stdin) {
      child.stdin.write(stdin);
    }
    child.stdin.end();
  });
}
