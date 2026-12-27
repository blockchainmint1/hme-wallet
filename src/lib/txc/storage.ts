import { safeSetItem } from "@/lib/storage/safe-set";
import type { BIP32Interface } from "bip32";
import { isLegacyCoinTypeKind, type DerivationKind } from "./network";
import { rootFromSeed, seedFromMnemonic } from "./wallet";
import {
  DEFAULT_PROFILE_ID,
  activeProfileId,
  listProfileIds,
  newProfileId,
  purgeProfileStorage,
  registerProfile,
  scopedKey,
  setActiveProfileId,
  unregisterProfile,
} from "@/lib/profiles";
import { clearBalanceHistory } from "@/lib/desktop/history";
import { migrateLegacyCashoutKey, setCashoutApiKey } from "@/lib/cashout/api-key";
import { commitStagedWrites, completeStagedWrites } from "./upgrade-journal";
/**
 * Encrypted wallet storage for the TEXITcoin web wallet.
 *
 * - Wallet secret (BIP39 mnemonic + optional passphrase) is encrypted with a
 *   password-derived key (PBKDF2-SHA256, 600k iterations) using AES-GCM via
 *   the browser WebCrypto API.
 * - The ciphertext + salt + IV are stored in localStorage.
 * - Plaintext seed lives only in memory while the wallet is unlocked.
 *
 * NOTE: browser storage is not the same as a phone's secure enclave.
 * The seed phrase backup written down by the user is always the source of truth.
 */

const STORAGE_KEY = "txc.wallet.v1";

/**
 * Envelope key for a profile ("vault"). The first/default profile keeps the
 * historical unprefixed key, so existing installs are untouched.
 */
function walletKey(profileId: string = activeProfileId()): string {
  return scopedKey(STORAGE_KEY, profileId);
}
// KDF cost for NEW wallets. Raised from the previous 600k. The actual count
// used to DECRYPT is read from each envelope (see `iterations` below) so
// existing wallets keep unlocking with whatever they were saved at. This is
// what prevents a lockout when the default changes.
const PBKDF2_ITERATIONS = 1_000_000;
// Envelopes written before this field existed were all PBKDF2-SHA256 @ 600k.
const LEGACY_ITERATIONS = 600_000;

/**
 * Envelopes written before the SLIP-0044 fix stored kinds like "bip84" that
 * meant Bitcoin's coin type (m/84'/0'/0'). Those users' funds live on that
 * path, so map them onto the explicit "-legacy" kinds. `pathsV` marks
 * envelopes written after the fix, where the unsuffixed kinds mean 696969'.
 */
function migrateKind(env: StoredWalletEnvelope): DerivationKind {
  if (env.pathsV && env.pathsV >= 2) return env.kind;
  return isLegacyCoinTypeKind(env.kind)
    ? env.kind
    : (`${env.kind}-legacy` as DerivationKind);
}

export interface StoredWalletEnvelope {
  v: 1;
  kind: DerivationKind;
  label: string;
  /** base64 */ salt: string;
  /** base64 */ iv: string;
  /** base64 */ ciphertext: string;
  createdAt: number;
  /** KDF identifier. Absent on legacy envelopes (implies pbkdf2-sha256). */
  kdf?: "pbkdf2-sha256";
  /** PBKDF2 iteration count this envelope was encrypted with. Absent = 600k. */
  iterations?: number;
  /** Derivation-path scheme version. Absent/1 = pre-SLIP-0044 (coin type 0'). */
  pathsV?: 2;
  /**
   * "keyonly" = seed-free wallet. There is no BIP39 mnemonic; the envelope
   * holds a random 32-byte anchor used solely to derive the wrapping key for
   * imported WIF private keys. Absent = normal seed wallet.
   *
   * "vault" = offline-signer wallet paired with HME Vault. Same shape as
   * keyonly (random anchor, no seed) — the watch-only account xpubs live in
   * the separate vault-link store. Signing always happens on the Vault
   * device via QR; this profile can never spend on its own.
   */
  mode?: "keyonly" | "vault";
}

