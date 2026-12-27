import { readFileSync } from "node:fs";
import { sha256 } from "@noble/hashes/sha2.js";
import { describe, expect, it } from "vitest";
import { TronTxMismatch, verifyUnsignedTronTx, type ExpectedTronCall } from "./verify-unsigned";

// Unsigned TriggerSmartContract built by TronGrid on 2026-10-21 for a
// synthetic request: USDT transfer(0xd1e7…, 1 USDT) from a public address.
// Nothing here was ever signed.
const fx = JSON.parse(
  readFileSync(
    new URL("../security/fixtures/tron-unsigned-trc20-transfer.json", import.meta.url),
    "utf8",
  ),
) as {
  txID: string;
  raw_data_hex: string;
  raw_data: {
    contract: {
      parameter: { value: { owner_address: string; contract_address: string; data: string } };
    }[];
    fee_limit: number;
  };
};
const v = fx.raw_data.contract[0]!.parameter.value;
const expected: ExpectedTronCall = {
  type: "TriggerSmartContract",
  owner: v.owner_address,
  contract: v.contract_address,
  data: v.data,
  callValue: 0n,
  feeLimitSun: BigInt(fx.raw_data.fee_limit),
};
const flip = (hex: string, at: number) =>
  hex.slice(0, at) + (hex[at] === "0" ? "1" : "0") + hex.slice(at + 1);
const blocked = (tx: { txID: string; raw_data_hex: string }, e: ExpectedTronCall, why: RegExp) =>
  expect(() => verifyUnsignedTronTx(tx, e)).toThrow(
    expect.objectContaining({ name: "TronTxMismatch", message: expect.stringMatching(why) }),
  );

describe("Tron unsigned-transaction verification", () => {
  it("accepts the node-built transaction that matches the request", () => {
    expect(() => verifyUnsignedTronTx(fx, expected)).not.toThrow();
  });
  it("refuses a txID that is not the hash of the body (node returned a different tx to sign)", () => {
    blocked({ ...fx, txID: flip(fx.txID, 10) }, expected, /txID does not match/);
  });
  it("refuses a body whose data was altered even though the node recomputed txID", () => {
    // Simulate a hostile node: flip a byte in the calldata region and give the matching hash.
    const i = fx.raw_data_hex.indexOf(v.data);
    const raw = flip(fx.raw_data_hex, i + 20);
    const txID = Buffer.from(sha256(Buffer.from(raw, "hex"))).toString("hex");
    blocked({ txID, raw_data_hex: raw }, expected, /call data differs/);
  });
  it("binds owner, contract, data, call value and fee limit", () => {
    blocked(fx, { ...expected, owner: "TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7" }, /owner differs/);
    blocked(
      fx,
      { ...expected, contract: "TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8" },
      /contract address differs/,
    );
    blocked(fx, { ...expected, data: v.data.slice(0, -2) + "00" }, /call data differs/);
    blocked(fx, { ...expected, callValue: 1n }, /call value/);
    blocked(fx, { ...expected, feeLimitSun: 1_000_000n }, /fee limit/);
  });
  it("refuses a different contract type", () => {
    blocked(
      fx,
      { type: "TransferContract", owner: v.owner_address, to: v.contract_address, amountSun: 1n },
      /contract type/,
    );
  });
  it("throws TronTxMismatch, not a generic error", () => {
    try {
      verifyUnsignedTronTx({ txID: "00", raw_data_hex: "zz" }, expected);
    } catch (e) {
      expect(e).toBeInstanceOf(TronTxMismatch);
    }
  });
});

