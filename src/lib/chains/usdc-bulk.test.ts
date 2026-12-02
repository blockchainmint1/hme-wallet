import { describe, expect, it } from "vitest";
import { DISPERSE_ADDRESS } from "@/lib/vault-link/evm-roundup";
import {
  approveCalldata,
  assertDisperseTokenRequest,
  assertUsdcApproveRequest,
  batchUsdcRows,
  disperseTokenCalldata,
  parseUsdcCsv,
  usdcContract,
} from "./usdc-bulk";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";

describe("USDC send to many", () => {
  it("parses rows with 6-decimal amounts and skips a header", () => {
    const { rows, errors } = parseUsdcCsv(`address,amount\n${A},1.5\n${B},0.000001`, null);
    expect(errors).toEqual([]);
    expect(rows.map((r) => r.amount)).toEqual([1_500_000n, 1n]);
  });
  it("refuses duplicates, own address, zero, too many decimals and contract addresses", () => {
    const { errors } = parseUsdcCsv(
      `${A},1\n${A},2\n${B},1\n${A.replace("1111", "3333")},0\n${A.replace("1111", "4444")},1.0000001\n${DISPERSE_ADDRESS},1`,
      B as `0x${string}`,
    );
    expect(errors.length).toBe(5);
  });
  it("refuses more than 100 recipients", () => {
    const lines = Array.from(
      { length: 101 },
      (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")},1`,
    ).join("\n");
    expect(parseUsdcCsv(lines, null).errors.at(-1)).toMatch(/At most 100/);
  });
  it("splits into batches of 50", () => {
    const lines = Array.from(
      { length: 75 },
      (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")},1`,
    ).join("\n");
    const b = batchUsdcRows(parseUsdcCsv(lines, null).rows);
    expect(b.map((x) => x.recipients.length)).toEqual([50, 25]);
    expect(b[0]!.total).toBe(50_000_000n);
  });
  it("signs only the exact reviewed disperse call", () => {
    const [batch] = batchUsdcRows(parseUsdcCsv(`${A},1`, null).rows);
    const data = disperseTokenCalldata("base", batch!);
    expect(() =>
      assertDisperseTokenRequest("base", batch!, {
        to: DISPERSE_ADDRESS,
        data,
        value: 0n,
        chainId: 8453,
      }),
    ).not.toThrow();
    expect(() => assertDisperseTokenRequest("base", batch!, { to: B, data, value: 0n })).toThrow();
    expect(() =>
      assertDisperseTokenRequest("base", batch!, { to: DISPERSE_ADDRESS, data, value: 1n }),
    ).toThrow();
    expect(() =>
      assertDisperseTokenRequest("base", batch!, {
        to: DISPERSE_ADDRESS,
        data: disperseTokenCalldata("eth", batch!),
      }),
    ).toThrow();
    expect(() =>
      assertDisperseTokenRequest("base", batch!, { to: DISPERSE_ADDRESS, data, chainId: 1 }),
    ).toThrow();
  });
  it("approves only the exact amount to Disperse on canonical USDC", () => {
    expect(() =>
      assertUsdcApproveRequest("eth", 5n, { to: usdcContract("eth"), data: approveCalldata(5n) }),
    ).not.toThrow();
    expect(() =>
      assertUsdcApproveRequest("eth", 5n, { to: usdcContract("eth"), data: approveCalldata(6n) }),
    ).toThrow();
    expect(() =>
      assertUsdcApproveRequest("eth", 5n, { to: usdcContract("base"), data: approveCalldata(5n) }),
    ).toThrow();
  });
});