export interface UnlockedWallet {
  mnemonic: string;
  passphrase: string;
  kind: DerivationKind;
  label: string;
  /** Seed-free wallets carry no mnemonic; see StoredWalletEnvelope.mode. */
  mode?: "seed" | "keyonly" | "vault";
  /** base64 random anchor — present only for key-only and vault wallets. */
  anchor?: string;
}


function b64encode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

// WebCrypto wants ArrayBufferView<ArrayBuffer>, not the broader ArrayBufferLike
// that Uint8Array carries. Copy into a fresh ArrayBuffer to satisfy the types.
function toAB(u: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(u.byteLength);
  new Uint8Array(out).set(u);
  return out;
}

function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveKey(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: toAB(salt),
      iterations,
      hash: "SHA-256",
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Thrown when a save would land on a slot that already holds a wallet. */
export class WalletExistsError extends Error {
  constructor() {
    super("A wallet is already saved in this slot. Nothing was replaced.");
    this.name = "WalletExistsError";
  }
}
/** Thrown when the exact envelope a replacement was based on is no longer what is stored. */
export class WalletChangedError extends Error {
  constructor() {
    super("The saved wallet changed while this was being written. Nothing was replaced.");
    this.name = "WalletChangedError";
  }
}

const STORE_LOCK = "hme:wallet-store";

/**
 * Run `fn` while no other tab or window of this origin is writing wallet
 * records. Browsers without Web Locks (none that run this app) run it at once;
 * the check-then-write inside is still atomic within one tab.
 */
export async function withWalletStoreLock<T>(fn: () => Promise<T> | T): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks) return fn();
  return locks.request(STORE_LOCK, async () => fn());
}

/** Encrypt an unlocked wallet into a fresh envelope at the current KDF cost. Writes nothing. */
export async function encryptEnvelope(unlocked: UnlockedWallet, password: string): Promise<StoredWalletEnvelope> {
  const keyOnly = unlocked.mode === "keyonly";
  const vault = unlocked.mode === "vault";
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, PBKDF2_ITERATIONS);
  const payload = new TextEncoder().encode(
    keyOnly
      ? JSON.stringify({ mode: "keyonly", a: unlocked.anchor })
      : vault
        ? JSON.stringify({ mode: "vault", a: unlocked.anchor })
        : JSON.stringify({ m: unlocked.mnemonic, p: unlocked.passphrase }),
  );
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: toAB(iv) }, key, toAB(payload)),
  );
  return {
    v: 1,
    kind: unlocked.kind,
    label: unlocked.label,
    salt: b64encode(salt),
    iv: b64encode(iv),
    ciphertext: b64encode(ct),
    createdAt: Date.now(),
    kdf: "pbkdf2-sha256",
    iterations: PBKDF2_ITERATIONS,
    pathsV: 2,
    ...(keyOnly ? { mode: "keyonly" as const } : {}),
    ...(vault ? { mode: "vault" as const } : {}),
  };
}

export interface SaveWalletOptions {
  /** The slot to write. Captured by the caller before any await; defaults to the active profile at call time. */
  profileId?: string;
  /**
   * The exact stored text this write replaces. Without it the slot must be
   * empty: a save never overwrites a wallet it did not read.
   */
  replace?: string;
}

/**
 * Store `unlocked` encrypted with `password`. The target slot is fixed when
 * the call starts, so a profile switch or another save during the (slow) key
 * derivation can never redirect the write; and the slot is checked right
 * before writing: empty unless `replace` names the exact text being replaced.
 */
export async function saveWallet(
  unlocked: UnlockedWallet,
  password: string,
  options: SaveWalletOptions = {},
): Promise<StoredWalletEnvelope> {
  if (typeof window === "undefined") throw new Error("saveWallet requires a browser");
  const target = options.profileId ?? activeProfileId();
  const env = await encryptEnvelope(unlocked, password);
  const text = JSON.stringify(env);
  await withWalletStoreLock(() => {
    const key = walletKey(target);
    const current = localStorage.getItem(key);
    if (options.replace !== undefined) {
      if (current !== options.replace) throw new WalletChangedError();
    } else if (current !== null) {
      throw new WalletExistsError();
    }
    // Envelope first: if storage is full, no profile entry is left without an envelope.
    safeSetItem(key, text);
    if (localStorage.getItem(key) !== text) throw new Error("The wallet did not save. Nothing was changed.");
    try {
      registerProfile(target);
    } catch (e) {
      // Unreachable from the list means unreachable to the member: undo our own write.
      if (localStorage.getItem(key) === text) {
        if (options.replace !== undefined) localStorage.setItem(key, options.replace);
        else localStorage.removeItem(key);
      }
      throw e;
    }
  });
  return env;
}