// ---- HME-CORE-009: strict protobuf reading ----
// A tiny encoder so hostile layouts can be built from scratch.
const varint = (n: bigint): number[] => {
  const out: number[] = [];
  let v = n;
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return out;
};
const vField = (num: number, n: bigint) => [...varint(BigInt(num << 3)), ...varint(n)];
const bField = (num: number, bytes: Uint8Array | number[]) => [...varint(BigInt((num << 3) | 2)), ...varint(BigInt(bytes.length)), ...bytes];
const utf8 = (s: string) => Array.from(new TextEncoder().encode(s));
const hex = (h: string) => Array.from(Buffer.from(h, "hex"));
const OWNER = "41" + "11".repeat(20);
const TO = "41" + "22".repeat(20);
const ATTACKER = "41" + "33".repeat(20);

function transferTx(transferFields: number[], topExtra: number[] = [], contractExtra: number[] = []) {
  const anyMsg = [...bField(1, utf8("type.googleapis.com/protocol.TransferContract")), ...bField(2, transferFields)];
  const contract = [...vField(1, 1n), ...bField(2, anyMsg), ...contractExtra];
  const top = [...bField(1, [0x25, 0x04]), ...bField(4, hex("9d7c42e368602c87")), ...vField(8, 1_700_000_000_000n), ...bField(11, contract), ...vField(14, 1_699_999_000_000n), ...topExtra];
  const raw = new Uint8Array(top);
  return { txID: Buffer.from(sha256(raw)).toString("hex"), raw_data_hex: Buffer.from(raw).toString("hex") };
}
const want: ExpectedTronCall = { type: "TransferContract", owner: OWNER, to: TO, amountSun: 5_000_000n };
const honest = [...bField(1, hex(OWNER)), ...bField(2, hex(TO)), ...vField(3, 5_000_000n)];

describe("strict Tron protobuf reading", () => {
  it("accepts a well-formed transfer", () => {
    expect(() => verifyUnsignedTronTx(transferTx(honest), want)).not.toThrow();
  });
  it("refuses a duplicated recipient even when the first copy matches (readers keep the last)", () => {
    const dup = [...honest, ...bField(2, hex(ATTACKER))];
    blocked(transferTx(dup), want, /repeats field 2/);
  });
  it("refuses a duplicated amount, owner, or contract parameter", () => {
    blocked(transferTx([...honest, ...vField(3, 1n)]), want, /repeats field 3/);
    blocked(transferTx([...bField(1, hex(ATTACKER)), ...honest]), want, /repeats field 1/);
    const anyMsg = [...bField(1, utf8("type.googleapis.com/protocol.TransferContract")), ...bField(2, honest)];
    blocked(transferTx(honest, [], bField(2, anyMsg)), want, /repeats field 2/);
  });
  it("refuses fields the message does not define, at every level", () => {
    blocked(transferTx([...honest, ...vField(7, 1n)]), want, /unexpected field 7/);
    blocked(transferTx(honest, bField(10, utf8("memo"))), want, /unexpected field 10/);
    blocked(transferTx(honest, [], bField(4, utf8("TransferContract"))), want, /unexpected field 4/);
  });
  it("refuses wrong wire types and short addresses", () => {
    blocked(transferTx([...bField(1, hex(OWNER)), ...bField(2, hex(TO)), ...bField(3, [1, 2])]), want, /wrong wire type/);
    blocked(transferTx([...bField(1, hex(OWNER.slice(0, 20))), ...bField(2, hex(TO)), ...vField(3, 5_000_000n)]), want, /length 10/);
  });
  it("refuses a second contract and a transaction with no expiration", () => {
    const anyMsg = [...bField(1, utf8("type.googleapis.com/protocol.TransferContract")), ...bField(2, honest)];
    blocked(transferTx(honest, bField(11, [...vField(1, 1n), ...bField(2, anyMsg)])), want, /carries 2 contracts/);
    const top = [...bField(1, [0x25, 0x04]), ...bField(4, hex("9d7c42e368602c87")), ...bField(11, [...vField(1, 1n), ...bField(2, anyMsg)])];
    const raw = new Uint8Array(top);
    blocked({ txID: Buffer.from(sha256(raw)).toString("hex"), raw_data_hex: Buffer.from(raw).toString("hex") }, want, /no expiration/);
  });
});
