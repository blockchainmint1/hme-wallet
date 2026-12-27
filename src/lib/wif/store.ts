import { safeSetItem } from "@/lib/storage/safe-set";
import { activeProfileId, scopedKey } from "@/lib/profiles";
import { completeStagedWrites } from "@/lib/txc/upgrade-journal";
/**
 * Persistence for imported single-key (WIF) wallets.
 *
 * Each entry stores the address it presents on the carousel plus the WIF
 * encrypted with a key derived from the currently-unlocked seed's BIP32 root.
 * If the app is locked or the seed changes, the WIF ciphertext is opaque.
 * The address itself is not sensitive — kept plaintext for tile display.
 */
import type { BIP32Interface } from "bip32";
import type { WifAddressKind, WifChain } from "./decode";

export interface WifWalletEntry {
  id: string;
  label: string;
  chain: WifChain;
  kind: WifAddressKind;
  address: string;
  compressed: boolean;
  createdAt: number;
  /** base64 AES-GCM ciphertext of the WIF string */
  ct: string;
  /** base64 IV */
  iv: string;
  /** last 4 hex chars of the wrapping key fingerprint, for sanity check on unwrap */
  fp: string;
}

const STORAGE_KEY_BASE = "hme.wif.v1";
/** Namespaced per wallet profile (default profile keeps the original key). */
export function wifStorageKey(profileId: string = activeProfileId()): string {
  return scopedKey(STORAGE_KEY_BASE, profileId);
}
export const WIF_CHANGED_EVENT = "hme:wif-changed";
const CHAINS: ReadonlySet<string> = new Set<WifChain>(["txc", "isk", "ltc", "doge"]);

export class WifStoreDamagedError extends Error {
  constructor() {
    super("The imported-key records on this device can't be read, so nothing was changed. Restore from your own key backups or contact support before importing again.");
    this.name = "WifStoreDamagedError";
  }
}

function b64enc(u: Uint8Array): string {
  let s = "";
  for (const b of u) s += String.fromCharCode(b);
  return btoa(s);
}
function b64dec(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function toAB(u: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(u.byteLength);
  new Uint8Array(out).set(u);
  return out;
}

async function wrapKeyFromRoot(root: BIP32Interface): Promise<{ key: CryptoKey; fp: string }> {
  if (!root.privateKey) throw new Error("Wallet must be unlocked to store WIF wallets.");
  const material = await crypto.subtle.digest("SHA-256", toAB(root.privateKey));
  const key = await crypto.subtle.importKey(
    "raw",
    material,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  const fpBuf = new Uint8Array(await crypto.subtle.digest("SHA-256", material));
  const fp = Array.from(fpBuf.slice(0, 2), (b) => b.toString(16).padStart(2, "0")).join("");
  return { key, fp };
}

function isEntry(w: unknown): w is WifWalletEntry {
  const e = w as Partial<WifWalletEntry> | null;
  return (
    !!e &&
    typeof e === "object" &&
    typeof e.id === "string" &&
    typeof e.address === "string" &&
    typeof e.chain === "string" &&
    CHAINS.has(e.chain) &&
    typeof e.ct === "string" &&
    typeof e.iv === "string"
  );
}

/**
 * What the store holds: the entries this build understands, and every other
 * record exactly as found. A record this build cannot read is still someone's
 * encrypted key, so it is carried through every write rather than dropped.
 */
export function readWifStore(raw: string | null): { entries: WifWalletEntry[]; foreign: unknown[] } {
  if (raw === null || raw === "") return { entries: [], foreign: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WifStoreDamagedError();
  }
  if (!Array.isArray(parsed)) throw new WifStoreDamagedError();
  const entries: WifWalletEntry[] = [];
  const foreign: unknown[] = [];
  for (const w of parsed) (isEntry(w) ? entries : foreign).push(w);
  return { entries, foreign };
}

function readKey(key: string): { entries: WifWalletEntry[]; foreign: unknown[] } {
  return readWifStore(localStorage.getItem(key));
}

/** The readable imported keys. A damaged store lists as empty; every write refuses to touch it. */
export function listWifWallets(): WifWalletEntry[] {
  if (typeof localStorage === "undefined") return [];
  const key = wifStorageKey();
  try {
    completeStagedWrites(activeProfileId());
  } catch {
    /* journal kept */
  }
  try {
    return readKey(key).entries;
  } catch {
    return [];
  }
}

/** True when the store exists but cannot be read. */
export function wifStoreDamaged(): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    readKey(wifStorageKey());
    return false;
  } catch {
    return true;
  }
}

/**
 * Write the list to `key`, keeping every record this build could not read.
 * Throws StorageFullError when the list can't be saved: an imported key must
 * never appear saved when it isn't; throws WifStoreDamagedError rather than
 * overwrite a store it could not parse.
 */
