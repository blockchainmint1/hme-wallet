import { describe, expect, it } from "vitest";
import { rootFromSeed } from "../txc/wallet";
import { deriveVaultAddress } from "./derive";
import { snapshotFromScans } from "./snapshot";
import type { VaultPairing } from "./pairing";
import type { VaultChainScan } from "./scan";
const root = rootFromSeed(new Uint8Array(32).fill(73));
for (const [chain, path] of [["btc", "m/44'/0'/0'"], ["ltc", "m/44'/2'/0'"], ["doge", "m/44'/3'/0'"]] as const) {
  describe(`${chain} Vault display completeness`, () => {
    const pairing: VaultPairing = { v: 1, fp: "12345678", pairedAt: 0, chains: { [chain]: { "44": root.derivePath(path).neutered().toBase58() } } };
    const a = deriveVaultAddress(pairing, chain, 44, 0, 0);
    const scan: VaultChainScan = { chain, purpose: 44, balanceSats: 0, nextReceive: a.address, nextReceiveIndex: 0, utxos: [], used: [], scanned: 40, complete: true };
    it("refuses incomplete scans instead of reporting zero", () => {
      expect(() => snapshotFromScans(pairing, chain, [{ ...scan, complete: false }])).toThrow("incomplete explorer scan");
    });
    it("refuses missing paired branches", () => {
      expect(() => snapshotFromScans(pairing, chain, [])).toThrow("incomplete explorer scan");
    });
    it("accepts a genuinely empty complete scan", () => {
      expect(snapshotFromScans(pairing, chain, [scan]).balanceSats).toBe(0);
    });
  });
}
