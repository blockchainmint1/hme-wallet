import { afterEach, describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ native: false }));
vi.mock("./platform", () => ({
  isNative: () => platform.native,
  nativePlatform: () => (platform.native ? "android" : "web"),
}));

const plugin = vi.hoisted(() => ({
  status: "NFC_OK" as string,
  listeners: [] as Array<(e: { tag?: { id?: number[] } }) => void>,
  stopped: 0,
  removed: 0,
  started: 0,
  startError: null as Error | null,
  listenError: null as Error | null,
  /** The listener registration resolves only when the test says so. */
  slowListener: false,
  releaseListener: () => {},
}));
vi.mock("@capgo/capacitor-nfc", () => ({
  CapacitorNfc: {
    getStatus: async () => ({ status: plugin.status }),
    addListener: async (_name: string, fn: (e: { tag?: { id?: number[] } }) => void) => {
      if (plugin.listenError) throw plugin.listenError;
      if (plugin.slowListener) await new Promise<void>((r) => (plugin.releaseListener = r));
      plugin.listeners.push(fn);
      return { remove: async () => void plugin.removed++ };
    },
    startScanning: async () => {
      plugin.started++;
      if (plugin.startError) throw plugin.startError;
    },
    stopScanning: async () => void plugin.stopped++,
  },
}));

import { nfcReadAvailable, readCardId } from "./nfc";

type Reading = { serialNumber?: string };
function fakeWebReader(serial: string | null, opts: { error?: boolean } = {}) {
  const aborted: boolean[] = [];
  class FakeReader {
    onreading: ((e: Reading) => void) | null = null;
    onreadingerror: (() => void) | null = null;
    async scan({ signal }: { signal: AbortSignal }) {
      signal.addEventListener("abort", () => aborted.push(true));
      if (serial === null && !opts.error) return; // never reads: let the timeout fire
      queueMicrotask(() => {
        if (opts.error) this.onreadingerror?.();
        else this.onreading?.({ serialNumber: serial ?? undefined });
      });
    }
  }
  return { FakeReader, aborted };
}

afterEach(() => {
  vi.unstubAllGlobals();
  platform.native = false;
  plugin.status = "NFC_OK";
  plugin.listeners = [];
  plugin.stopped = 0;
  plugin.removed = 0;
  plugin.started = 0;
  plugin.startError = null;
  plugin.listenError = null;
  plugin.slowListener = false;
});

describe("reading a card ID on the web (Android Chrome)", () => {
  it("is unavailable without Web NFC", () => {
    vi.stubGlobal("window", {});
    expect(nfcReadAvailable()).toBe(false);
  });
  it("normalizes the serial number the browser reports, then stops the scan", async () => {
    const { FakeReader, aborted } = fakeWebReader("04:a2:1b:c3:5d:80:00");
    vi.stubGlobal("window", { NDEFReader: FakeReader });
    expect(nfcReadAvailable()).toBe(true);
    await expect(readCardId(1000)).resolves.toBe("04A21BC35D8000");
    expect(aborted.length).toBe(1);
  });
  it("gives up after the timeout with a plain message", async () => {
    const { FakeReader } = fakeWebReader(null);
    vi.stubGlobal("window", { NDEFReader: FakeReader });
    await expect(readCardId(20)).rejects.toThrow("No card detected");
  });
  it("reports a card the browser could not read", async () => {
    const { FakeReader } = fakeWebReader(null, { error: true });
    vi.stubGlobal("window", { NDEFReader: FakeReader });
    await expect(readCardId(1000)).rejects.toThrow("Couldn't read that card");
  });
  it("refuses a card with an empty ID", async () => {
    const { FakeReader } = fakeWebReader("");
    vi.stubGlobal("window", { NDEFReader: FakeReader });
    await expect(readCardId(1000)).rejects.toThrow("no readable ID");
  });
});

describe("reading a card ID in the Android app", () => {
  it("is available whenever the app is native", () => {
    platform.native = true;
    vi.stubGlobal("window", {});
    expect(nfcReadAvailable()).toBe(true);
  });
  it("turns the tag bytes into the same uppercase hex ID the server hashes", async () => {
    platform.native = true;
    const p = readCardId(1000);
    await vi.waitFor(() => expect(plugin.listeners.length).toBe(1));
    plugin.listeners[0]!({ tag: { id: [0x04, 0xa2, 0x1b, 0xc3, 0x5d, 0x80, 0x00] } });
    await expect(p).resolves.toBe("04A21BC35D8000");
    expect(plugin.stopped).toBe(1);
    expect(plugin.removed).toBe(1);
  });
  it("tells the member when NFC is off or missing", async () => {
    platform.native = true;
    plugin.status = "NFC_DISABLED";
    await expect(readCardId(1000)).rejects.toThrow("Turn on NFC");
    plugin.status = "NO_NFC";
    await expect(readCardId(1000)).rejects.toThrow("no NFC reader");
  });
  it("fails cleanly when scanning cannot start", async () => {
    platform.native = true;
    plugin.startError = new Error("busy");
    await expect(readCardId(1000)).rejects.toThrow("busy");
    expect(plugin.stopped).toBe(1);
    expect(plugin.removed).toBe(1);
  });
  it("does not start the scanner until the listener is really registered, and never if it cannot be", async () => {
    platform.native = true;
    plugin.slowListener = true;
    const p = readCardId(1000);
    await new Promise((r) => setTimeout(r, 20));
    expect(plugin.started).toBe(0);
    plugin.releaseListener();
    await vi.waitFor(() => expect(plugin.started).toBe(1));
    plugin.listeners[0]!({ tag: { id: [1, 2, 3, 4] } });
    await expect(p).resolves.toBe("01020304");
    plugin.slowListener = false;
    plugin.listenError = new Error("no listener");
    await expect(readCardId(1000)).rejects.toThrow("no listener");
    expect(plugin.started).toBe(1);
  });
  it("leaving the page cancels the read and stops the scanner", async () => {
    platform.native = true;
    const ctrl = new AbortController();
    const p = readCardId({ timeoutMs: 5000, signal: ctrl.signal });
    await vi.waitFor(() => expect(plugin.started).toBe(1));
    ctrl.abort();
    await expect(p).rejects.toThrow("cancelled");
    expect(plugin.stopped).toBe(1);
    expect(plugin.removed).toBe(1);
  });
  it("on the web, leaving the page cancels the read too", async () => {
    const { FakeReader, aborted } = fakeWebReader(null);
    vi.stubGlobal("window", { NDEFReader: FakeReader });
    const ctrl = new AbortController();
    const p = readCardId({ timeoutMs: 5000, signal: ctrl.signal });
    ctrl.abort();
    await expect(p).rejects.toThrow("cancelled");
    expect(aborted.length).toBe(1);
  });
});

describe("cancelling a native read before the scanner has started (audit HME-NFC-011)", () => {
  it("a cancel while the listener is still registering ends the read without starting the scanner", async () => {
    platform.native = true;
    plugin.slowListener = true;
    const ctrl = new AbortController();
    const p = readCardId({ timeoutMs: 5000, signal: ctrl.signal });
    await new Promise((r) => setTimeout(r, 0));
    ctrl.abort();
    await expect(p).rejects.toThrow("cancelled");
    plugin.releaseListener();
    await new Promise((r) => setTimeout(r, 0));
    expect(plugin.started).toBe(0);
  });
  it("a read cancelled before it begins never asks the plugin to scan", async () => {
    platform.native = true;
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(readCardId({ timeoutMs: 5000, signal: ctrl.signal })).rejects.toThrow("cancelled");
    expect(plugin.started).toBe(0);
  });
});
