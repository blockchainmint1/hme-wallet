import bs58check from "bs58check";
import { describe, expect, it } from "vitest";
import {
  decodeWif,
  looksLikeEthereumKey,
  EVM_WALLET_HOST,
  EVM_WALLET_LABEL,
} from "./decode";

const SCALAR = new Uint8Array(32).fill(7);
const TXC_WIF_VERSION = 0xc1;
const BITCOIN_WIF_VERSION = 0x80;

/** A pasted Ethereum key: 64 hex characters, the shape every ETH wallet exports. */
const ETH_KEY = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";
/** The same key with the 0x some wallets add, and with a dropped leading zero byte. */
const ETH_KEY_0X = `0x${ETH_KEY}`;
const ETH_KEY_SHORT = ETH_KEY.slice(1);

function wif(version: number, compressed = true): string {
  const bytes = compressed ? [version, ...SCALAR, 1] : [version, ...SCALAR];
  return bs58check.encode(Buffer.from(bytes));
}

function errorFrom(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error("expected the import to be refused");
}

describe("private key import messages", () => {
  it("sends an Ethereum key to EVM Wallet instead of calling it an invalid WIF", () => {
    const message = errorFrom(() => decodeWif(ETH_KEY));
    expect(message).toContain("Ethereum private key");
    expect(message).toContain(EVM_WALLET_LABEL);
    expect(message).toContain(EVM_WALLET_HOST);
    expect(message).not.toContain("WIF (");
  });

  it("recognises the 0x prefix and a key missing its leading zero byte", () => {
    for (const pasted of [ETH_KEY_0X, ETH_KEY_SHORT, `  ${ETH_KEY}\n`]) {
      expect(looksLikeEthereumKey(pasted)).toBe(true);
      expect(errorFrom(() => decodeWif(pasted))).toContain(EVM_WALLET_HOST);
    }
  });

  it("still imports a real TEXITcoin WIF", () => {
    const decoded = decodeWif(wif(TXC_WIF_VERSION));
    expect(decoded.chain).toBe("txc");
    expect(decoded.compressed).toBe(true);
    expect(decoded.addresses.bip84).toBeTruthy();
  });

  it("refuses a Bitcoin WIF without pointing at EVM Wallet", () => {
    const message = errorFrom(() => decodeWif(wif(BITCOIN_WIF_VERSION)));
    expect(message).toContain("coin we don't support yet");
    expect(message).not.toContain(EVM_WALLET_HOST);
    expect(looksLikeEthereumKey(wif(TXC_WIF_VERSION))).toBe(false);
  });

  it("explains an unrecognisable paste in plain words", () => {
    const message = errorFrom(() => decodeWif("hello"));
    expect(message).toContain("TEXITcoin");
    expect(message).not.toContain("base58check");
    expect(message).not.toContain(EVM_WALLET_HOST);
  });

  it("does not mistake a short or odd hex string for an Ethereum key", () => {
    expect(looksLikeEthereumKey("a".repeat(62))).toBe(false);
    expect(looksLikeEthereumKey("g".repeat(64))).toBe(false);
    expect(looksLikeEthereumKey("")).toBe(false);
  });
});
