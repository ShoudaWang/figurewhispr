// Settings sync through the user's Google account (replaces OpenWhispr cloud
// sync). The document lives in the app's hidden Google Drive appDataFolder;
// main (src/helpers/googleAccount.js) owns the OAuth tokens and Drive calls,
// this module decides what goes into the document and how it is applied.
//
// Settings persist in localStorage as raw strings, so the document carries
// those raw strings. Each pass merges this device's values with the account's
// against what both last agreed on (settingsSyncMerge.ts), so edits made on two
// computers both survive. Applying a setting restarts the app, so every window
// rehydrates from the same values; the dictionary, snippets and API keys take
// effect without a restart.

import { PROMPT_KIND_LIST } from "../config/prompts/registry";
import { useSettingsStore } from "../stores/settingsStore";
import type { GoogleAccountStatus } from "../types/electron";
import logger from "../utils/logger";
import {
  isListSetting,
  isReadableList,
  mergeApiKeys,
  mergeSettings,
  sameSetting,
  type HeldSettings,
  type SettingsRecord,
} from "../utils/settingsSyncMerge";

const DOCUMENT_VERSION = 1;
const UPLOAD_DEBOUNCE_MS = 5_000;
const POLL_INTERVAL_MS = 15 * 60_000;
/** How soon a restart held back by a recording, or by the user, is tried again. */
const RESTART_RETRY_MS = 60_000;
/** Right after launch a restart interrupts nothing, even with a window in front. */
const LAUNCH_GRACE_MS = 30_000;
const WRITE_ATTEMPTS = 3;
const LOADED_AT = Date.now();

// Local bookkeeping, never synced.
const BOOKKEEPING_PREFIX = "googleSync";
const AUTO_SYNC_KEY = "googleSyncEnabled";
const INCLUDE_KEYS_KEY = "googleSyncIncludeApiKeys";
const LAST_SYNCED_AT_KEY = "googleSyncLastSyncedAt";
const STATE_KEY = "googleSyncState";
// Holds the account whose stored API keys the user asked to remove.
const PURGE_KEYS_KEY = "googleSyncPurgeApiKeys";
// Written by versions that replaced the whole document instead of merging.
const LEGACY_REMOTE_AT_KEY = "googleSyncLastRemoteAt";
const LEGACY_HASH_KEY = "googleSyncLastHash";

// Settings stored outside the zustand store but still worth carrying over.
const EXTRA_KEYS = [
  "agentName",
  "uiLanguage",
  ...PROMPT_KIND_LIST.map((kind) => `customPrompt.${kind}`),
];

// What belongs to one computer (its microphones, its connected calendars, its
// paths) or to the running app, and must not travel.
const EXCLUDED_KEYS = new Set([
  "isSignedIn",
  "noteFilesPath",
  "noteFilesEnabled",
  "onboardingCompleted",
  "selectedMicDeviceId",
  "selectedMicDeviceLabel",
  "microphoneSelectionMode",
  "preferBuiltInMic",
  "gcalAccounts",
  "gcalConnected",
  "gcalEmail",
  "mcalAccounts",
  "mcalConnected",
  "appleCalendarConnected",
  "activeDictationKey",
  "sharedDictionaryHints",
  // The store's object; each prompt is stored under customPrompt.<kind>.
  "customPrompts",
]);
const SECRET_PATTERN = /(api.?key|secret|token|password|credential)/i;

// BYOK keys, synced only when the user opts in. Each pair is an electronAPI getter/saver.
const API_KEY_BRIDGES = [
  ["getOpenAIKey", "saveOpenAIKey"],
  ["getAnthropicKey", "saveAnthropicKey"],
  ["getGeminiKey", "saveGeminiKey"],
  ["getGroqKey", "saveGroqKey"],
  ["getXaiKey", "saveXaiKey"],
  ["getMistralKey", "saveMistralKey"],
  ["getOpenrouterKey", "saveOpenrouterKey"],
  ["getDeepgramKey", "saveDeepgramKey"],
  ["getAssemblyAIKey", "saveAssemblyAIKey"],
] as const;

export interface SettingsSyncDocument {
  version: number;
  updatedAt: number;
  deviceId: string;
  settings: SettingsRecord;
  apiKeys?: SettingsRecord;
}

/**
 * What a pass did. "deferred": the account's settings are waiting for a restart
 * the user is too busy for. "empty": nothing is stored to restore.
 */
export type SyncOutcome = "applied" | "uploaded" | "unchanged" | "deferred" | "empty";

type SyncMode = "merge" | "upload" | "restore";