/**
 * Build a seed-free ("key-only") wallet. There is no BIP39 mnemonic: a random
 * 32-byte anchor is used solely to derive the wrapping key for imported WIF
 * private keys. This only BUILDS — the caller saves (saveManagedSeedWallet,
 * which puts it in a new profile when a wallet already exists), so importing a
 * key can never write over an existing wallet.
 */
export function buildKeyOnlyWallet(label = "Imported keys"): UnlockedWallet {
  const anchorBytes = crypto.getRandomValues(new Uint8Array(32));
  return {
    mnemonic: "",
    passphrase: "",
    kind: "bip84",
    label,
    mode: "keyonly",
    anchor: b64encode(anchorBytes),
  };
}

/**
 * Add a key-only wallet ALONGSIDE the wallet already on this device. The typed
 * password must first unlock that existing wallet (every wallet here shares one
 * password), then the new one is stored in its own profile. Nothing is ever
 * written over an existing envelope, and a wrong password writes nothing.
 */
export async function addKeyOnlyWalletAlongside(
  wallet: UnlockedWallet,
  password: string,
): Promise<string> {
  if (!loadEnvelope()) throw new Error("No wallet is on this device yet.");
  const ok = await unlockWallet(password);
  if (!ok) throw new Error("That password doesn't match the wallet already on this device.");
  await saveWalletToNewProfile(wallet, password);
  return password;
}

/**
 * Create a Vault-paired wallet profile. No seed, no private keys — just a
 * random anchor so the normal unlock/session machinery works unchanged. The
 * watch-only account keys from the Vault device are stored separately by
 * src/lib/vault-link/pairing.ts. Signing always happens on the Vault device.
 */
export async function createVaultWallet(
  label = "Vault",
): Promise<UnlockedWallet> {
  const anchorBytes = crypto.getRandomValues(new Uint8Array(32));
  // NOTE: this only builds the wallet — it must NOT save. The caller saves
  // via saveWalletToNewProfile, which picks the new profile's storage slot.
  // Saving here would write to whichever profile is currently active and
  // overwrite that wallet's envelope (this bug destroyed a seed wallet once).
  return {
    mnemonic: "",
    passphrase: "",
    kind: "bip84",
    label,
    mode: "vault",
    anchor: b64encode(anchorBytes),
  };
}

/**
 * Upgrade a key-only wallet to a seed-phrase HD wallet.
 *
 * All imported WIFs are decrypted with the old anchor root and re-encrypted
 * with the new seed-derived root, so they stay usable. The new wallet keeps
 * the same password and defaults to the standard TXC legacy (T…) path.
 */
