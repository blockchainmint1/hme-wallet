/**
 * Verify an unsigned Tron transaction BEFORE signing its txID.
 *
 * Why: `signTxId` signs whatever `txID` TronGrid (through our /api/tron
 * proxy) returned. The wallet never looked inside. A hostile or compromised
 * node/proxy could return a txID for a different transaction — e.g.
 * `transfer(attacker, balance)` — and the wallet would sign it. This module
 * recomputes the txID from `raw_data_hex`, decodes the protobuf, and checks
 * that the single contract inside is exactly the call the wallet asked for.
 *
 * The decoder is strict (HME-CORE-009): a singular field that appears twice,
 * a field the message does not define, or a field with the wrong wire type
 * is a refusal. Protobuf readers keep the LAST occurrence of a repeated
 * singular field, so a lenient "first match" check could approve bytes the
 * network reads differently.
 *
 * Protobuf layout (protocol/core/Tron.proto):
 *   Transaction.raw: 1 ref_block_bytes, 2 ref_block_num, 3 ref_block_hash?,
 *     4 ref_block_hash, 8 expiration, 9 auths, 10 data, 11 contract (repeated),
 *     12 scripts, 14 timestamp, 18 fee_limit
 *   Transaction.Contract: 1 type (enum), 2 parameter (google.protobuf.Any),
 *     3 provider, 4 ContractName, 5 Permission_id
 *   Any: 1 type_url, 2 value
 *   TransferContract (type 1): 1 owner_address, 2 to_address, 3 amount
 *   TriggerSmartContract (type 31): 1 owner_address, 2 contract_address,
 *     3 call_value, 4 data, 5 call_token_value, 6 token_id
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, toHexAddress } from "./address";

type Field = { num: number; wire: number; value: bigint | Uint8Array };

function readVarint(buf: Uint8Array, pos: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    if (pos >= buf.length) throw new Error("truncated varint");
    const b = buf[pos++]!;
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [result, pos];
    shift += 7n;
    if (shift > 70n) throw new Error("varint too long");
  }
}

/** Minimal protobuf wire decoder (varint + length-delimited only, which is all Tron uses here). */
export function decodeFields(buf: Uint8Array): Field[] {
  const out: Field[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    const num = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (num === 0) throw new Error("invalid field number");
    pos = p1;
    if (wire === 0) {
      const [v, p2] = readVarint(buf, pos);
      out.push({ num, wire, value: v });
      pos = p2;
    } else if (wire === 2) {
      const [len, p2] = readVarint(buf, pos);
      const end = p2 + Number(len);
      if (end > buf.length) throw new Error("truncated field");
      out.push({ num, wire, value: buf.slice(p2, end) });
      pos = end;
    } else {
      throw new Error(`unsupported wire type ${wire}`);
    }
  }
  return out;
}

export type ExpectedTronCall =
  | { type: "TransferContract"; owner: string; to: string; amountSun: bigint }
  | {
      type: "TriggerSmartContract";
      owner: string;
      contract: string;
      data: string;
      callValue: bigint;
      feeLimitSun: bigint;
    };

export class TronTxMismatch extends Error {
  constructor(message: string) {
    super(`Refusing to sign: ${message}`);
    this.name = "TronTxMismatch";
  }
}
const fail = (m: string): never => {
  throw new TronTxMismatch(m);
};

/**
 * A strictly-read message: every field number must be in `allowed`, and
 * every number not in `repeated` may appear at most once.
 */
class Message {
  private readonly byNum = new Map<number, Field[]>();
  constructor(buf: Uint8Array, private readonly name: string, allowed: number[], repeated: number[] = []) {
    let fields: Field[];
    try {
      fields = decodeFields(buf);
    } catch (e) {
      return fail(`${name} is malformed (${(e as Error).message})`);
    }
    for (const f of fields) {
      if (!allowed.includes(f.num)) fail(`${name} has unexpected field ${f.num}`);
      const list = this.byNum.get(f.num) ?? [];
      if (list.length && !repeated.includes(f.num)) fail(`${name} repeats field ${f.num}`);
      list.push(f);
      this.byNum.set(f.num, list);
    }
  }
  has(num: number): boolean {
    return this.byNum.has(num);
  }
  all(num: number): Field[] {
    return this.byNum.get(num) ?? [];
  }
  /** Length-delimited field or empty bytes when absent. */
  bytes(num: number): Uint8Array {
    const f = this.byNum.get(num)?.[0];
    if (!f) return new Uint8Array();
    if (!(f.value instanceof Uint8Array)) return fail(`${this.name} field ${num} has the wrong wire type`);
    return f.value;
  }
  /** Varint field or 0 when absent. */
  int(num: number): bigint {
    const f = this.byNum.get(num)?.[0];
    if (!f) return 0n;
    if (typeof f.value !== "bigint") return fail(`${this.name} field ${num} has the wrong wire type`);
    return f.value;
  }
}

