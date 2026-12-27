/**
 * Build UNSIGNED PSBTs for Vault to sign (BIP-174).
 *
 * Follows Vault's acceptance rules (docs/offline-signing-handoff.md):
 *  - every input carries bip32Derivation { masterFingerprint, path, pubkey }
 *  - legacy (44) inputs carry the full nonWitnessUtxo; segwit (49/84) carry
 *    witnessUtxo, and 49 adds its redeemScript
 *  - change output carries bip32Derivation so Vault doesn't show it as a payment
 *  - SIGHASH_ALL only, no multisig / taproot
 *
 * We never sign here — the PSBT goes to the Vault device by QR and comes back
 * as signed raw transaction hex.
 */
import { payments, Psbt, Transaction } from "bitcoinjs-lib";
import { scriptFor, verifyInputs, type InputScript } from "@/lib/utxo/input-check";
import { deriveVaultAddress, VAULT_CHAIN_META } from "./derive";
import type { VaultPairing, VaultUtxoChain } from "./pairing";
import type { VaultChainScan, VaultUtxo } from "./scan";

/** Historical activity, not currently held coins, determines the next change address. */
export function nextVaultChangeIndex(scan: Pick<VaultChainScan, "used">): number {
  return scan.used.reduce((next, address) => address.change === 1 ? Math.max(next, address.index + 1) : next, 0);
}

/** The fee a PSBT's inputs and outputs imply, from the input records the PSBT itself carries. */
export function psbtFeeSats(psbt: Psbt): bigint {
  let inSum = 0n;
  psbt.data.inputs.forEach((data, i) => {
    const ref = psbt.txInputs[i]!;
    if (data.witnessUtxo) inSum += BigInt(data.witnessUtxo.value);
    else if (data.nonWitnessUtxo) {
      const prev = Transaction.fromBuffer(Buffer.from(data.nonWitnessUtxo));
      const txid = Array.from(ref.hash).reverse().map((b) => b.toString(16).padStart(2, "0")).join("");
      if (prev.getId() !== txid) throw new Error("A coin's previous transaction does not match its id.");
      const o = prev.outs[ref.index];
      if (!o) throw new Error("A coin's output was not found in its previous transaction.");
      inSum += BigInt(o.value);
    } else throw new Error("A coin has no value record.");
  });
  const outSum = psbt.txOutputs.reduce((s, o) => s + BigInt(o.value), 0n);
  return inSum - outSum;
}

/**
 * Freeze all non-signature transaction fields to the reviewed unsigned PSBT,
 * and when the planned fee is given, require the authenticated input values
 * minus the outputs to equal it.
 */
export function verifySignedAgainstPsbt(hex: string, psbtBase64: string, context = "payment", expectedFeeSats?: number): string {
  const tx = Transaction.fromHex(hex.trim());
  const psbt = Psbt.fromBase64(psbtBase64);
  if (expectedFeeSats !== undefined && psbtFeeSats(psbt) !== BigInt(expectedFeeSats))
    throw new Error(`The ${context}'s network fee is not the fee that was planned. Nothing was broadcast.`);
  const bytesEqual = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
  const inputs = psbt.txInputs;
  const outputs = psbt.txOutputs;
  if (tx.version !== psbt.version || tx.locktime !== psbt.locktime || tx.ins.length !== inputs.length || tx.outs.length !== outputs.length ||
      tx.ins.some((input, n) => {
        const expected = inputs[n];
        return !expected || !bytesEqual(input.hash, expected.hash) || input.index !== expected.index || input.sequence !== expected.sequence || (!input.script.length && !input.witness.length);
      }) ||
      tx.outs.some((output, n) => {
        const expected = outputs[n];
        return !expected || output.value !== expected.value || !bytesEqual(output.script, expected.script);
      })) {
    throw new Error(`The signed transaction does not match this ${context}. Nothing was broadcast.`);
  }
  return tx.getId();
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (clean.length % 2 !== 0) throw new Error("Invalid hex string");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    const b = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(b)) throw new Error("Invalid hex string");
    out[i] = b;
  }
  return out;
}

function fpBytes(fp: string): Uint8Array {
  return hexToBytes(fp);
}

export interface VaultPsbtRequest {
  pairing: VaultPairing;
  chain: VaultUtxoChain;
  /** Selected UTXOs (must cover outputs + fee). */
  inputs: VaultUtxo[];
  /** Full previous-tx hex for every legacy (purpose 44) input, keyed `${txid}:${vout}`. */
  prevTxHex: Record<string, string>;
  outputs: { address: string; valueSats: number }[];
  feeSats: number;
  /** Change goes to the next unused change address of the primary purpose. */
  changePurpose: 44 | 49 | 84;
  changeIndex: number;
  /** TXC dust rule is 10,000 sat; other chains use the Bitcoin-standard 546. */
  dustSats?: number;
  /** Optional OP_RETURN payload (Omni token sends on TXC/ISK). Placed first. */
  opReturnData?: Uint8Array;
}

export interface BuiltVaultPsbt {
  psbtBase64: string;
  feeSats: number;
  changeSats: number;
  changeAddress?: string;
}

/** Avoid dependency browser encoders spreading a whole transaction onto the call stack. */
export function vaultBytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let start = 0; start < bytes.length; start += 8192) {
    let chunk = "";
    const end = Math.min(start + 8192, bytes.length);
    for (let i = start; i < end; i++) chunk += String.fromCharCode(bytes[i]);
    chunks.push(chunk);
  }
  return btoa(chunks.join(""));
}

