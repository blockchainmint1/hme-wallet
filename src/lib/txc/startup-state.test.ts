import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readWalletStartupState } from "./storage";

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

describe("home-page saved-wallet check", () => {
  beforeEach(() => {
    const localStorage = new MemoryStorage();
    vi.stubGlobal("window", { localStorage, dispatchEvent: () => true });
    vi.stubGlobal("localStorage", localStorage);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("reports a genuinely clean device as empty", () => {
    expect(readWalletStartupState()).toBe("empty");
  });

  it("finds an existing encrypted wallet before offering setup", () => {
    localStorage.setItem("txc.wallet.v1", JSON.stringify({ v: 1, ciphertext: "encrypted" }));
    expect(readWalletStartupState()).toBe("present");
  });

  it("never treats a damaged saved-wallet record as a clean device", () => {
    localStorage.setItem("txc.wallet.v1", "{not-json");
    expect(readWalletStartupState()).toBe("unreadable");
  });

  it("does not turn a storage access failure into permission to set up", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("storage blocked");
      },
    });
    expect(() => readWalletStartupState()).toThrow("storage blocked");
  });
});
