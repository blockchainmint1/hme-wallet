/**
 * A staged set of localStorage writes that either all land or can be
 * finished later. Used where two records must change together (the wallet
 * envelope and the imported keys wrapped under it): the whole set is written
 * to one journal key first, then applied, then the journal is removed. A
 * crash or quota error in between leaves the journal, and the next read of
 * either record rolls it forward before answering.
 */
import { scopedKey } from "@/lib/profiles";
import { safeSetItem } from "@/lib/storage/safe-set";

const JOURNAL_BASE = "hme.staged-writes.v1";
export const STAGED_WRITES_BASE = JOURNAL_BASE;

/** Key → new value, or null to remove the key. */
export type StagedWrites = Record<string, string | null>;

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function apply(writes: StagedWrites, s: Storage): void {
  for (const [key, value] of Object.entries(writes)) {
    if (value === null) s.removeItem(key);
    else safeSetItem(key, value, s);
    if (s.getItem(key) !== value) throw new Error(`Storage did not keep ${key}`);
  }
}

/**
 * Commit `writes` as a unit for `profileId`. Throws before anything changes
 * when the journal itself cannot be written; throws after a partial apply
 * only with the journal still in place, so a later read completes it.
 */
export function commitStagedWrites(profileId: string, writes: StagedWrites): void {
  const s = storage();
  if (!s) throw new Error("This browser's storage is not available.");
  const key = scopedKey(JOURNAL_BASE, profileId);
  const body = JSON.stringify({ v: 1, writes });
  safeSetItem(key, body, s);
  if (s.getItem(key) !== body) throw new Error("The change could not be recorded, so nothing was changed.");
  apply(writes, s);
  s.removeItem(key);
}

/**
 * Finish a staged set left behind by an interrupted commit. Safe to call on
 * every read: it is a no-op when there is no journal. Throws (and keeps the
 * journal) when the writes still cannot be applied.
 */
export function completeStagedWrites(profileId: string): boolean {
  const s = storage();
  if (!s) return false;
  const key = scopedKey(JOURNAL_BASE, profileId);
  const raw = s.getItem(key);
  if (!raw) return false;
  let writes: StagedWrites;
  try {
    const parsed = JSON.parse(raw) as { v?: number; writes?: unknown };
    if (parsed?.v !== 1 || !parsed.writes || typeof parsed.writes !== "object") throw new Error("bad journal");
    writes = parsed.writes as StagedWrites;
    for (const v of Object.values(writes)) if (v !== null && typeof v !== "string") throw new Error("bad journal");
  } catch {
    // Not a journal this build wrote: leave it alone rather than guess.
    throw new Error("A saved change on this device can't be read. Nothing was changed.");
  }
  apply(writes, s);
  s.removeItem(key);
  return true;
}
