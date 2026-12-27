import { describe, expect, it, vi } from "vitest";
import { cardRoutingUrl, programCardRouting } from "./nfc-routing";

const ID = "11111111-2222-4333-8444-555555555555";
const URL = `https://mobile.honest.money/wallet/cards/${ID}`;

function fakeReaders(uid = "04:A1:B2:C3", verifiedUrl = URL, secondUid = uid) {
  let scans = 0;
  const write = vi.fn(async () => undefined);
  class FakeReader {
    onreading:
      | ((event: {
          serialNumber?: string;
          message: { records: Array<{ recordType: string; data: DataView }> };
        }) => void)
      | null = null;
    onreadingerror: (() => void) | null = null;
    write = write;
    async scan() {
      const first = scans++ === 0;
      queueMicrotask(() => {
        const data = new TextEncoder().encode(verifiedUrl);
        this.onreading?.({
          serialNumber: first ? uid : secondUid,
          message: { records: [{ recordType: "url", data: new DataView(data.buffer) }] },
        });
      });
    }
  }
  return { FakeReader, write };
}

describe("card web address on the tag", () => {
  it("is this card's page on the wallet's own origin, and nothing else", () => {
    expect(cardRoutingUrl(ID)).toBe(URL);
    expect(cardRoutingUrl(ID.toUpperCase())).toBe(URL);
    expect(() => cardRoutingUrl("https://other.example")).toThrow();
    expect(() => cardRoutingUrl("../wallet")).toThrow();
  });
  it("checks the full normalized ID with the server before writing, then verifies the read-back", async () => {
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
    await expect(programCardRouting(ID, async () => false, vi.fn(), FakeReader)).rejects.toThrow(
      "not the linked card",
    );
    expect(write).not.toHaveBeenCalled();
  });
  it("never writes a card with no readable ID", async () => {
    const { FakeReader, write } = fakeReaders("");
    await expect(programCardRouting(ID, async () => true, vi.fn(), FakeReader)).rejects.toThrow(
      "not the linked card",
    );
    expect(write).not.toHaveBeenCalled();
  });
  it("rejects a read-back URL that is not this card's", async () => {
    const { FakeReader } = fakeReaders("04A1B2C3", "https://cryptopop.org");
    await expect(programCardRouting(ID, async () => true, vi.fn(), FakeReader)).rejects.toThrow(
      "wasn't verified",
    );
  });
  it("rejects a different card on verification", async () => {
    const { FakeReader } = fakeReaders("04A1B2C3", URL, "04DEAD00");
    await expect(programCardRouting(ID, async () => true, vi.fn(), FakeReader)).rejects.toThrow(
      "wasn't verified",
    );
  });
  it("needs Web NFC", async () => {
    await expect(programCardRouting(ID, async () => true, vi.fn(), undefined)).rejects.toThrow(
      "Android Chrome",
    );
  });
});
