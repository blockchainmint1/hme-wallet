import { describe, expect, it, vi } from "vitest";
import { cardRoutingUrl, programCardRouting } from "./nfc-routing";

const ID = "11111111-2222-4333-8444-555555555555";
const URL = `https://mobile.honest.money/wallet/cards/${ID}`;

type Reading = { serialNumber?: string; message: { records: Array<{ recordType: string; data: DataView }> } };

/**
 * A pretend Web NFC reader. The first scan reads `uid`; a write during that
 * scan is recorded with the uid of the tag in range at the time (`swapTo`
 * lets a test slip a different tag in); the second scan reads back `secondUid`
 * carrying whatever was written to it.
 */
function fakeReaders(uid = "04:A1:B2:C3", opts: { secondUid?: string; swapTo?: string; writeFails?: boolean } = {}) {
  let scans = 0;
  const written: Record<string, string> = {};
  const write = vi.fn(async (msg: { records: Array<{ recordType: string; data: string }> }) => {
    if (opts.writeFails) throw new Error("tag left the field");
    written[opts.swapTo ?? uid] = msg.records[0]!.data;
  });
  class FakeReader {
    onreading: ((event: Reading) => void) | null = null;
    onreadingerror: (() => void) | null = null;
    write = write;
    async scan() {
      const first = scans++ === 0;
      const serial = first ? uid : (opts.secondUid ?? uid);
      queueMicrotask(() => {
        const url = written[serial.replace(/[^0-9a-z]/gi, "").toUpperCase()] ?? written[serial] ?? "";
        const data = new TextEncoder().encode(url);
        this.onreading?.({ serialNumber: serial, message: { records: url ? [{ recordType: "url", data: new DataView(data.buffer) }] : [] } });
      });
    }
  }
  return { FakeReader, write, written };
}

describe("card web address on the tag", () => {
  it("is this card's page on the wallet's own origin, and nothing else", () => {
    expect(cardRoutingUrl(ID)).toBe(URL);
    expect(cardRoutingUrl(ID.toUpperCase())).toBe(URL);
    expect(() => cardRoutingUrl("https://other.example")).toThrow();
    expect(() => cardRoutingUrl("../wallet")).toThrow();
  });
  it("checks the full normalized ID with the server, writes during that same reading, then verifies the read-back", async () => {
    const { FakeReader, write } = fakeReaders();
    const confirm = vi.fn(async () => true);
    const stages: string[] = [];
    await programCardRouting(ID, confirm, (s) => stages.push(s), FakeReader);
    expect(confirm).toHaveBeenCalledWith("04A1B2C3");
    expect(write).toHaveBeenCalledWith(
      { records: [{ recordType: "url", data: URL }] },
      expect.objectContaining({ overwrite: true }),
    );
    expect(stages).toEqual(["read", "write", "verify"]);
  });
  it("never writes when the owner/card check fails", async () => {
    const { FakeReader, write } = fakeReaders();
    await expect(programCardRouting(ID, async () => false, vi.fn(), FakeReader)).rejects.toThrow("not the linked card");
    expect(write).not.toHaveBeenCalled();
  });
  it("never writes a card with no readable ID", async () => {
    const { FakeReader, write } = fakeReaders("");
    await expect(programCardRouting(ID, async () => true, vi.fn(), FakeReader)).rejects.toThrow("not the linked card");
    expect(write).not.toHaveBeenCalled();
  });
  it("a write that fails is reported as such, with no verification claimed", async () => {
    const { FakeReader } = fakeReaders("04A1B2C3", { writeFails: true });
    const stages: string[] = [];
    await expect(programCardRouting(ID, async () => true, (s) => stages.push(s), FakeReader)).rejects.toThrow("left the field");
    expect(stages).toEqual(["read", "write"]);
  });
  it("a tag swapped in during the write is caught by the read-back and named for what it is", async () => {
    // The write landed on a different tag; the linked card reads back without the URL.
    const { FakeReader } = fakeReaders("04A1B2C3", { swapTo: "04DEAD00" });
    await expect(programCardRouting(ID, async () => true, vi.fn(), FakeReader)).rejects.toThrow("wasn't verified");
    // The other tag is the one read back: a different card, and the warning says the write may have hit it.
    const second = fakeReaders("04A1B2C3", { swapTo: "04DEAD00", secondUid: "04DEAD00" });
    await expect(programCardRouting(ID, async () => true, vi.fn(), second.FakeReader)).rejects.toThrow("different card was read back");
  });
  it("rejects a read-back that carries some other URL", async () => {
    const { FakeReader, written } = fakeReaders();
    const Reader = class extends FakeReader {
      override write = vi.fn(async () => {
        written["04A1B2C3"] = "https://cryptopop.org";
      });
    };
    await expect(programCardRouting(ID, async () => true, vi.fn(), Reader)).rejects.toThrow("wasn't verified");
  });
  it("needs Web NFC", async () => {
    await expect(programCardRouting(ID, async () => true, vi.fn(), undefined)).rejects.toThrow("Android Chrome");
  });
});

describe("cancelling while programming (audit HME-NFC-011)", () => {
  it("a cancel that arrives while the server is being asked stops before anything is written", async () => {
    const { FakeReader, write } = fakeReaders();
    const cancel = new AbortController();
    const confirm = vi.fn(async () => {
      cancel.abort(); // the page is left while the server is answering
      return true;
    });
    await expect(programCardRouting(ID, confirm, vi.fn(), FakeReader, 30_000, cancel.signal)).rejects.toThrow("cancelled");
    expect(write).not.toHaveBeenCalled();
  });
  it("an already-cancelled call does nothing at all", async () => {
    const { FakeReader, write } = fakeReaders();
    const cancel = new AbortController();
    cancel.abort();
    const confirm = vi.fn(async () => true);
    await expect(programCardRouting(ID, confirm, vi.fn(), FakeReader, 30_000, cancel.signal)).rejects.toThrow("cancelled");
    expect(confirm).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });
});