const CONTRACT_TYPE = { TransferContract: 1n, TriggerSmartContract: 31n } as const;

/**
 * Throws TronTxMismatch unless `tx` is exactly the single call described by
 * `expected`. Addresses may be given in T… or 41… form.
 */
export function verifyUnsignedTronTx(
  tx: { txID: string; raw_data_hex: string },
  expected: ExpectedTronCall,
): void {
  if (!/^[0-9a-fA-F]{64}$/.test(tx.txID) || !/^([0-9a-fA-F]{2})+$/.test(tx.raw_data_hex))
    fail("malformed transaction");
  const raw = hexToBytes(tx.raw_data_hex);
  if (bytesToHex(sha256(raw)) !== tx.txID.toLowerCase())
    fail("txID does not match the transaction body");

  // Only the fields a node-built transfer carries. Scripts, auths and data are refused.
  const top = new Message(raw, "transaction", [1, 4, 8, 11, 14, 18], [11]);
  const contracts = top.all(11);
  if (contracts.length !== 1) fail(`transaction carries ${contracts.length} contracts, expected 1`);
  if (!top.has(8)) fail("transaction has no expiration");
  if (!top.has(1) || !top.has(4)) fail("transaction has no block reference");
  if (!(contracts[0]!.value instanceof Uint8Array)) fail("contract has the wrong wire type");

  const c = new Message(contracts[0]!.value as Uint8Array, "contract", [1, 2, 5]);
  const type = c.int(1);
  if (type !== CONTRACT_TYPE[expected.type]) fail(`contract type ${type} is not ${expected.type}`);
  if (c.int(5) !== 0n) fail("non-default permission id");
  if (!c.has(2)) fail("missing parameter");
  const any = new Message(c.bytes(2), "parameter", [1, 2]);
  const typeUrl = new TextDecoder().decode(any.bytes(1));
  if (typeUrl !== `type.googleapis.com/protocol.${expected.type}`)
    fail(`parameter type ${typeUrl} is not ${expected.type}`);
  if (!any.has(2)) fail("missing parameter value");

  const normAddr = (a: string) =>
    (a.startsWith("T") ? toHexAddress(a) : a.replace(/^0x/, "")).toLowerCase();
  const addrOf = (m: Message, num: number) => {
    const b = m.bytes(num);
    if (b.length !== 21) fail(`address field ${num} has length ${b.length}`);
    return bytesToHex(b).toLowerCase();
  };

  if (expected.type === "TransferContract") {
    const p = new Message(any.bytes(2), "transfer", [1, 2, 3]);
    if (addrOf(p, 1) !== normAddr(expected.owner)) fail("owner differs from this wallet");
    if (addrOf(p, 2) !== normAddr(expected.to)) fail("recipient differs");
    if (p.int(3) !== expected.amountSun) fail("amount differs");
    return;
  }

  const p = new Message(any.bytes(2), "contract call", [1, 2, 3, 4, 5, 6]);
  if (addrOf(p, 1) !== normAddr(expected.owner)) fail("owner differs from this wallet");
  if (addrOf(p, 2) !== normAddr(expected.contract)) fail("contract address differs");
  const data = bytesToHex(p.bytes(4)).toLowerCase();
  if (data !== expected.data.replace(/^0x/, "").toLowerCase()) fail("call data differs");
  if (p.int(3) !== expected.callValue) fail("call value (TRX) differs");
  if (p.int(5) !== 0n || p.int(6) !== 0n) fail("unexpected TRC-10 value");
  const feeLimit = top.int(18);
  if (feeLimit > expected.feeLimitSun)
    fail(`fee limit ${feeLimit} exceeds the ${expected.feeLimitSun} requested`);
}
