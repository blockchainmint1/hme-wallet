/**
 * Write a card's own HME Wallet web address onto the card (NDEF URL record),
 * so holding the card to any phone opens that card's page. Web NFC only
 * (Android Chrome). Nothing but that one public URL is ever written: no keys,
 * no card ID, and the tag is never locked.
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
 * Read the card, confirm with the server (owner-signed) that its ID is the
 * linked card, write the URL, then read the card again and check both the ID
 * and the URL. Any mismatch throws before the write.
 */
export async function programCardRouting(
  cardId: string,
  confirmUid: (uid: string) => Promise<boolean>,
  onStage: (stage: "read" | "write" | "verify") => void,
  ReaderType = browserReader(),
  timeoutMs = 30_000,
): Promise<void> {
  if (!ReaderType) throw new Error("Card programming needs Android Chrome with NFC turned on");
  const url = cardRoutingUrl(cardId);
  const initial = new ReaderType();
  const scan = new AbortController();
  const timer = setTimeout(() => scan.abort(), timeoutMs);
  let uid: string;
  try {
    onStage("read");
    const event = await read(initial, scan.signal);
    uid = normalizeUid(event.serialNumber ?? "");
    if (!uid || !(await confirmUid(uid)))
      throw new Error("This is not the linked card — nothing was written");
  } finally {
    clearTimeout(timer);
    scan.abort();
  }
  const write = new AbortController();
  const writeTimer = setTimeout(() => write.abort(), timeoutMs);
  try {
    onStage("write");
    await initial.write(
      { records: [{ recordType: "url", data: url }] },
      { overwrite: true, signal: write.signal },
    );
  } finally {
    clearTimeout(writeTimer);
    write.abort();
  }
  const verify = new AbortController();
  const verifyTimer = setTimeout(() => verify.abort(), timeoutMs);
  try {
    onStage("verify");
    const event = await read(new ReaderType(), verify.signal);
    const urls = event.message.records
      .filter((r) => r.recordType === "url")
      .map((r) => new TextDecoder().decode(r.data));
    if (normalizeUid(event.serialNumber ?? "") !== uid || !urls.includes(url))
      throw new Error("Card address wasn't verified — tap it again to program it");
  } finally {
    clearTimeout(verifyTimer);
    verify.abort();
  }
}