export async function upgradeKeyOnlyToSeed(
  mnemonic: string,
  passphrase: string,
  password: string,
  oldRoot: BIP32Interface,
  profileId: string = activeProfileId(),
): Promise<UnlockedWallet> {
  if (typeof window === "undefined") throw new Error("upgradeKeyOnlyToSeed requires a browser");
  const envKey = walletKey(profileId);
  const before = localStorage.getItem(envKey);
  const env = loadEnvelope(profileId);
  if (!before || !env) throw new Error("There is no wallet to upgrade in this slot.");
  if (env.mode !== "keyonly") throw new Error("Only a key-only wallet can be upgraded to a seed phrase.");
  // One password unlocks every wallet on this device, so the upgraded
  // envelope must use the password that opens the current one.
  if (!(await verifyWalletPassword(password, profileId)))
    throw new Error("Use the password that unlocks this wallet.");

  const seed = await seedFromMnemonic(mnemonic, passphrase);
  const newRoot = rootFromSeed(seed);

  const { rewrapAllWifs, wifStorageKey } = await import("@/lib/wif/store");
  const wifKey = wifStorageKey(profileId);
  const wifBefore = localStorage.getItem(wifKey);
  const wifAfter = await rewrapAllWifs(oldRoot, newRoot, profileId);

  const unlocked: UnlockedWallet = {
    mnemonic,
    passphrase,
    kind: "bip44",
    label: "Main wallet",
    mode: "seed",
  };
  const text = JSON.stringify(await encryptEnvelope(unlocked, password));
  await withWalletStoreLock(() => {
    if (localStorage.getItem(envKey) !== before || localStorage.getItem(wifKey) !== wifBefore)
      throw new WalletChangedError();
    // Envelope and rewrapped keys change as one unit: staged first, then
    // applied; an interruption is finished by the next read of either.
    commitStagedWrites(profileId, wifAfter === null ? { [envKey]: text } : { [envKey]: text, [wifKey]: wifAfter });
    registerProfile(profileId);
  });
  seed.fill(0);
  return unlocked;
}

export function loadEnvelope(profileId?: string): StoredWalletEnvelope | null {
  if (typeof window === "undefined") return null;
  const id = profileId ?? activeProfileId();
  // An interrupted two-record change is finished before anything is read.
  try {
    completeStagedWrites(id);
  } catch {
    /* journal kept; the records read below are the pre-change ones */
  }
  const raw = localStorage.getItem(walletKey(id));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StoredWalletEnvelope;
  } catch {
    return null;
  }
}

/** True when the stored wallet has no seed phrase (WIF-only wallet). */
export function isKeyOnlyWallet(): boolean {
  return loadEnvelope()?.mode === "keyonly";
}

export async function unlockWallet(password: string, profileId?: string): Promise<UnlockedWallet | null> {
  if (typeof window === "undefined") return null;
  const target = profileId ?? activeProfileId();
  const env = loadEnvelope(target);
  if (!env) return null;
  const stored = localStorage.getItem(walletKey(target));
  try {
    const iterations = env.iterations ?? LEGACY_ITERATIONS;
    const key = await deriveKey(password, b64decode(env.salt), iterations);
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toAB(b64decode(env.iv)) },
      key,
      toAB(b64decode(env.ciphertext)),
    );

    const parsed = JSON.parse(new TextDecoder().decode(pt)) as {
      m?: string;
      p?: string;
      mode?: string;
      a?: string;
    };
    const keyOnly = env.mode === "keyonly" || parsed.mode === "keyonly";
    const vault = env.mode === "vault" || parsed.mode === "vault";
    const unlocked: UnlockedWallet =
      keyOnly || vault
        ? {
            mnemonic: "",
            passphrase: "",
            kind: migrateKind(env),
            label: env.label,
            mode: vault ? "vault" : "keyonly",
            anchor: parsed.a ?? "",
          }
        : {
            mnemonic: parsed.m ?? "",
            passphrase: parsed.p ?? "",
            kind: migrateKind(env),
            label: env.label,
            mode: "seed",
          };

    // Silent KDF upgrade: if this envelope predates the current cost (or has
    // no recorded iteration count), transparently re-encrypt at the stronger
    // setting now that we hold the correct password and plaintext. It may
    // replace only the exact text it decrypted, in the slot it read it from.
    // Best-effort only: a failure here must never block a successful unlock.
    if ((env.iterations ?? LEGACY_ITERATIONS) < PBKDF2_ITERATIONS && stored !== null) {
      try {
        await saveWallet(unlocked, password, { profileId: target, replace: stored });
      } catch {
        /* keep the old envelope; user is still unlocked */
      }
    }

    return unlocked;
  } catch {
    return null;
  }
}

/** Read-only reauthentication: never migrates, changes active profile, or rewrites envelopes. */
export async function verifyWalletPassword(password: string, profileId: string): Promise<boolean> {
  const env = loadEnvelope(profileId);
  if (!env) return false;
  try {
    const key = await deriveKey(password, b64decode(env.salt), env.iterations ?? LEGACY_ITERATIONS);
    const plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: toAB(b64decode(env.iv)) }, key, toAB(b64decode(env.ciphertext))));
    plaintext.fill(0);
    return true;
  } catch { return false; }
}


