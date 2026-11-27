import fs from "node:fs";
import path from "node:path";

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

export function readJsonSafe(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function writeTextAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    fs.writeFileSync(filePath, content, "utf8");
  }
}

export function writeJsonAtomic(filePath, data) {
  writeTextAtomic(filePath, JSON.stringify(data, null, 2) + "\n");
}

function sleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  Atomics.wait(SLEEP_ARRAY, 0, 0, Math.floor(ms));
}

export function withFileLock(targetPath, fn, opts = {}) {
  const staleMs = Number.isFinite(opts?.staleMs) ? opts.staleMs : 15000;
  const retryDelayMs = Number.isFinite(opts?.retryDelayMs) ? opts.retryDelayMs : 20;
  const timeoutMs = Number.isFinite(opts?.timeoutMs) ? opts.timeoutMs : 5000;
  const strict = Boolean(opts?.strict);

  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = `${targetPath}.lock`;

  let fd = null;
  let acquired = false;
  let lastError = null;
  const deadline = Date.now() + Math.max(0, timeoutMs);

  while (true) {
    try {
      fd = fs.openSync(lockPath, "wx");
      acquired = true;
      try {
        const meta = JSON.stringify({ pid: process.pid, timestamp: Date.now() }) + "\n";
        fs.writeSync(fd, meta);
      } catch {
        // Metadata write failure does not invalidate lock ownership
      }
      break;
    } catch (err) {
      lastError = err;
      if (err?.code === "EEXIST") {
        let shouldRetryImmediately = false;
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > staleMs) {
            try {
              fs.unlinkSync(lockPath);
              shouldRetryImmediately = true;
            } catch {
              // Concurrent process unlinked or replaced the lock
            }
          }
        } catch {
          shouldRetryImmediately = true;
        }
        if (shouldRetryImmediately) continue;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        sleepSync(Math.max(1, Math.min(retryDelayMs, remaining)));
        continue;
      }
      break;
    }
  }

  if (!acquired && strict) {
    throw lastError || new Error(`Failed to acquire file lock: ${lockPath}`);
  }

  const release = () => {
    if (!acquired) return;
    acquired = false;
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
      fd = null;
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Ignore unlink error
    }
  };

  let isPromise = false;
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      isPromise = true;
      return result.finally(release);
    }
    return result;
  } finally {
    if (!isPromise) {
      release();
    }
  }
}

function cloneFallback(fallback) {
  if (fallback === null || typeof fallback !== "object") return fallback;
  try {
    return structuredClone(fallback);
  } catch {
    return Array.isArray(fallback) ? [...fallback] : { ...fallback };
  }
}

export function updateJsonLocked(filePath, mutator, fallback = {}, opts = {}) {
  return withFileLock(
    filePath,
    () => {
      let current = null;
      if (fs.existsSync(filePath)) {
        current = readJsonSafe(filePath, null);
      } else if (opts?.seedFromPath && fs.existsSync(opts.seedFromPath)) {
        current = readJsonSafe(opts.seedFromPath, null);
      }
      if (current === null || typeof current !== "object") {
        current = cloneFallback(fallback);
      }
      const next = mutator(current);
      const persisted = next === undefined ? current : next;
      writeJsonAtomic(filePath, persisted);
      return persisted;
    },
    opts
  );
}
