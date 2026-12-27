// The owner's signed requests: what the wallet signs is what the server
// verifies, and the same request is accepted only once.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ seen: new Set<string>(), failInsert: false }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table !== "nfc_owner_requests") throw new Error(`unexpected table ${table}`);
      return {
        insert: async (row: { sig_hash: string }) => {
          if (db.failInsert) return { error: { code: "XX000", message: "db down" } };
          if (db.seen.has(row.sig_hash)) return { error: { code: "23505", message: "duplicate" } };
          db.seen.add(row.sig_hash);
          return { error: null };
        },
        delete: () => ({ lt: () => Promise.resolve({ error: null }) }),
      };
    },
  },
}));

import { signEnvelope } from "./client";
import { burnEnvelope, verifyOwner } from "./card.server";

const seed = new Uint8Array(64).fill(3);

beforeEach(() => {
  db.seen.clear();
  db.failInsert = false;
  vi.stubEnv("CARD_KEY_ENC", "synthetic-card-encryption-for-this-test-only");
});
afterEach(() => vi.unstubAllEnvs());

describe("owner-signed card requests", () => {
  it("a request the wallet signs is the one the server accepts, tagged so two are never alike", () => {
    const a = signEnvelope(seed, "update", { cardId: "c", enabled: false });
    const b = signEnvelope(seed, "update", { cardId: "c", enabled: false });
    expect(verifyOwner(a, "update")).toBe(a.owner);
    expect(verifyOwner(b, "update")).toBe(a.owner);
    expect(a.sig).not.toBe(b.sig);
    expect((a.body as { n: string }).n).toMatch(/^[0-9a-f-]{36}$/);
  });
  it("rejects the wrong action, a tampered body and an expired timestamp", () => {
    const env = signEnvelope(seed, "kill", { cardId: "c" });
    expect(() => verifyOwner(env, "update")).toThrow("Wrong action");
    expect(() => verifyOwner({ ...env, body: { cardId: "other" } }, "kill")).toThrow("Bad wallet signature");
    expect(() => verifyOwner({ ...env, ts: env.ts - 600 }, "kill")).toThrow("expired");
  });
  it("burns each request: a replay inside the time window is refused", async () => {
    const env = signEnvelope(seed, "kill", { cardId: "c" });
    await expect(burnEnvelope(env)).resolves.toBeUndefined();
    await expect(burnEnvelope(env)).rejects.toThrow("already used");
    // A fresh request for the same thing is fine.
    await expect(burnEnvelope(signEnvelope(seed, "kill", { cardId: "c" }))).resolves.toBeUndefined();
  });
  it("fails closed when the request cannot be recorded", async () => {
    db.failInsert = true;
    await expect(burnEnvelope(signEnvelope(seed, "list", {}))).rejects.toThrow("Couldn't record");
  });
});