export function deleteWallet(): void {
  if (typeof window === "undefined") return;
  deleteProfileWallet(activeProfileId());
}

/**
 * Forget a single profile (vault) without touching the others. Used by the
 * settings wallet list to remove a seed that is no longer needed. Funds stay
 * on the blockchain; the seed phrase is the only backup.
 */
export function deleteProfileWallet(profileId: string): void {
  if (typeof window === "undefined") return;
  // Assign any legacy device-wide cash-out key to its owner before purging, so
  // removing the owner takes its key with it.
  migrateLegacyCashoutKey();
  const wasActive = profileId === activeProfileId();
  localStorage.removeItem(walletKey(profileId));
  clearBalanceHistory(profileId);
  if (profileId === DEFAULT_PROFILE_ID) setCashoutApiKey(null, DEFAULT_PROFILE_ID);
  // Every side store the wallet owned goes with it: imported keys, watch-only
  // entries, Vault pairing, links, labels and card pocket counters. The
  // default wallet's copies are unprefixed, so they are removed by inventory.
  purgeProfileStorage(profileId);
  if (profileId !== DEFAULT_PROFILE_ID) unregisterProfile(profileId);
  // If the active vault was removed, fall back to whichever profile remains.
  if (wasActive) {
    const remaining = listProfileIds().find((id) => id !== profileId);
    setActiveProfileId(remaining ?? DEFAULT_PROFILE_ID);
  }
}

/**
 * Forgotten-password "start over": erase EVERY wallet on this device (all
 * profiles share one password, so none can be kept). Funds stay on the
 * blockchain; only seed phrases restore them. Returns how many were erased.
 */
export function eraseAllWalletsOnDevice(): number {
  if (typeof window === "undefined") return 0;
  const ids = Array.from(new Set([DEFAULT_PROFILE_ID, ...listProfileIds()]));
  let erased = 0;
  for (const id of ids) {
    if (loadEnvelope(id)) erased++;
    deleteProfileWallet(id);
  }
  // Sweep envelopes the profile list lost track of, so none survive unseen.
  const s = window.localStorage;
  const orphans: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (k && k.startsWith("p:") && k.endsWith(`:${STORAGE_KEY}`)) orphans.push(k.slice(2, -(STORAGE_KEY.length + 1)));
  }
  for (const id of orphans) { erased++; purgeProfileStorage(id); unregisterProfile(id); }
  // Start over means a clean device: the first wallet's data has no profile
  // prefix, so remove every remaining key except harmless display choices.
  // (A leftover unprefixed Vault pairing would hand the next Cold Storage
  // wallet the previous owner's receive addresses.)
  const rest: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (k && !ERASE_KEEP_KEYS.has(k)) rest.push(k);
  }
  for (const k of rest) s.removeItem(k);
  setActiveProfileId(DEFAULT_PROFILE_ID);
  return erased;
}

/** Device cosmetics that survive "Start over": theme, phone view, stale-build banner. */
export const ERASE_KEEP_KEYS: ReadonlySet<string> = new Set([
  "txc.theme",
  "hm.view.phone",
  "hme.staleBannerDismissedFor",
]);

/**
 * Rename the stored wallet without re-encrypting. The label is metadata
 * only — the encrypted seed material is untouched.
 */
export function renameStoredWallet(
  newLabel: string,
  profileId?: string,
): StoredWalletEnvelope | null {
  const env = loadEnvelope(profileId);
  if (!env) return null;
  const next: StoredWalletEnvelope = { ...env, label: newLabel };
  safeSetItem(walletKey(profileId), JSON.stringify(next));
  return next;
}

/**
 * Change which derivation path this wallet treats as primary (the branch new
 * receive addresses and change come from). Metadata only — the encrypted seed
 * is untouched, and every other path stays in the background scan, so funds
 * are never hidden by this switch.
 */
