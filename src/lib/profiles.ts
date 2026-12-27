/**
 * Wallet profiles ("vaults").
 *
 * A profile is a completely independent wallet environment: its own encrypted
 * seed envelope plus its own side stores (WIF keys, watch-only entries, chain
 * prefs / labels, token prefs, address indices). Switching profiles swaps the
 * whole environment — it is NOT another card on the carousel.
 *
 * Isolation is done with a localStorage key prefix instead of rewriting every
 * store: the FIRST profile keeps the historical unprefixed keys, so existing
 * installs keep working byte-for-byte with zero migration. Additional profiles
 * live under `p:<id>:<key>`.
 *
 * This module is intentionally dependency-free (no imports) so any store can
 * use it without creating an import cycle.
 */

export const DEFAULT_PROFILE_ID = "default";

export const PROFILE_LIST_KEY = "hme.profiles.v1";
export const ACTIVE_PROFILE_KEY = "hme.profile.active.v1";
const LIST_KEY = PROFILE_LIST_KEY;
const ACTIVE_KEY = ACTIVE_PROFILE_KEY;
/** The encrypted wallet envelope's base key (see txc/storage.ts). */
export const WALLET_ENVELOPE_BASE = "txc.wallet.v1";

/**
 * Every side store a profile owns, by base key. The default profile's copies
 * are unprefixed, so deleting it has to remove exactly these; other profiles
 * are removed by prefix. `src/lib/profile-side-keys.test.ts` checks this list
 * against every `scopedKey(` call in the source, so a new store cannot be
 * forgotten.
 */
export const PROFILE_SIDE_KEYS: readonly string[] = [
  "hme.wif.v1",
  "hme.watch-only.v1",
  "hme.vault-link.v1",
  "hme.chain-labels.v1",
  "hme.rotation-policy",
  "hme:features",
  "hme:desktop:features:v1",
  "hme:tsd-cashout-key",
  "hme:tsd-cashout-orders",
  "hme:tsd-mint-orders",
  "hme:tsd-account-link",
  "hme:nectar-links",
  "hme:delegate-links",
  "hme:trading-branches",
  "hme:trading-pocket-account",
  "hme:seeds-pocket-found",
  "hme:card-pocket-next",
  "hme.staged-writes.v1",
];
/** Side stores keyed with a suffix (one record per fingerprint, etc.). */
export const PROFILE_SIDE_PREFIXES: readonly string[] = ["hme.desktop.balance-history.v1"];
/**
 * Bases that pass through `scopedKey` only to adopt an old per-profile copy
 * into a device-wide setting. They are display choices, not wallet data, and
 * stay when a wallet is deleted.
 */
export const DEVICE_WIDE_ADOPTED_KEYS: readonly string[] = [
  "hme.chains.order.v1",
  "hme.chains.enabled.v1",
  "hme:tokens:custom:v1",
  "hme:tokens:hidden:v1",
];
/** Fired whenever the profile list or the active profile changes. */
export const PROFILES_CHANGED_EVENT = "hme:profiles-changed";

export interface ProfileRecord {
  id: string;
  createdAt: number;
}

function ls(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function readList(): ProfileRecord[] {
  const s = ls();
  if (!s) return [];
  try {
    const parsed = JSON.parse(s.getItem(LIST_KEY) ?? "null");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is ProfileRecord => !!p && typeof p.id === "string" && typeof p.createdAt === "number",
    );
  } catch {
    return [];
  }
}

/** Throws when the registry cannot be written: a wallet must never be saved where the list cannot find it. */
function writeList(list: ProfileRecord[]): void {
  const s = ls();
  if (!s) throw new Error("This browser's storage is not available, so the wallet list couldn't be saved.");
  try {
    s.setItem(LIST_KEY, JSON.stringify(list));
  } catch {
    throw new Error("This browser's storage for Honest Money is full, so the wallet list couldn't be saved.");
  }
  if (s.getItem(LIST_KEY) !== JSON.stringify(list)) throw new Error("The wallet list did not save.");
}

