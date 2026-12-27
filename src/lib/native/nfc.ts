/**
 * Read one NFC card's ID with the phone.
 *
 * In the Android app this uses the native reader (@capgo/capacitor-nfc,
 * imported lazily so the web and extension builds never load it). In Chrome
 * on Android it uses Web NFC. Everywhere else `nfcReadAvailable()` is false
 * and the cards page falls back to scanning a QR code of the ID or typing it.
 *
 * Only the card's ID is read. Nothing is ever written here. The listener is
 * registered and awaited before scanning starts, every path stops the
 * scanner and removes the listener, and the caller's abort signal (leaving
 * the page) cancels a read in progress.
 */
import { isNative } from "./platform";
import { normalizeUid } from "@/lib/card/client";

const toHex = (bytes: number[]) =>
  bytes.map((b) => (b & 0xff).toString(16).padStart(2, "0")).join("");

type WebReader = {
  scan(options: { signal: AbortSignal }): Promise<void>;
  onreading: ((event: { serialNumber?: string }) => void) | null;
  onreadingerror: (() => void) | null;
};

function webReader(): (new () => WebReader) | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { NDEFReader?: new () => WebReader }).NDEFReader;
}

/** True when this device can read a card by holding it to the phone. */
export function nfcReadAvailable(): boolean {
  return isNative() || !!webReader();
}

export type ReadOptions = { timeoutMs?: number; signal?: AbortSignal };

export async function readCardId(options: ReadOptions | number = {}): Promise<string> {
  const opts = typeof options === "number" ? { timeoutMs: options } : options;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  if (opts.signal?.aborted) throw new Error("Reading cancelled");
  if (isNative()) return readNative(timeoutMs, opts.signal);
  const Reader = webReader();
  if (!Reader) throw new Error("Card reading isn't available on this device");
  const reader = new Reader();
  const ctrl = new AbortController();
  // Handlers go on before the scan starts, so a reading can never slip past.
  return new Promise<string>((resolve, reject) => {
    const finish = (fn: () => void) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      ctrl.abort();
      fn();
    };
    const onAbort = () => finish(() => reject(new Error("Reading cancelled")));
    const timer = setTimeout(() => finish(() => reject(new Error("No card detected"))), timeoutMs);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    reader.onreading = (e) => {
      const id = normalizeUid(e.serialNumber ?? "");
      finish(() => (id ? resolve(id) : reject(new Error("Card has no readable ID"))));
    };
    reader.onreadingerror = () => finish(() => reject(new Error("Couldn't read that card — try again")));
    reader.scan({ signal: ctrl.signal }).catch((err: unknown) =>
      finish(() => reject(err instanceof Error ? err : new Error("Couldn't start reading"))),
    );
  });
}

async function readNative(timeoutMs: number, signal?: AbortSignal): Promise<string> {
  // Leaving the page cancels the read at every step, including while the
  // plugin is still loading or the listener is still registering; a late
  // event from a cancelled read is dropped.
  let done = false;
  let settle: (r: { ok: true; id: string } | { ok: false; error: Error }) => void = () => {};
  const result = new Promise<{ ok: true; id: string } | { ok: false; error: Error }>((r) => (settle = r));
  const finish = (r: { ok: true; id: string } | { ok: false; error: Error }) => {
    if (done) return;
    done = true;
    settle(r);
  };
  const onAbort = () => finish({ ok: false, error: new Error("Reading cancelled") });
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => finish({ ok: false, error: new Error("No card detected") }), timeoutMs);
  const cancelled = () => done;
  /** The read was cancelled (or timed out) while a step was still awaited: report that, do nothing more. */
  const bail = async (): Promise<never> => {
    const r = await result;
    throw r.ok ? new Error("Reading cancelled") : r.error;
  };
  /** Await a step, but let a cancel win the race: a step that never answers cannot hold the page. */
  const step = <T,>(work: Promise<T>): Promise<T> => Promise.race([work, bail()]);
  let handle: { remove: () => Promise<void> } | null = null;
  let plugin: typeof import("@capgo/capacitor-nfc").CapacitorNfc | null = null;
  try {
    const mod = await step(import("@capgo/capacitor-nfc"));
    plugin = mod.CapacitorNfc;
    if (cancelled()) await bail();
    const { status } = await step(plugin.getStatus());
    if (status === "NO_NFC") throw new Error("This phone has no NFC reader");
    if (status === "NFC_DISABLED")
      throw new Error("Turn on NFC in your phone settings, then try again");
    if (cancelled()) await bail();
    // The listener is in place, and known to be, before the scanner starts:
    // an early event can never be missed, and a listener that fails to register
    // means no scan at all.
    try {
      const registering = plugin.addListener("nfcEvent", (e) => {
        const id = normalizeUid(toHex(e.tag?.id ?? []));
        finish(id ? { ok: true, id } : { ok: false, error: new Error("Card has no readable ID") });
      });
      // A listener that registers after a cancel is removed as soon as it exists.
      void registering.then((h) => { if (done && handle !== h) void h.remove().catch(() => {}); }, () => {});
      handle = await step(registering);
    } catch (err) {
      throw err instanceof Error ? err : new Error("Couldn't start NFC");
    }
    if (!cancelled())
      await plugin.startScanning({ invalidateAfterFirstRead: true, iosSessionType: "tag" }).catch((err) =>
        finish({ ok: false, error: err instanceof Error ? err : new Error("Couldn't start NFC") }),
      );
    const r = await result;
    if (r.ok) return r.id;
    throw r.error;
  } finally {
    done = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    if (handle) await handle.remove().catch(() => {});
    if (plugin) await plugin.stopScanning().catch(() => {});
  }
}