export function setStoredKind(kind: DerivationKind): StoredWalletEnvelope | null {
  const env = loadEnvelope();
  if (!env) return null;
  const next: StoredWalletEnvelope = { ...env, kind, pathsV: 2 };
  safeSetItem(walletKey(), JSON.stringify(next));
  return next;
}

export function hasWallet(): boolean {
  return loadEnvelope() !== null;
}

export type WalletStartupState = "empty" | "present" | "unreadable";

/**
 * Startup must never mistake an unreadable saved wallet for a clean device.
 * Storage access errors deliberately propagate so the home page can refuse
 * to show create/import choices until the member retries.
 */
export function readWalletStartupState(): WalletStartupState {
  if (typeof window === "undefined") return "unreadable";
  const active = activeProfileId();
  const raw = localStorage.getItem(walletKey(active));
  if (raw) return loadEnvelope(active) === null ? "unreadable" : "present";
  // The active slot is empty. Another registered wallet may still hold this
  // device's only envelope (e.g. the active pointer names a profile whose
  // wallet was removed), so setup must not be offered on its account.
  let damaged = false;
  const ids = new Set(listProfileIds());
  // Envelopes the registry lost track of are still wallets on this device.
  const s = window.localStorage;
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (k && k.startsWith("p:") && k.endsWith(`:${STORAGE_KEY}`)) ids.add(k.slice(2, -(STORAGE_KEY.length + 1)));
  }
  for (const id of ids) {
    if (id === active) continue;
    if (!localStorage.getItem(walletKey(id))) continue;
    if (loadEnvelope(id) === null) damaged = true;
    else return "present";
  }
  return damaged ? "unreadable" : "empty";
}

/* -------------------------------------------------------------------------
 * Profiles (multi-seed vaults)
 * ---------------------------------------------------------------------- */

export interface WalletProfileSummary {
  id: string;
  label: string;
  createdAt: number;
  mode: "seed" | "keyonly" | "vault";
  isActive: boolean;
}

/** Every profile that actually holds an encrypted wallet, oldest first. */
export function listWalletProfiles(): WalletProfileSummary[] {
  if (typeof window === "undefined") return [];
  const active = activeProfileId();
  return listProfileIds()
    .map((id) => {
      const env = loadEnvelope(id);
      if (!env) return null;
      return {
        id,
        label: env.label || "Wallet",
        createdAt: env.createdAt ?? 0,
        mode:
          env.mode === "keyonly"
            ? ("keyonly" as const)
            : env.mode === "vault"
              ? ("vault" as const)
              : ("seed" as const),
        isActive: id === active,
      };
    })
    .filter((p): p is WalletProfileSummary => p !== null);
}

export function getActiveProfileId(): string {
  return activeProfileId();
}

/**
 * Create a brand-new profile and store `unlocked` in it, encrypted with the
 * same password used everywhere else on this device (one password unlocks all
 * profiles). Returns the new profile id, which is left active.
 */
export async function saveWalletToNewProfile(
  unlocked: UnlockedWallet,
  password: string,
): Promise<string> {
  // A fresh id that nothing on the device uses: not in the list, no envelope,
  // no side records. The write itself re-checks the slot is still empty.
  let id = newProfileId();
  for (let tries = 0; tries < 8 && (listProfileIds().includes(id) || localStorage.getItem(walletKey(id)) !== null); tries++)
    id = newProfileId();
  if (listProfileIds().includes(id) || localStorage.getItem(walletKey(id)) !== null)
    throw new Error("Couldn't find a free slot for the new wallet.");
  // The active pointer moves only after the wallet is saved and listed, so a
  // concurrent save elsewhere keeps writing to the wallet it started on.
  await saveWallet(unlocked, password, { profileId: id });
  try {
    setActiveProfileId(id);
  } catch (e) {
    throw new Error(
      `The wallet was saved and is in your wallet list, but could not be made active: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return id;
}

/** Unlock `profileId` with the shared password, then make it active. The pointer never moves on failure. */
export async function unlockProfile(
  profileId: string,
  password: string,
): Promise<UnlockedWallet | null> {
  const w = await unlockWallet(password, profileId);
  if (!w) return null;
  setActiveProfileId(profileId);
  return w;
}