function persist(key: string, list: WifWalletEntry[], foreign: unknown[]) {
  const text = JSON.stringify([...list, ...foreign]);
  safeSetItem(key, text, localStorage);
  if (localStorage.getItem(key) !== text) throw new Error("The imported-key record did not save.");
  try { window.dispatchEvent(new CustomEvent(WIF_CHANGED_EVENT)); } catch { /* no window */ }
}

function newId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `wif_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export async function addWifWallet(
  input: {
    label: string;
    chain: WifChain;
    kind: WifAddressKind;
    address: string;
    compressed: boolean;
    wif: string;
  },
  root: BIP32Interface,
): Promise<WifWalletEntry> {
  // The store this import belongs to is fixed now, before any await.
  const storeKey = wifStorageKey();
  const { entries: list, foreign } = readKey(storeKey);
  const { key, fp } = await wrapKeyFromRoot(root);
  const dupe = list.find((w) => w.address === input.address && w.chain === input.chain);
  // Already here under this wallet's key: nothing to do. Under another key
  // (a leftover from a deleted wallet) it is unusable, so the fresh import
  // replaces it.
  if (dupe && dupe.fp === fp) return dupe;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const pt = new TextEncoder().encode(input.wif);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: toAB(iv) }, key, toAB(pt)),
  );
  const entry: WifWalletEntry = {
    id: dupe?.id ?? newId(),
    label: input.label.trim() || dupe?.label || defaultLabel(input.chain, input.address),
    chain: input.chain,
    kind: input.kind,
    address: input.address,
    compressed: input.compressed,
    createdAt: Date.now(),
    ct: b64enc(ct),
    iv: b64enc(iv),
    fp,
  };
  const { entries: now, foreign: foreignNow } = readKey(storeKey);
  if (JSON.stringify(now) !== JSON.stringify(list) || JSON.stringify(foreignNow) !== JSON.stringify(foreign))
    throw new Error("The imported keys changed while this one was being saved. Try again.");
  persist(storeKey, dupe ? list.map((w) => (w.id === dupe.id ? entry : w)) : [...list, entry], foreign);
  return entry;
}

export async function revealWif(entry: WifWalletEntry, root: BIP32Interface): Promise<string> {
  const { key, fp } = await wrapKeyFromRoot(root);
  if (entry.fp && entry.fp !== fp) {
    throw new Error("This imported key was saved with a different seed. Unlock that seed to use it.");
  }
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: toAB(b64dec(entry.iv)) },
    key,
    toAB(b64dec(entry.ct)),
  );
  return new TextDecoder().decode(pt);
}

/**
 * Re-encrypt every stored WIF under a new wrapping key and return the text
 * the store should hold, or null when there is nothing to rewrap. Writes
 * nothing: the caller commits it together with the new wallet envelope
 * (see upgradeKeyOnlyToSeed). Every readable record must decrypt under the
 * old root; records this build cannot read are carried through unchanged.
 */
export async function rewrapAllWifs(
  oldRoot: BIP32Interface,
  newRoot: BIP32Interface,
  profileId: string = activeProfileId(),
): Promise<string | null> {
  const { entries: list, foreign } = readKey(wifStorageKey(profileId));
  if (list.length === 0 && foreign.length === 0) return null;

  const plaintexts: { entry: WifWalletEntry; wif: string }[] = [];
  for (const entry of list) {
    const wif = await revealWif(entry, oldRoot);
    plaintexts.push({ entry, wif });
  }

  const { key, fp } = await wrapKeyFromRoot(newRoot);
  const next: WifWalletEntry[] = [];
  for (const { entry, wif } of plaintexts) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const pt = new TextEncoder().encode(wif);
    const ct = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv: toAB(iv) }, key, toAB(pt)),
    );
    next.push({ ...entry, ct: b64enc(ct), iv: b64enc(iv), fp });
  }
  return JSON.stringify([...next, ...foreign]);
}

export function renameWifWallet(id: string, label: string) {
  const key = wifStorageKey();
  const { entries, foreign } = readKey(key);
  persist(key, entries.map((w) => (w.id === id ? { ...w, label: label.trim() || w.label } : w)), foreign);
}

export function removeWifWallet(id: string) {
  const key = wifStorageKey();
  const { entries, foreign } = readKey(key);
  persist(key, entries.filter((w) => w.id !== id), foreign);
}

export function getWifWallet(id: string): WifWalletEntry | null {
  return listWifWallets().find((w) => w.id === id) ?? null;
}

function defaultLabel(chain: WifChain, address: string): string {
  const short = `${address.slice(0, 4)}…${address.slice(-4)}`;
  return `${chain.toUpperCase()} · ${short}`;
}
