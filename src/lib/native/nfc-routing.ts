/**
 * Write a card's own HME Wallet web address onto the card (NDEF URL record),
 * so holding the card to any phone opens that card's page. Web NFC only
 * (Android Chrome). Nothing but that one public URL is ever written: no keys,
 * no card ID, and the tag is never locked.
 *
 * Web NFC cannot address a tag by its serial number. What this does instead:
 * the write happens inside the reading that identified the card, while the
 * same scan is still open, so it goes to the tag that is in range at that
 * moment (the one just read); then the tag is read again and must show the
 * same ID and the URL. A tag swapped in between would be reported by that
 * read-back, but the write itself cannot be undone, so the page tells the
 * owner to keep one card against the phone throughout.
 */
import { normalizeUid } from "@/lib/card/client";

/** The web app's origin; the native app opens the same URLs in its browser. */
export const CARDS_ORIGIN = "https://mobile.honest.money";

type Reading = {
  serialNumber?: string;
  message: { records: Array<{ recordType: string; data: DataView }> };
};
type Reader = {
  scan(options: { signal: AbortSignal }): Promise<void>;
  write(
    message: { records: Array<{ recordType: string; data: string }> },
    options: { overwrite: boolean; signal: AbortSignal },
  ): Promise<void>;
  onreading: ((event: Reading) => void) | null;
  onreadingerror: (() => void) | null;
};
export type ReaderConstructor = new () => Reader;

export function cardRoutingUrl(cardId: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cardId))
    throw new Error("Invalid card");
  return `${CARDS_ORIGIN}/wallet/cards/${cardId.toLowerCase()}`;
}

function browserReader(): ReaderConstructor | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { NDEFReader?: ReaderConstructor }).NDEFReader;
}

export function cardProgrammingAvailable(): boolean {
  return !!browserReader();
}

function read(reader: Reader, signal: AbortSignal): Promise<Reading> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      reader.onreading = null;
      reader.onreadingerror = null;
      signal.removeEventListener("abort", abort);
    };
    const abort = () => {
      cleanup();
      reject(new Error("No card detected — try again"));
    };
    reader.onreading = (event) => {
      cleanup();
      resolve(event);
    };
    reader.onreadingerror = () => {
      cleanup();
      reject(new Error("Couldn't read this card"));
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      abort();
      return;
    }
    void reader.scan({ signal }).catch((error: unknown) => {
      cleanup();
      reject(error);
    });
  });
}

/**
 * Read the card; confirm with the server (owner-signed) that its ID is the
 * linked card; write the URL to the tag in range during that same reading;
 * then read the card again and check both the ID and the URL. Any failure
 * before the write throws with nothing written; a failed read-back throws
 * naming what it found.
 */
export async function programCardRouting(
  cardId: string,
  confirmUid: (uid: string) => Promise<boolean>,
  onStage: (stage: "read" | "write" | "verify") => void,
  ReaderType = browserReader(),
  timeoutMs = 30_000,
  /** The caller's own cancellation (leaving the page, the wallet locking): stops before any write. */
  cancel?: AbortSignal,
): Promise<void> {
  if (!ReaderType) throw new Error("Card programming needs Android Chrome with NFC turned on");
  if (cancel?.aborted) throw new Error("Programming cancelled — nothing was written");
  const url = cardRoutingUrl(cardId);
  const reader = new ReaderType();
  const session = new AbortController();
  const timer = setTimeout(() => session.abort(), timeoutMs);
  const onCancel = () => session.abort();
  cancel?.addEventListener("abort", onCancel, { once: true });
  let uid = "";
  try {
    onStage("read");
    await new Promise<void>((resolve, reject) => {
      const fail = (e: unknown) => reject(e instanceof Error ? e : new Error("Couldn't read this card"));
      const onAbort = () => fail(cancel?.aborted ? new Error("Programming cancelled — nothing was written") : new Error("No card detected — try again"));
      session.signal.addEventListener("abort", onAbort, { once: true });
      reader.onreadingerror = () => fail(new Error("Couldn't read this card"));
      reader.onreading = (event) => {
        reader.onreading = null; // one reading decides it
        void (async () => {
          uid = normalizeUid(event.serialNumber ?? "");
          if (!uid || !(await confirmUid(uid))) throw new Error("This is not the linked card — nothing was written");
          // The caller may have left while the server was asked: nothing is written then.
          if (session.signal.aborted) throw new Error("Programming cancelled — nothing was written");
          onStage("write");
          // Still inside this reading, scan still open: the write goes to the tag in range now.
          await reader.write({ records: [{ recordType: "url", data: url }] }, { overwrite: true, signal: session.signal });
        })().then(resolve, fail);
      };
      void reader.scan({ signal: session.signal }).catch(fail);
    });
  } finally {
    clearTimeout(timer);
    cancel?.removeEventListener("abort", onCancel);
    session.abort();
  }
  const verify = new AbortController();
  const verifyTimer = setTimeout(() => verify.abort(), timeoutMs);
  const onCancelVerify = () => verify.abort();
  cancel?.addEventListener("abort", onCancelVerify, { once: true });
  try {
    onStage("verify");
    const event = await read(new ReaderType(), verify.signal);
    const urls = event.message.records
      .filter((r) => r.recordType === "url")
      .map((r) => new TextDecoder().decode(r.data));
    const seen = normalizeUid(event.serialNumber ?? "");
    if (seen !== uid)
      throw new Error("A different card was read back. If another card was near the phone during writing, it may now carry this address; check it.");
    if (!urls.includes(url)) throw new Error("Card address wasn't verified — tap it again to program it");
  } finally {
    clearTimeout(verifyTimer);
    cancel?.removeEventListener("abort", onCancelVerify);
    verify.abort();
  }
}
