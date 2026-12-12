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

  it("finds a wallet in another profile when the active pointer is stale", () => {
    localStorage.setItem(
      "hme.profiles.v1",
      JSON.stringify([
        { id: "default", createdAt: 0 },
        { id: "pr_gone", createdAt: 1 },
      ]),
    );
    localStorage.setItem("hme.profile.active.v1", "pr_gone");
    localStorage.setItem("txc.wallet.v1", JSON.stringify({ v: 1, ciphertext: "encrypted" }));
    expect(readWalletStartupState()).toBe("present");
  });

  it("reports a registry of empty profiles as a clean device", () => {
    localStorage.setItem(
      "hme.profiles.v1",
      JSON.stringify([
        { id: "default", createdAt: 0 },
        { id: "pr_gone", createdAt: 1 },
      ]),
    );
    expect(readWalletStartupState()).toBe("empty");
  });

  it("treats a damaged envelope in another profile as unreadable, not empty", () => {
    localStorage.setItem(
      "hme.profiles.v1",
      JSON.stringify([
        { id: "default", createdAt: 0 },
        { id: "pr_bad", createdAt: 1 },
      ]),
    );
    localStorage.setItem("p:pr_bad:txc.wallet.v1", "{not-json");
    expect(readWalletStartupState()).toBe("unreadable");
  });
});