export function buildVaultPsbt(req: VaultPsbtRequest): BuiltVaultPsbt {
  const meta = VAULT_CHAIN_META[req.chain];
  const dust = req.dustSats ?? (req.chain === "txc" || req.chain === "isk" ? 10_000 : 546);
  const fp = fpBytes(req.pairing.fp);
  // Every coin is checked against the script its paired key derives and, for
  // legacy coins, the raw previous transaction's value, before the PSBT the
  // Vault will sign is built.
  verifyInputs(
    req.inputs.map((u) => {
      const derived = deriveVaultAddress(req.pairing, req.chain, u.purpose, u.change, u.index);
      const kind: InputScript = u.purpose === 84 ? "p2wpkh" : u.purpose === 49 ? "p2sh-p2wpkh" : "p2pkh";
      const script = scriptFor(kind, derived.pubkey, meta.network);
      return {
        ...u,
        kind,
        script,
        nonWitnessUtxoHex: req.prevTxHex[`${u.txid}:${u.vout}`],
        witnessScriptHex: kind === "p2pkh" ? undefined : Array.from(script, (b) => b.toString(16).padStart(2, "0")).join(""),
      };
    }),
    (u) => ({ kind: u.kind, script: u.script }),
  );

  const totalIn = req.inputs.reduce((s, u) => s + u.value, 0);
  const totalOut = req.outputs.reduce((s, o) => s + o.valueSats, 0);
  let feeSats = req.feeSats;
  let changeSats = totalIn - totalOut - feeSats;
  if (changeSats < 0) throw new Error("Not enough funds in the selected coins for amount + fee.");
  if (changeSats > 0 && changeSats < dust) {
    feeSats += changeSats;
    changeSats = 0;
  }
  for (const o of req.outputs) {
    if (o.valueSats < dust) throw new Error(`Output of ${o.valueSats} sat is below the dust threshold (${dust}).`);
  }

  const psbt = new Psbt({ network: meta.network, maximumFeeRate: 10_000_000 });

  for (const u of req.inputs) {
    const input: Parameters<typeof psbt.addInput>[0] = {
      hash: u.txid,
      index: u.vout,
      bip32Derivation: [
        {
          masterFingerprint: fp as unknown as Buffer,
          path: u.path,
          pubkey: u.pubkey as unknown as Buffer,
        },
      ],
    };
    if (u.purpose === 84) {
      const derived = deriveVaultAddress(req.pairing, req.chain, 84, u.change, u.index);
      const p = payments.p2wpkh({ pubkey: derived.pubkey, network: meta.network });
      if (!p.output) throw new Error("Failed to build witness script");
      input.witnessUtxo = { script: p.output, value: BigInt(u.value) };
    } else if (u.purpose === 49) {
      const derived = deriveVaultAddress(req.pairing, req.chain, 49, u.change, u.index);
      const inner = payments.p2wpkh({ pubkey: derived.pubkey, network: meta.network });
      const outer = payments.p2sh({ redeem: inner, network: meta.network });
      if (!inner.output || !outer.output) throw new Error("Failed to build wrapped-segwit script");
      input.witnessUtxo = { script: outer.output, value: BigInt(u.value) };
      input.redeemScript = inner.output;
    } else {
      const hex = req.prevTxHex[`${u.txid}:${u.vout}`];
      if (!hex) throw new Error("Missing previous transaction for a legacy input.");
      input.nonWitnessUtxo = hexToBytes(hex);
    }
    psbt.addInput(input);
  }

  if (req.opReturnData) {
    const embed = payments.embed({ data: [req.opReturnData as unknown as Buffer] });
    if (!embed.output) throw new Error("Failed to build OP_RETURN output");
    psbt.addOutput({ script: embed.output, value: 0n });
  }
  for (const o of req.outputs) psbt.addOutput({ address: o.address, value: BigInt(o.valueSats) });

  let changeAddress: string | undefined;
  if (changeSats > 0) {
    const change = deriveVaultAddress(req.pairing, req.chain, req.changePurpose, 1, req.changeIndex);
    changeAddress = change.address;
    psbt.addOutput({
      address: change.address,
      value: BigInt(changeSats),
      bip32Derivation: [
        {
          masterFingerprint: fp as unknown as Buffer,
          path: change.path,
          pubkey: change.pubkey as unknown as Buffer,
        },
      ],
    });
  }

  return { psbtBase64: vaultBytesToBase64(psbt.toBuffer()), feeSats, changeSats, changeAddress };
}

/**
 * Verify a signed transaction hex returned by Vault: it must parse, and its
 * outputs must include every payment we asked for (address + value).
 * This is a readable secondary assertion, not sufficient broadcast authorization:
 * callers must first run verifySignedAgainstPsbt against the frozen request.
 */
export function verifySignedTx(
  hex: string,
  chain: VaultUtxoChain,
  expectedOutputs: { address: string; valueSats: number }[],
): { txid: string } {
  const clean = hex.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(clean) || clean.length < 20) {
    throw new Error("That QR code didn't contain a signed transaction.");
  }
  const tx = Transaction.fromHex(clean);
  const meta = VAULT_CHAIN_META[chain];
  const seen = tx.outs.map((o) => ({
    address: (() => {
      try {
        return payments.p2pkh({ output: o.script, network: meta.network }).address;
      } catch {
        try {
          return payments.p2sh({ output: o.script, network: meta.network }).address;
        } catch {
          try {
            return payments.p2wpkh({ output: o.script, network: meta.network }).address;
          } catch {
            return undefined;
          }
        }
      }
    })(),
    value: Number(o.value),
  }));
  for (const want of expectedOutputs) {
    const hit = seen.find((s) => s.address === want.address && s.value === want.valueSats);
    if (!hit) {
      throw new Error("The signed transaction doesn't match what you asked for. Nothing was broadcast.");
    }
  }
  return { txid: tx.getId() };
}
