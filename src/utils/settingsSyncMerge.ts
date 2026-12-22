// The rules settings sync merges by, free of storage and network so they can be
// tested on their own. Values are localStorage's raw strings.
//
// Three-way: `base` is what this device and the account last agreed on, so a
// value that differs from it was changed since, here or on another device. No
// clocks are compared: computers disagree about the time.

export type SettingsRecord = Record<string, string>;

/**
 * A value this device won't keep (a hotkey another app owns, say): startup put
 * something else in its place. Neither side is touched until one of them
 * changes, or every sync would apply it and restart the app again.
 */
export type HeldSettings = Record<string, { local: string | null; remote: string }>;

/** Lists merged item by item, by what identifies an item. */
const LIST_IDENTITY: Record<string, (item: unknown) => string | null> = {
  customDictionary: (item) => (typeof item === "string" ? item.trim().toLowerCase() : null),
  snippets: (item) => {
    const trigger = (item as { trigger?: unknown } | null)?.trigger;
    return typeof trigger === "string" ? trigger.trim().toLowerCase() : null;
  },
};

export const isListSetting = (key: string): boolean => key in LIST_IDENTITY;

type ListItems = Map<string, unknown>;

function parseList(key: string, value: string | null | undefined): ListItems | null {
  if (value == null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    const items: ListItems = new Map();
    for (const item of parsed) {
      const id = LIST_IDENTITY[key](item);
      if (id && !items.has(id)) items.set(id, item);
    }
    return items;
  } catch {
    return null;
  }
}

export const isReadableList = (key: string, value: string): boolean =>
  isListSetting(key) && parseList(key, value) !== null;

// What an item says, without what the device adds to it (row ids, padding).
function itemText(item: unknown): string {
  if (typeof item === "string") return item.trim();
  const { trigger, replacement } = item as { trigger: string; replacement?: unknown };
  return JSON.stringify([trigger.trim(), String(replacement ?? "").trim()]);
}

/** Whether two stored values mean the same; a list's order doesn't count. */
export function sameSetting(
  key: string,
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  if ((a ?? null) === (b ?? null)) return true;
  if (a == null || b == null || !isListSetting(key)) return false;
  const left = parseList(key, a);
  const right = parseList(key, b);
  if (!left || !right || left.size !== right.size) return false;
  return [...left].every(
    ([id, item]) => right.has(id) && itemText(right.get(id)) === itemText(item)
  );
}

function mergeLists(local: ListItems, remote: ListItems, base: ListItems | null): unknown[] {
  const same = (a: unknown, b: unknown) =>
    a === undefined || b === undefined ? a === b : itemText(a) === itemText(b);
  const merged: unknown[] = [];
  for (const id of new Set([...local.keys(), ...remote.keys()])) {
    const mine = local.get(id);
    const theirs = remote.get(id);
    const before = base?.get(id);
    let item;
    if (!base) item = theirs ?? mine;
    else if (same(mine, before)) item = theirs;
    else if (same(theirs, before)) item = mine;
    // Changed on both sides: this device's edit, and an edit over a removal.
    else item = mine ?? theirs;
    if (item !== undefined) merged.push(item);
  }
  return merged;
}

export interface SettingsMerge {
  /** What the account should hold. */
  merged: SettingsRecord;
  /** What this device has to change to match it. */
  apply: SettingsRecord;
  /** The value each key was merged against, for keys that can't be applied yet. */
  bases: Record<string, string | undefined>;
  held: HeldSettings;
}

/**
 * Merges this device's settings with the account's. With no base for a key (a
 * first sync with this account), the account's value wins, and lists keep the
 * items of both. A key only one side has is kept: another version of the app
 * may not know it.
 */
export function mergeSettings({
  local,
  remote,
  base,
  held,
}: {
  local: SettingsRecord;
  remote: SettingsRecord;
  base: SettingsRecord;
  held: HeldSettings;
}): SettingsMerge {
  const result: SettingsMerge = { merged: {}, apply: {}, bases: {}, held: {} };
  for (const key of new Set([...Object.keys(remote), ...Object.keys(local)])) {
    const mine = local[key] as string | undefined;
    const theirs = remote[key] as string | undefined;
    if (theirs === undefined) {
      result.merged[key] = mine as string;
      continue;
    }
    result.merged[key] = theirs;
    if (sameSetting(key, mine, theirs)) continue;

    let before = base[key] as string | undefined;
    const hold = held[key];
    if (hold) {
      const untouched = sameSetting(key, hold.local, mine);
      if (untouched && sameSetting(key, hold.remote, theirs)) {
        result.held[key] = hold;
        continue;
      }
      // Whichever side moved is the change; with both, this device's wins.
      before = untouched ? (mine ?? undefined) : hold.remote;
    }
    result.bases[key] = before;

    let value = theirs;
    if (isListSetting(key)) {
      const items = parseList(key, theirs);
      if (items) {
        // With no list here, everything in the account's is new.
        const own = parseList(key, mine);
        value = JSON.stringify(mergeLists(own ?? new Map(), items, own && parseList(key, before)));
      } else {
        // Not a list: nothing to take from it.
        value = mine ?? theirs;
      }
    } else if (mine === undefined) {
      // Removed here since the last sync: not brought back, nor taken from others.
      if (before !== undefined && sameSetting(key, before, theirs)) continue;
    } else if (before !== undefined && !sameSetting(key, mine, before)) {
      value = mine;
    }
    result.merged[key] = value;
    if (!sameSetting(key, value, mine) && (!isListSetting(key) || isReadableList(key, value)))
      result.apply[key] = value;
  }
  return result;
}

/**
 * Merges API keys. `agreed` holds a digest of each key last agreed on, never
 * the key itself, and is compared with the digests of both sides' keys now. A
 * stored key is never replaced by an empty one, and a key
 * removed on this device stays removed here and in the account untouched.
 */
export function mergeApiKeys({
  local,
  remote,
  agreed,
  localDigests,
  remoteDigests,
}: {
  local: SettingsRecord;
  remote: SettingsRecord;
  agreed: SettingsRecord;
  localDigests: SettingsRecord;
  remoteDigests: SettingsRecord;
}): { merged: SettingsRecord; apply: SettingsRecord } {
  const merged: SettingsRecord = { ...remote };
  const apply: SettingsRecord = {};
  for (const name of new Set([...Object.keys(remote), ...Object.keys(local)])) {
    const mine = local[name];
    const theirs = remote[name];
    if (mine === theirs) continue;
    const before = agreed[name];
    if (!theirs) merged[name] = mine;
    else if (!mine) {
      if (before !== remoteDigests[name]) apply[name] = theirs;
    } else if (before && before !== localDigests[name]) merged[name] = mine;
    else apply[name] = theirs;
  }
  return { merged, apply };
}
