import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eraseAllWalletsOnDevice, hasWallet, listWalletProfiles } from "./storage";
import { registerProfile, setActiveProfileId } from "@/lib/profiles";

const env = (label: string) => JSON.stringify({ v: 1, salt: "AA==", iv: "AA==", ciphertext: "AA==", label });

class MemoryStorage {
  data = new Map<string, string>();
  get length() { return this.data.size; }
  key(i: number) { return [...this.data.keys()][i] ?? null; }
  getItem(k: string) { return this.data.get(k) ?? null; }
  setItem(k: string, v: string) { this.data.set(k, v); }
  removeItem(k: string) { this.data.delete(k); }
  clear() { this.data.clear(); }
}
let localStorage: MemoryStorage;

describe("forgotten-password start over", () => {
  beforeEach(() => {
    localStorage = new MemoryStorage();
    vi.stubGlobal("window", { localStorage, dispatchEvent: () => true });
    vi.stubGlobal("localStorage", localStorage);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("erases every wallet on the device, not just the active one", () => {
    localStorage.setItem("txc.wallet.v1", env("Main"));
    registerProfile("default");
    registerProfile("abc");
    localStorage.setItem("p:abc:txc.wallet.v1", env("Savings"));
    localStorage.setItem("p:abc:some.pref", "x");
    setActiveProfileId("abc");
    expect(listWalletProfiles()).toHaveLength(2);

    expect(eraseAllWalletsOnDevice()).toBe(2);
    expect(listWalletProfiles()).toHaveLength(0);
    expect(hasWallet()).toBe(false);
    expect(localStorage.getItem("p:abc:some.pref")).toBeNull();
  });
});
