// FigureWhispr keeps its own profile (%APPDATA%\FigureWhispr) so it can be
// installed beside a stock OpenWhispr, whose profile is %APPDATA%\open-whispr.
// The first launch copies that profile over, so settings, API keys, the
// dictionary, history and recordings carry across. Runs before the app is
// ready, synchronously, under the single-instance lock, and never touches the
// source.
const fs = require("fs");
const path = require("path");

// Rebuilt by Chromium, owned by a running instance, or tied to the OpenWhispr
// account and workspace this build doesn't have.
const SKIPPED_NAMES = new Set([
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GrShaderCache",
  "ShaderCache",
  "Shared Dictionary",
  "Crashpad",
  "logs",
  "sidecar-pids",
  "lockfile",
  "LOCK",
  "SingletonLock",
  "SingletonCookie",
  "SingletonSocket",
  "DIPS",
  "DIPS-wal",
  ".updaterId",
  "auth-token.bin",
  "account-scope-binding.json",
  "workspace-policy.json",
]);

// A profile without these isn't the user's: the import fails rather than
// starting with half of their data.
const CRITICAL_NAMES = [
  "Local Storage",
  "secure-keys",
  ".env",
  "transcriptions.db",
  "transcriptions.db-wal",
];
// What a profile that has been used holds. The folder alone says nothing: the
// single-instance lock already creates it.
const PROFILE_NAMES = ["Local Storage", "transcriptions.db", ".env", "secure-keys"];
// Marks a profile as this app's own. Reset app data empties the profile but
// leaves this, so the next launch starts fresh rather than importing again.
const PROFILE_MARKER = ".figurewhispr-profile";
// Written into the staging copy once every file is there.
const COPIED_MARKER = ".import-copied";
// How often a failed import is tried again before the app starts without it.
const MAX_ATTEMPTS = 2;
const RETRY_DELAYS_MS = [50, 150, 300, 500];

const failuresPath = (targetDir) => `${targetDir}.import-failures`;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Antivirus and the indexer hold new files for a moment on Windows.
function withRetries(operation) {
  for (const delay of [...RETRY_DELAYS_MS, null]) {
    try {
      return operation();
    } catch (error) {
      if (delay === null || !["EPERM", "EBUSY", "EACCES"].includes(error?.code)) throw error;
      sleepSync(delay);
    }
  }
}

function copyTree(source, target, { root, skipped }) {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (SKIPPED_NAMES.has(entry.name)) continue;
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    try {
      if (entry.isDirectory()) copyTree(from, to, { root, skipped });
      else if (entry.isFile()) fs.copyFileSync(from, to);
    } catch (error) {
      const topLevel = path.relative(root, from).split(path.sep)[0];
      if (error?.code === "ENOSPC" || CRITICAL_NAMES.includes(topLevel)) throw error;
      // A file a running OpenWhispr holds exclusively; the rest still comes over.
      skipped.push(from);
    }
  }
}

function readFailures(targetDir) {
  try {
    return Number(fs.readFileSync(failuresPath(targetDir), "utf8")) || 0;
  } catch {
    return 0;
  }
}

const hasProfile = (dir) =>
  [PROFILE_MARKER, ...PROFILE_NAMES].some((name) => fs.existsSync(path.join(dir, name)));

function markProfile(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, PROFILE_MARKER), "");
  } catch {
    // The profile's own files say the same once the app has run.
  }
}

function settle(targetDir, outcome) {
  markProfile(targetDir);
  fs.rmSync(failuresPath(targetDir), { force: true });
  return outcome;
}

/**
 * Copies `legacyDir` to `targetDir` unless `targetDir` already holds a profile.
 * Returns "imported", "fresh" (nothing to import, or it failed too often),
 * "existing", or "failed": the app should then quit so the next launch tries
 * again, since a profile created now would never be imported over.
 */
function importLegacyUserData(legacyDir, targetDir, { log = console } = {}) {
  // Copy beside the target and move at the end, so an interrupted copy is
  // redone on the next launch instead of leaving a half profile in place.
  const staging = `${targetDir}.importing`;
  const copied = path.join(staging, COPIED_MARKER);
  try {
    // A finished copy whose move was cut short is only moved the rest of the way.
    if (!fs.existsSync(copied)) {
      if (hasProfile(targetDir)) return settle(targetDir, "existing");
      if (!fs.existsSync(legacyDir) || !fs.statSync(legacyDir).isDirectory())
        return settle(targetDir, "fresh");
      if (readFailures(targetDir) >= MAX_ATTEMPTS) return settle(targetDir, "fresh");
      fs.rmSync(staging, { recursive: true, force: true });
      const skipped = [];
      copyTree(legacyDir, staging, { root: legacyDir, skipped });
      if (skipped.length > 0) {
        log.warn?.(
          `[Profile] Importing OpenWhispr profile without ${skipped.length} locked file(s)`
        );
      }
      fs.writeFileSync(copied, "");
    }
    fs.mkdirSync(targetDir, { recursive: true });
    for (const name of fs.readdirSync(staging)) {
      if (name === COPIED_MARKER) continue;
      withRetries(() => fs.renameSync(path.join(staging, name), path.join(targetDir, name)));
    }
    fs.rmSync(staging, { recursive: true, force: true });
    log.info?.(`[Profile] Imported OpenWhispr profile from ${legacyDir}`);
    return settle(targetDir, "imported");
  } catch (error) {
    log.warn?.(`[Profile] Could not import the OpenWhispr profile: ${error?.message || error}`);
    // A finished copy stays: only its move is left, however often it takes.
    if (!fs.existsSync(copied)) {
      try {
        fs.rmSync(staging, { recursive: true, force: true });
      } catch {}
    }
    try {
      fs.writeFileSync(failuresPath(targetDir), String(readFailures(targetDir) + 1));
    } catch {}
    return "failed";
  }
}

module.exports = { importLegacyUserData, SKIPPED_NAMES };