function emit(): void {
  try {
    window.dispatchEvent(new CustomEvent(PROFILES_CHANGED_EVENT));
  } catch {
    /* SSR */
  }
}

/**
 * All known profile ids, oldest first. Installs that predate profiles report
 * the single implicit "default" profile when a legacy envelope exists.
 */
export function listProfileIds(): string[] {
  const s = ls();
  if (!s) return [DEFAULT_PROFILE_ID];
  const list = readList();
  if (list.length) {
    return list.map((p) => p.id);
  }
  return [DEFAULT_PROFILE_ID];
}

export function profileCreatedAt(id: string): number {
  return readList().find((p) => p.id === id)?.createdAt ?? 0;
}

/** Adds the profile to the registry if it isn't there yet. */
export function registerProfile(id: string): void {
  const list = readList();
  if (list.some((p) => p.id === id)) return;
  // First registration on a legacy install must keep "default" at the front.
  const next =
    list.length === 0 && id !== DEFAULT_PROFILE_ID
      ? [{ id: DEFAULT_PROFILE_ID, createdAt: 0 }, { id, createdAt: Date.now() }]
      : [...list, { id, createdAt: Date.now() }];
  writeList(next);
  emit();
}

export function unregisterProfile(id: string): void {
  if (id === DEFAULT_PROFILE_ID) return;
  writeList(readList().filter((p) => p.id !== id));
  emit();
}

export function activeProfileId(): string {
  const s = ls();
  if (!s) return DEFAULT_PROFILE_ID;
  const id = s.getItem(ACTIVE_KEY);
  if (!id) return DEFAULT_PROFILE_ID;
  if (listProfileIds().includes(id)) return id;
  // The registry lost this profile but its wallet is still there: stay on it
  // rather than silently pointing every read and write at the default wallet.
  if (s.getItem(scopedKey(WALLET_ENVELOPE_BASE, id))) return id;
  return DEFAULT_PROFILE_ID;
}

/** Throws when the pointer cannot be written, so a caller never believes a switch happened. */
export function setActiveProfileId(id: string): void {
  const s = ls();
  if (!s) throw new Error("This browser's storage is not available.");
  try {
    if (id === DEFAULT_PROFILE_ID) s.removeItem(ACTIVE_KEY);
    else s.setItem(ACTIVE_KEY, id);
  } catch {
    throw new Error("This browser's storage for Honest Money is full, so the wallet couldn't be made active.");
  }
  const now = s.getItem(ACTIVE_KEY);
  if ((id === DEFAULT_PROFILE_ID && now !== null) || (id !== DEFAULT_PROFILE_ID && now !== id))
    throw new Error("The active wallet did not change.");
  emit();
}

export function newProfileId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `pr_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `pr_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Namespace a localStorage key to a profile. The default profile keeps the
 * original key so pre-profile installs are untouched.
 */
export function scopedKey(base: string, id: string = activeProfileId()): string {
  return id === DEFAULT_PROFILE_ID ? base : `p:${id}:${base}`;
}

/** Every localStorage key that belongs to `id`, the envelope included. */
export function profileStorageKeys(id: string, s: Storage | null = ls()): string[] {
  if (!s) return [];
  const out: string[] = [];
  if (id === DEFAULT_PROFILE_ID) {
    const exact = new Set<string>([WALLET_ENVELOPE_BASE, ...PROFILE_SIDE_KEYS]);
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i);
      if (!k || k.startsWith("p:")) continue;
      if (exact.has(k) || PROFILE_SIDE_PREFIXES.some((p) => k.startsWith(p))) out.push(k);
    }
    return out;
  }
  const prefix = `p:${id}:`;
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (k && k.startsWith(prefix)) out.push(k);
  }
  return out;
}

/**
 * Remove every localStorage entry belonging to a profile: by prefix for added
 * profiles, by the side-store inventory for the default one, whose keys are
 * unprefixed. Other profiles and device-wide settings are untouched.
 */
export function purgeProfileStorage(id: string): void {
  const s = ls();
  if (!s) return;
  for (const k of profileStorageKeys(id, s)) s.removeItem(k);
}