/** What this device and one Google account last agreed on. */
interface SyncState {
  account: string;
  settings: SettingsRecord;
  /** Digests only: the keys themselves stay in the OS keychain. */
  apiKeys: SettingsRecord;
  held: HeldSettings;
  /** Local values an account value is still waiting to replace. */
  waiting: SettingsRecord;
  /** Written for a restart, and checked after it for values startup changed. */
  applied?: { at: number; settings: SettingsRecord };
}

type Bridge = NonNullable<NonNullable<Window["electronAPI"]>["googleAccount"]>;

function bridge(): Bridge | null {
  return window.electronAPI?.googleAccount ?? null;
}

function readLocal(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage unavailable; the next pass recomputes.
  }
}

function removeLocal(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // As above.
  }
}

function readFlag(key: string, fallback: boolean): boolean {
  const value = readLocal(key);
  return value === null ? fallback : value === "true";
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const stringsOf = (value: unknown): SettingsRecord =>
  Object.fromEntries(
    Object.entries(isRecord(value) ? value : {}).filter(([, entry]) => typeof entry === "string")
  ) as SettingsRecord;

function readState(): SyncState | null {
  try {
    const parsed: unknown = JSON.parse(readLocal(STATE_KEY) ?? "null");
    if (!isRecord(parsed) || typeof parsed.account !== "string") return null;
    const { applied } = parsed;
    return {
      account: parsed.account,
      settings: stringsOf(parsed.settings),
      apiKeys: stringsOf(parsed.apiKeys),
      held: isRecord(parsed.held) ? (parsed.held as HeldSettings) : {},
      waiting: stringsOf(parsed.waiting),
      ...(isRecord(applied) && typeof applied.at === "number"
        ? { applied: { at: applied.at, settings: stringsOf(applied.settings) } }
        : {}),
    };
  } catch {
    return null;
  }
}

export const isAutoSyncEnabled = () => readFlag(AUTO_SYNC_KEY, true);
export const setAutoSyncEnabled = (value: boolean) => writeLocal(AUTO_SYNC_KEY, String(value));
export const isApiKeySyncEnabled = () => readFlag(INCLUDE_KEYS_KEY, false);

/** Turning it off also removes the keys from the account, on the next sync. */
export function setApiKeySyncEnabled(value: boolean): void {
  const account = readState()?.account;
  if (value) removeLocal(PURGE_KEYS_KEY);
  else if (account !== undefined) writeLocal(PURGE_KEYS_KEY, account);
  writeLocal(INCLUDE_KEYS_KEY, String(value));
}

export function getLastSyncedAt(): number | null {
  const raw = Number(readLocal(LAST_SYNCED_AT_KEY));
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

function syncableKeys(): string[] {
  const state = useSettingsStore.getState() as unknown as Record<string, unknown>;
  const keys = Object.keys(state).filter((key) => typeof state[key] !== "function");
  return [...new Set([...keys, ...EXTRA_KEYS])].filter(
    (key) => !EXCLUDED_KEYS.has(key) && !SECRET_PATTERN.test(key)
  );
}

function snapshotSettings(): SettingsRecord {
  const settings: SettingsRecord = {};
  for (const key of syncableKeys()) {
    const value = readLocal(key);
    if (value !== null) settings[key] = value;
  }
  return settings;
}

async function snapshotApiKeys(): Promise<SettingsRecord> {
  const api = window.electronAPI as unknown as Record<string, () => Promise<string | null>>;
  const keys: SettingsRecord = {};
  for (const [getter] of API_KEY_BRIDGES) {
    try {
      const value = await api?.[getter]?.();
      if (typeof value === "string" && value.trim()) keys[getter] = value;
    } catch {
      // A key that cannot be read is simply left out.
    }
  }
  return keys;
}

async function digest(value: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function digestAll(keys: SettingsRecord): Promise<SettingsRecord> {
  const entries = Object.entries(keys).map(async ([name, value]) => [name, await digest(value)]);
  return Object.fromEntries(await Promise.all(entries)) as SettingsRecord;
}

function isDocument(value: unknown): value is SettingsSyncDocument {
  return (
    isRecord(value) &&
    typeof value.version === "number" &&
    typeof value.updatedAt === "number" &&
    isRecord(value.settings)
  );
}

export async function getStatus(): Promise<GoogleAccountStatus | null> {
  const result = await bridge()?.getStatus();
  return result?.success ? (result.data ?? null) : null;
}

function resultError(result: { error?: string; code?: string | null }): Error {
  return Object.assign(new Error(result.error ?? "Google settings sync failed"), {
    code: result.code ?? null,
  });
}

/**
 * This device's agreed values for `account`, or null when it has none: a first
 * sync, or a different Google account than last time.
 */
async function stateFor(
  account: string,
  remote: SettingsSyncDocument | null
): Promise<SyncState | null> {
  const state = readState();
  if (state) return state.account === account ? state : null;
  // The version before merging kept only the time of the copy it last synced.
  // If that copy is still the stored one, both sides agreed on it.
  if (remote && Number(readLocal(LEGACY_REMOTE_AT_KEY)) === remote.updatedAt) {
    return {
      account,
      settings: stringsOf(remote.settings),
      apiKeys: await digestAll(stringsOf(remote.apiKeys)),
      held: {},
      waiting: {},
    };
  }
  return null;
}

/** After the restart: values startup didn't keep are held (HeldSettings). */
function checkApplied(state: SyncState, local: SettingsRecord): SyncState {
  const { applied, ...rest } = state;
  if (!applied) return state;
  const held = { ...rest.held };
  for (const [key, value] of Object.entries(applied.settings)) {
    if (!sameSetting(key, local[key], value))
      held[key] = { local: local[key] ?? null, remote: value };
  }
  return { ...rest, held };
}

// A time still to come was written before the clock went back, by an earlier run.
const isRestartPending = (state: SyncState | null) =>
  state?.applied !== undefined && state.applied.at >= LOADED_AT && state.applied.at <= Date.now();

/** Takes effect at once: other windows follow the storage event. */
async function applyList(key: string, value: string): Promise<void> {
  const items = JSON.parse(value);
  const store = useSettingsStore.getState();
  // SQLite is the source of truth for both lists, so it is written first.
  if (key === "snippets") {
    await window.electronAPI?.setSnippets?.(items);
    store.applySnippetsFromExternal(items);
  } else {
    await window.electronAPI?.setDictionary?.(items);
    store.applyCustomDictionaryFromExternal(items);
  }
}

async function applyApiKeys(keys: SettingsRecord): Promise<void> {
  const api = window.electronAPI as unknown as Record<string, (v: string) => Promise<unknown>>;
  for (const [getter, saver] of API_KEY_BRIDGES) {
    if (keys[getter]?.trim()) await api?.[saver]?.(keys[getter]);
  }
}

/** Whether the app may restart now. Only a sync the user started ignores focus. */
async function mayRestart(automatic: boolean): Promise<boolean> {
  const activity = await bridge()?.getActivity?.();
  if (activity?.busy) return false;
  return !automatic || !activity?.focused || Date.now() - LOADED_AT < LAUNCH_GRACE_MS;
}

async function reconcile(mode: SyncMode, automatic: boolean): Promise<SyncOutcome> {
  const api = bridge();
  if (!api) throw new Error("Google account bridge unavailable");
  const status = await getStatus();
  if (!status?.signedIn) return "unchanged";
  const account = (status.email ?? "").toLowerCase();
  // Values just written are for the restarted app; nothing may touch them before.
  if (isRestartPending(readState())) return "unchanged";

  for (let attempt = 1; ; attempt++) {
    const read = await api.readSettings();
    if (!read.success) throw resultError(read);
    const { document, revision } = read.data ?? { document: null, revision: null };
    const remote = isDocument(document) ? document : null;
    if (mode === "restore" && !remote) return "empty";

    const syncable = new Set(syncableKeys());
    const local = snapshotSettings();
    const found = await stateFor(account, remote);
    const state = found && checkApplied(found, local);

    // Keys this version doesn't know stay in the document; ones it knows not
    // to sync (an older version wrote them) are dropped with the next write.
    const remoteSettings = stringsOf(remote?.settings);
    const known: SettingsRecord = {};
    const unknown: SettingsRecord = {};
    for (const [key, value] of Object.entries(remoteSettings)) {
      if (syncable.has(key)) known[key] = value;
      else if (!EXCLUDED_KEYS.has(key) && !SECRET_PATTERN.test(key)) unknown[key] = value;
    }
    // Restoring forgets what was agreed, so the account wins; uploading treats
    // the account's copy as agreed, so this device does.
    const base = { merge: state?.settings ?? {}, upload: known, restore: {} }[mode];
    const plan = mergeSettings({
      local,
      remote: known,
      base,
      held: mode === "merge" ? (state?.held ?? {}) : {},
    });
    if (mode === "restore") {
      // Lists too: "restore" replaces them rather than adding to them.
      for (const key of Object.keys(known).filter((name) => isReadableList(name, known[name]))) {
        plan.merged[key] = known[key];
        if (sameSetting(key, local[key], known[key])) delete plan.apply[key];
        else plan.apply[key] = known[key];
      }
    }

    const remoteKeys = stringsOf(remote?.apiKeys);
    const includeKeys = isApiKeySyncEnabled();
    const purgeKeys = !includeKeys && readLocal(PURGE_KEYS_KEY) === account;
    let keyPlan = { merged: purgeKeys ? {} : remoteKeys, apply: {} as SettingsRecord };
    if (includeKeys) {
      const localKeys = await snapshotApiKeys();
      const localDigests = await digestAll(localKeys);
      const remoteDigests = await digestAll(remoteKeys);
      keyPlan = mergeApiKeys({
        local: localKeys,
        remote: remoteKeys,
        agreed: { merge: state?.apiKeys ?? {}, upload: remoteDigests, restore: {} }[mode],
        localDigests,
        remoteDigests,
      });
    }

    const differs =
      !remote ||
      Object.keys(plan.merged).some((key) => !sameSetting(key, plan.merged[key], known[key])) ||
      JSON.stringify(Object.entries(keyPlan.merged).sort()) !==
        JSON.stringify(Object.entries(remoteKeys).sort());
    const uploads = mode === "upload" || (mode === "merge" && differs);
    if (uploads) {
      const deviceResult = await api.getDeviceId();
      const next: SettingsSyncDocument = {
        version: Math.max(DOCUMENT_VERSION, remote?.version ?? 0),
        updatedAt: Date.now(),
        deviceId: deviceResult.data ?? "unknown",
        settings: { ...unknown, ...plan.merged },
        ...(Object.keys(keyPlan.merged).length > 0 ? { apiKeys: keyPlan.merged } : {}),
      };
      const written = await api.writeSettings({ document: next, revision });
      if (!written.success) {
        // Another device saved in between: merge with what it wrote.
        if (written.code === "CONFLICT" && attempt < WRITE_ATTEMPTS) continue;
        throw resultError(written);
      }
      logger.info("Settings uploaded to Google", { keys: Object.keys(plan.merged).length }, "sync");
    }

    if (purgeKeys && mode !== "restore") removeLocal(PURGE_KEYS_KEY);
    return finish({ mode, automatic, account, state, local, plan, keyPlan, uploads, includeKeys });
  }
}

/** Applies what the merge brought in and records what both sides now agree on. */
async function finish({
  mode,
  automatic,
  account,
  state,
  local,
  plan,
  keyPlan,
  uploads,
  includeKeys,
}: {
  mode: SyncMode;
  automatic: boolean;
  account: string;
  state: SyncState | null;
  local: SettingsRecord;
  plan: ReturnType<typeof mergeSettings>;
  keyPlan: ReturnType<typeof mergeApiKeys>;
  uploads: boolean;
  includeKeys: boolean;
}): Promise<SyncOutcome> {
  // A setting the user changed while Google answered is merged by the next pass.
  const wanted = Object.keys(plan.apply).filter((key) => readLocal(key) === (local[key] ?? null));
  const lists = wanted.filter(isListSetting);
  let restarting = wanted.filter((key) => !isListSetting(key));
  const deferred = restarting.length > 0 && !(await mayRestart(automatic));
  // Restoring is all or nothing: half a restore would sync back as an edit.
  if (deferred && mode === "restore") return "deferred";
  if (deferred) restarting = [];

  for (const key of lists) await applyList(key, plan.apply[key]);
  if (Object.keys(keyPlan.apply).length > 0) await applyApiKeys(keyPlan.apply);

  const done = new Set([...lists, ...restarting]);
  const settings = { ...plan.merged };
  const waiting: SettingsRecord = {};
  for (const key of Object.keys(plan.apply)) {
    if (done.has(key)) continue;
    // Not agreed on yet: the next pass merges it against the same base.
    const before = plan.bases[key];
    if (before === undefined) delete settings[key];
    else settings[key] = before;
    if (local[key] !== undefined) waiting[key] = local[key];
  }
  const startup = Object.fromEntries(restarting.map((key) => [key, plan.apply[key]]));
  const next: SyncState = {
    account,
    settings,
    apiKeys: includeKeys ? await digestAll(keyPlan.merged) : (state?.apiKeys ?? {}),
    held: plan.held,
    waiting,
    ...(restarting.length > 0 ? { applied: { at: Date.now(), settings: startup } } : {}),
  };
  // Startup reads some of these from main's own file and would put the old
  // value back into localStorage.
  if (restarting.length > 0) await bridge()?.saveStartupSettings?.(startup);
  for (const key of restarting) writeLocal(key, plan.apply[key]);
  writeLocal(STATE_KEY, JSON.stringify(next));
  removeLocal(LEGACY_HASH_KEY);
  removeLocal(LEGACY_REMOTE_AT_KEY);
  writeLocal(LAST_SYNCED_AT_KEY, String(Date.now()));

  if (restarting.length > 0) {
    logger.info("Applied settings from Google; restarting", { changed: done.size }, "sync");
    await window.electronAPI?.relaunchApp?.();
    return "applied";
  }
  if (deferred) return "deferred";
  if (lists.length > 0 || Object.keys(keyPlan.apply).length > 0) return "applied";
  return uploads ? "uploaded" : "unchanged";
}

/** One pass at a time across windows: the control panel and auto sync both run them. */
async function exclusively<T>(run: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  return locks ? await locks.request("google-settings-sync", run) : run();
}

/** Uploads this device's settings, over whatever the Google account holds for them. */
export const uploadSettings = (): Promise<SyncOutcome> =>
  exclusively(() => reconcile("upload", false));

/** Replaces local settings with the account's copy, restarting when one needs it. */
export const restoreSettings = (): Promise<SyncOutcome> =>
  exclusively(() => reconcile("restore", false));

/** Merges this device's settings with the account's, both ways. */
export const syncNow = ({ automatic = false } = {}): Promise<SyncOutcome> =>
  exclusively(() => reconcile("merge", automatic));

/** Whether this device holds something the account hasn't seen, without asking Google. */
async function hasLocalChanges(): Promise<boolean> {
  const state = readState();
  if (!state) return true;
  if (state.applied) return !isRestartPending(state);
  if (readLocal(PURGE_KEYS_KEY) === state.account) return true;
  const changed = Object.entries(snapshotSettings()).some(([key, value]) => {
    if (sameSetting(key, value, state.settings[key])) return false;
    if (state.held[key] && sameSetting(key, value, state.held[key].local)) return false;
    return !sameSetting(key, value, state.waiting[key]);
  });
  if (changed || !isApiKeySyncEnabled()) return changed;
  const digests = await digestAll(await snapshotApiKeys());
  return Object.keys(digests).some((name) => digests[name] !== state.apiKeys[name]);
}

/** Starts background sync; returns a stop function. Runs in one window only. */
export function startGoogleSettingsAutoSync(): () => void {
  const api = bridge();
  if (!api) return () => {};

  let disposed = false;
  let uploadTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let again = false;
  let askGoogle = false;

  const run = async (onlyIfChanged = false) => {
    if (disposed || !isAutoSyncEnabled()) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      if (onlyIfChanged && !askGoogle && !(await hasLocalChanges())) return;
      askGoogle = false;
      const outcome = await syncNow({ automatic: true });
      if (outcome === "deferred" && !retryTimer) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          void run();
        }, RESTART_RETRY_MS);
      }
    } catch (error) {
      logger.warn("Google settings sync failed", { error: (error as Error).message }, "sync");
    } finally {
      running = false;
      // Something changed during the pass: look again rather than lose it.
      if (again) {
        again = false;
        scheduleUpload();
      }
    }
  };

  const scheduleUpload = () => {
    if (disposed) return;
    if (uploadTimer) clearTimeout(uploadTimer);
    uploadTimer = setTimeout(() => {
      uploadTimer = null;
      void run(true);
    }, UPLOAD_DEBOUNCE_MS);
  };

  // Settings written in this window update the store; writes from the control
  // panel arrive as storage events.
  const unsubscribeStore = useSettingsStore.subscribe(scheduleUpload);
  const onStorage = (event: StorageEvent) => {
    if (!event.key || EXCLUDED_KEYS.has(event.key)) return;
    // Of the sync's own keys, only its switches ask for a pass, and turning one
    // on may bring in what the account already has.
    if (event.key.startsWith(BOOKKEEPING_PREFIX)) {
      if (event.key !== INCLUDE_KEYS_KEY && event.key !== AUTO_SYNC_KEY) return;
      askGoogle = true;
    }
    scheduleUpload();
  };
  window.addEventListener("storage", onStorage);
  const unsubscribeStatus = api.onStatusChanged((status) => {
    if (status.signedIn) void run();
  });
  const poll = setInterval(() => void run(), POLL_INTERVAL_MS);
  const initial = setTimeout(() => void run(), 3_000);

  return () => {
    disposed = true;
    if (uploadTimer) clearTimeout(uploadTimer);
    if (retryTimer) clearTimeout(retryTimer);
    clearTimeout(initial);
    clearInterval(poll);
    unsubscribeStore();
    window.removeEventListener("storage", onStorage);
    unsubscribeStatus();
  };
}
