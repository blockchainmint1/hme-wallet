/**
 * Read one NFC card's ID with the phone.
 *
 * In the Android app this uses the native reader (@capgo/capacitor-nfc,
 * imported lazily so the web and extension builds never load it). In Chrome
 * on Android it uses Web NFC. Everywhere else `nfcReadAvailable()` is false
 * and the cards page falls back to scanning a QR code of the ID or typing it.
 *
 * Only the card's ID is read. Nothing is ever written here.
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

export async function readCardId(timeoutMs = 30_000): Promise<string> {
  if (isNative()) return readNative(timeoutMs);
  const Reader = webReader();
  if (!Reader) throw new Error("Card reading isn't available on this device");
  const reader = new Reader();
  const ctrl = new AbortController();
  // Handlers go on before the scan starts, so a reading can never slip past.
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      ctrl.abort();
      reject(new Error("No card detected"));
    }, timeoutMs);
    const finish = (fn: () => void) => {
      clearTimeout(timer);
      ctrl.abort();
      fn();
    };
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

async function readNative(timeoutMs: number): Promise<string> {
  const { CapacitorNfc } = await import("@capgo/capacitor-nfc");
  const { status } = await CapacitorNfc.getStatus();
  if (status === "NO_NFC") throw new Error("This phone has no NFC reader");
  if (status === "NFC_DISABLED")
    throw new Error("Turn on NFC in your phone settings, then try again");
  return new Promise<string>((resolve, reject) => {
    let done = false;
    const handles: { remove: () => Promise<void> }[] = [];
    const finish = async (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      await Promise.all(handles.map((h) => h.remove().catch(() => {})));
      await CapacitorNfc.stopScanning().catch(() => {});
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new Error("No card detected"))), timeoutMs);
    CapacitorNfc.addListener("nfcEvent", (e) => {
      const id = normalizeUid(toHex(e.tag?.id ?? []));
      void finish(() => (id ? resolve(id) : reject(new Error("Card has no readable ID"))));
    }).then((h) => handles.push(h));
    CapacitorNfc.startScanning({ invalidateAfterFirstRead: true, iosSessionType: "tag" }).catch(
      (err) => finish(() => reject(err instanceof Error ? err : new Error("Couldn't start NFC"))),
    );
  });
}
