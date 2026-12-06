import { describe, expect, it } from "vitest";
import { tsdLinkXpubs } from "./tsd-link";

describe("TSD Swap link keys", () => {
  it("sends only TXC and EVM so TSD Swap accepts the body", () => {
    const all = { TXC: "xpubT", EVM: "xpubE", BTC: "zpub", ZCU: "xpubE", LTC: "l", SOL: "s" };
    expect(tsdLinkXpubs(all)).toEqual({ TXC: "xpubT", EVM: "xpubE" });
  });
  it("refuses when a required key is missing", () => {
    expect(() => tsdLinkXpubs({ TXC: "x" })).toThrow();
  });
});
