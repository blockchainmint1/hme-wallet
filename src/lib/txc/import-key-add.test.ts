import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  addKeyOnlyWalletAlongside,
  buildKeyOnlyWallet,
  hasWallet,
  listWalletProfiles,
  saveWallet,
} from "./storage";
import { saveManagedSeedWallet } from "./managed-seed-save";

class MemoryStorage {
  data = new Map<string, string>();
  get length() {
    return this.data.size;
  }
  key(i: number) {
    return [...this.data.keys()][i] ?? null;
  }
  getItem(k: string) {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.data.set(k, v);
  }
  removeItem(k: string) {
    this.data.delete(k);
  }
  clear() {
    this.data.clear();
  }
}
let localStorage: MemoryStorage;

describe("importing a private key onto a device that already has a wallet", () => {
  beforeEach(() => {
    localStorage = new MemoryStorage();
    vi.stubGlobal("window", { localStorage, dispatchEvent: () => true });
    vi.stubGlobal("localStorage", localStorage);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("a wrong password writes nothing and leaves the first wallet untouched", async () => {
    await saveWallet(buildKeyOnlyWallet("Main"), "shared-password");
    const first = localStorage.getItem("txc.wallet.v1");
    expect(listWalletProfiles()).toHaveLength(1);

    await expect(
      addKeyOnlyWalletAlongside(buildKeyOnlyWallet("Imported keys"), "wrong-password"),
    ).rejects.toThrow("doesn't match");

    expect(localStorage.getItem("txc.wallet.v1")).toBe(first);
    expect(listWalletProfiles()).toHaveLength(1);
  });

  it("the right password adds a second wallet and keeps the first one's bytes", async () => {
    await saveWallet(buildKeyOnlyWallet("Main"), "shared-password");
    const first = localStorage.getItem("txc.wallet.v1");

    await addKeyOnlyWalletAlongside(buildKeyOnlyWallet("Imported keys"), "shared-password");

    expect(localStorage.getItem("txc.wallet.v1")).toBe(first);
    expect(listWalletProfiles()).toHaveLength(2);
    // The new wallet is the active one and really holds an envelope.
    expect(hasWallet()).toBe(true);
  });

  it("a clean device still stores the first key-only wallet under the typed password", async () => {
    await saveManagedSeedWallet(buildKeyOnlyWallet("Imported keys"), false, false, "initial-password");
    expect(listWalletProfiles()).toHaveLength(1);
    expect(hasWallet()).toBe(true);
  });
});
