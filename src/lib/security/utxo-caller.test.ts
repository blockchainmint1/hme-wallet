import { describe, expect, it } from "vitest";
import { isAllowedUtxoCaller } from "./utxo-caller";
function request(headers: Record<string, string>) {
  return new Request("https://mobile.honest.money/api/utxo/btc/address/test", {
    headers: { host: "mobile.honest.money", ...headers },
  });
}
describe("UTXO caller evidence without referrers", () => {
  it("accepts browser same-origin fetches with neither Origin nor Referer", () => {
    expect(isAllowedUtxoCaller(request({ "sec-fetch-site": "same-origin" }))).toBe(true);
  });
  it.each(["same-site", "cross-site", "none", "", "Same-Origin"])(
    "does not trust fetch-site %s alone",
    (site) => {
      expect(isAllowedUtxoCaller(request({ "sec-fetch-site": site }))).toBe(false);
    },
  );
  it("refuses missing evidence and foreign origins or referrers", () => {
    const cases: Record<string, string>[] = [
      {},
      { origin: "https://foreign.invalid" },
      { referer: "https://foreign.invalid/wallet" },
      { origin: "null" },
    ];
    for (const headers of cases) {
      expect(isAllowedUtxoCaller(request(headers))).toBe(false);
    }
  });
  it.each([
    "https://mobile.honest.money",
    "capacitor://localhost",
    "ionic://localhost",
    "https://localhost",
    "chrome-extension://example",
  ])("preserves existing shell origin %s", (origin) => {
    expect(isAllowedUtxoCaller(request({ origin }))).toBe(true);
  });
  it("preserves same-host referrers", () => {
    expect(isAllowedUtxoCaller(request({ referer: "https://mobile.honest.money/wallet" }))).toBe(
      true,
    );
  });
});
