// The owner's signed requests: what the wallet signs is what the server
// verifies, and the same request is accepted only once, whatever its
// signature text looks like.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ seen: new Set<string>(), failInsert: false }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table !== "nfc_owner_requests") throw new Error(`unexpected table ${table}`);
      return {
        insert: async (row: { owner: string; nonce: string }) => {
          if (db.failInsert) return { error: { code: "XX000", message: "db down" } };
          const key = `${row.owner}|${row.nonce}`;
          if (db.seen.has(key)) return { error: { code: "23505", message: "duplicate" } };
          db.seen.add(key);
          return { error: null };
        },
        delete: () => ({ lt: () => Promise.resolve({ error: null }) }),
      };
    },
  },
}));

import { signEnvelope } from "./client";
import { burnEnvelope, requestNonce, verifyOwner } from "./card.server";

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
    expect(requestNonce(a)).not.toBe(requestNonce(b));
    expect(requestNonce(a)).toMatch(/^[0-9a-f-]{36}$/);
  });
  it("rejects the wrong action, a tampered body, an expired timestamp and a non-integer time", () => {
    const env = signEnvelope(seed, "kill", { cardId: "c" });
    expect(() => verifyOwner(env, "update")).toThrow("Wrong action");
    expect(() => verifyOwner({ ...env, body: { ...(env.body as object), cardId: "other" } }, "kill")).toThrow("Bad wallet signature");
    expect(() => verifyOwner({ ...env, ts: env.ts - 600 }, "kill")).toThrow("expired");
    expect(() => verifyOwner({ ...env, ts: env.ts + 0.5 }, "kill")).toThrow("Bad request time");
  });
  it("refuses a request without its single-use tag, or with a tag of the wrong shape, before checking the signature", () => {
    const env = signEnvelope(seed, "list", {});
    const untagged = { ...env, body: {} };
    expect(() => verifyOwner(untagged, "list")).toThrow("Update HME Wallet");
    expect(() => verifyOwner({ ...env, body: { n: "short" } }, "list")).toThrow("Update HME Wallet");
    expect(() => verifyOwner({ ...env, body: null }, "list")).toThrow("Bad request body");
    expect(() => verifyOwner({ ...env, body: [1] }, "list")).toThrow("Bad request body");
  });
  it("burns each request by its signed tag: a replay is refused however the signature text is written", async () => {
    const env = signEnvelope(seed, "kill", { cardId: "c" });
    await expect(burnEnvelope(env)).resolves.toBeUndefined();
    await expect(burnEnvelope(env)).rejects.toThrow("already used");
    // Same signed request, signature text padded: still the same request.
    await expect(burnEnvelope({ ...env, sig: ` ${env.sig} ` })).rejects.toThrow("already used");
    // A fresh request for the same thing is fine.
    await expect(burnEnvelope(signEnvelope(seed, "kill", { cardId: "c" }))).resolves.toBeUndefined();
  });
  it("the same tag from a different owner is a different request", async () => {
    const env = signEnvelope(seed, "list", {});
    await burnEnvelope(env);
    await expect(burnEnvelope({ ...env, owner: "TotherOwner" })).resolves.toBeUndefined();
  });
  it("concurrent replays: exactly one of N identical requests is accepted", async () => {
    const env = signEnvelope(seed, "list", {});
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => burnEnvelope(env)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });
  it("fails closed when the request cannot be recorded", async () => {
    db.failInsert = true;
    await expect(burnEnvelope(signEnvelope(seed, "list", {}))).rejects.toThrow("Couldn't record");
  });
});
