/**
 * Desktop Cold Storage: gather TSD in groups (`hm-tsd-gather-batch`).
 * One Vault approval signs several ordinary gather payments. Shown only when the
 * paired Vault advertises the "tsd-gather-batch" capability. Prepares unsigned
 * requests only; every signed payment is checked against its own request before
 * any is sent, and sending stops at the first one that does not go through.
 */
import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { Layers, Loader2 } from "lucide-react";
import { useServerFn } from "@tanstack/react-start";
import { Psbt } from "bitcoinjs-lib";
import { Button } from "@/components/ui/button";
import { CheckAgainButton } from "@/components/wallet/TxcCheckAgain";
import { QrScanButton } from "@/components/wallet/QrScanButton";
import { VaultAnimatedQr } from "@/components/wallet/VaultAnimatedQr";
import { TxidCard } from "@/components/wallet/TxidCard";
import { PartCollector, toParts } from "@/lib/vault-link/qr-parts";
import { chainIo, type VaultUtxo } from "@/lib/vault-link/scan";
import type { VaultPairing } from "@/lib/vault-link/pairing";
import {
  explorerTxUrl,
  getAddressUtxos,
  getFeeEstimates,
  getOutspend,
  TxcBroadcastRejectedError,
} from "@/lib/txc/mempool";
import { recheckTxcAttempt } from "@/lib/txc/broadcast-recheck";
import { finishTxcBroadcast } from "@/lib/txc/broadcast-journal";
import { txcFeeRate } from "@/lib/txc/fees";
import { getTxcTokenBalance, getTxcTokenProperties } from "@/lib/txc/tokens.functions";
import { tsdBalanceUnits, vaultTsdHolder } from "@/lib/vault-link/tsd-send";
import {
  buildTsdGatherPsbt,
  vaultTsdReceiveHolder,
  type TsdGatherIntent,
} from "@/lib/vault-link/tsd-gather";
import { unspentGatherInputs } from "@/lib/vault-link/tsd-gather-queue";
import {
  buildFeeSplitPsbt,
  feeCoinCovers,
  gatherBatchText,
  gatherItemFits,
  planGatherFeeCoins,
  verifyFeeSplitSigned,
  verifyGatherBatchReply,
  type FeeSplitIntent,
  type GatherBatchItem,
} from "@/lib/vault-link/tsd-gather-batch";

const SATS = 100_000_000;
const fmt = (sats: number) => (sats / SATS).toLocaleString(undefined, { maximumFractionDigits: 8 });
type Item = GatherBatchItem & { intent: TsdGatherIntent };
type Stage =
  | { kind: "split"; payload: string; intent: FeeSplitIntent }
  | { kind: "split-sent"; txid: string }
  | { kind: "group"; text: string; items: Item[]; left: number; aside: number[] }
  | { kind: "group-sent"; sent: { index: number; txid: string }[]; held: number; left: number };

function inputKeys(psbtBase64: string): string[] {
  return Psbt.fromBase64(psbtBase64).txInputs.map(
    (i) =>
      `${Array.from(i.hash)
        .reverse()
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")}:${i.index}`,
  );
}

export function VaultTsdGatherGroups({
  pairing,
  rows,
  reserved,
  assertSession,
  disabled,
  onActiveChange,
  onSent,
}: {
  pairing: VaultPairing;
  /** Holders with TSD and a confirmed TXC coin, in address order. */
  rows: { index: number }[];
  /** Coins already committed to a payment in this page; shared with the one-by-one flow. */
  reserved: MutableRefObject<Set<string>>;
  assertSession: () => Promise<void>;
  disabled: boolean;
  onActiveChange: (active: boolean) => void;
  onSent: (index: number, txid: string) => void;
}) {
  const fetchBalance = useServerFn(getTxcTokenBalance);
  const fetchProperties = useServerFn(getTxcTokenProperties);
  const [stage, setStage] = useState<Stage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState<{ txid: string; inputs: string[] } | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const collector = useRef(new PartCollector());
  const processing = useRef(false);
  const [scanProgress, setScanProgress] = useState<{
    have: number;
    total: number;
    received?: number[];
  } | null>(null);
  const [scanComplete, setScanComplete] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);

  const active = !!stage || busy || !!uncertain;
  useEffect(() => {
    onActiveChange(active);
  }, [active, onActiveChange]);

  function resetScan() {
    collector.current = new PartCollector();
    processing.current = false;
    setScanProgress(null);
    setScanComplete(false);
    setScanError(null);
  }
  async function coinsOf(index: number, confirmedOnly = true): Promise<VaultUtxo[]> {
    const a = index === 0 ? vaultTsdHolder(pairing) : vaultTsdReceiveHolder(pairing, index);
    const coins = (await getAddressUtxos(a.address)).filter(
      (c) => !confirmedOnly || c.status.confirmed,
    );
    return unspentGatherInputs(
      coins.map((c) => ({ ...a, txid: c.txid, vout: c.vout, value: c.value })),
      reserved.current,
    );
  }
  async function prevHex(inputs: { txid: string; vout: number }[]) {
    const byTx = new Map<string, string>();
    const out: Record<string, string> = {};
    for (const u of inputs) {
      let hex = byTx.get(u.txid);
      if (!hex) {
        hex = await chainIo("txc").txHex(u.txid);
        byTx.set(u.txid, hex);
      }
      out[`${u.txid}:${u.vout}`] = hex;
    }
    return out;
  }
  async function assertUnspent(keys: string[]) {
    const spent = await Promise.all(
      keys.map((k) => {
        const [txid = "", vout = ""] = k.split(":");
        return getOutspend(txid, Number(vout));
      }),
    );
    if (spent.some((s) => s.spent)) throw new Error("Those TXC coins were already spent.");
  }
  /** Reserve, journal (inside broadcast) and send one verified payment. Throws unless it was accepted. */
  async function send(txid: string, hex: string, keys: string[]) {
    for (const k of keys) reserved.current.add(k);
    setUncertain({ txid, inputs: keys });
    let real: string;
    try {
      real = await chainIo("txc").broadcast(hex);
    } catch (err) {
      if (err instanceof TxcBroadcastRejectedError) {
        // Definite refusal with no such transaction: nothing left, release the coins.
        for (const k of keys) reserved.current.delete(k);
        setUncertain(null);
      }
      throw err;
    }
    if (real !== txid) throw new Error("The sending reply did not match this payment.");
    setUncertain(null);
  }

  async function prepare() {
    if (busy || uncertain || !rows.length) return;
    setBusy(true);
    setError(null);
    try {
      await assertSession();
      const props = await fetchProperties({ data: { propertyIds: [39] } });
      if (props[39]?.divisible !== true)
        throw new Error("Could not verify TSD property #39. Try again when TXC is available.");
      const rate = txcFeeRate(await getFeeEstimates().catch(() => null));
      const addr0 = await coinsOf(0);
      const pending0 = (await coinsOf(0, false)).length > addr0.length;
      const holders: { index: number; inputs: VaultUtxo[] }[] = [];
      for (let i = 0; i < rows.length; i += 5)
        holders.push(
          ...(await Promise.all(
            rows
              .slice(i, i + 5)
              .map(async (r) => ({ index: r.index, inputs: await coinsOf(r.index) })),
          )),
        );
      const plan = planGatherFeeCoins({ holders, addr0, feeRate: rate });
      if (plan.split) {
        if (pending0)
          throw new Error(
            "Address #0 has TXC that is still confirming. Wait for it to confirm, then continue.",
          );
        const built = buildFeeSplitPsbt({
          pairing,
          plan,
          prevTxHex: await prevHex(plan.split.inputs),
        });
        await assertSession();
        resetScan();
        setStage({ kind: "split", payload: built.psbtBase64, intent: built.intent });
        return;
      }
      const free = [...plan.usable];
      const needy = new Set(plan.needy);
      const order = holders.filter((h) => needy.has(h.index) || plan.selfPaying.includes(h.index));
      const items: Item[] = [];
      const aside = [...plan.skipped];
      for (const h of order) {
        const at = needy.has(h.index)
          ? free.findIndex((c) => feeCoinCovers(h.inputs, c, rate))
          : -2;
        if (at === -1) continue;
        const feeCoin = at >= 0 ? free[at] : undefined;
        const feeInputs = feeCoin ? [feeCoin] : [];
        const a = vaultTsdReceiveHolder(pairing, h.index);
        const bal = await fetchBalance({ data: { address: a.address, propertyId: 39 } });
        if (tsdBalanceUnits(bal.balance) === 0n) continue;
        const built = buildTsdGatherPsbt({
          pairing,
          index: h.index,
          balance: bal.balance,
          feeRate: rate,
          holderInputs: h.inputs,
          feeInputs,
          prevTxHex: await prevHex([...h.inputs, ...feeInputs]),
        });
        const next: Item = {
          index: h.index,
          psbtBase64: built.psbtBase64,
          feeSats: built.intent.feeSats,
          intent: built.intent,
        };
        let fits: boolean;
        try {
          fits = gatherItemFits(pairing.fp, items, next);
        } catch {
          aside.push(h.index);
          continue;
        }
        if (!fits) break;
        items.push(next);
        if (at >= 0) free.splice(at, 1);
      }
      if (!items.length)
        throw new Error("No address is ready for a group right now. Use Gather to #0 on each row.");
      await assertSession();
      resetScan();
      setStage({
        kind: "group",
        text: gatherBatchText(
          pairing.fp,
          items.map((i) => i.psbtBase64),
        ),
        items,
        left: order.length - items.length,
        aside,
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function onScanned(code: string) {
    if (processing.current || !stage || (stage.kind !== "split" && stage.kind !== "group")) return;
    let full: string | null;
    try {
      full = collector.current.add(code);
      setScanError(null);
      setScanProgress({ ...collector.current.progress, received: collector.current.receivedParts });
    } catch (e) {
      collector.current = new PartCollector();
      setScanProgress(null);
      setScanComplete(false);
      setScanError(e instanceof Error ? e.message : "Could not read that QR frame.");
      return;
    }
    if (!full) return;
    collector.current = new PartCollector();
    processing.current = true;
    setScanComplete(true);
    setBusy(true);
    setError(null);
    try {
      if (stage.kind === "split") {
        const txid = verifyFeeSplitSigned(full, stage.payload);
        const keys = inputKeys(stage.payload);
        await assertSession();
        await assertUnspent(keys);
        await assertSession();
        await send(txid, full.trim(), keys);
        setStage({ kind: "split-sent", txid });
        return;
      }
      // Every signed payment is checked against its own request before any is sent.
      const signed = verifyGatherBatchReply(full, stage.text, stage.items);
      await assertSession();
      const sent: { index: number; txid: string }[] = [];
      let stopped: string | null = null;
      for (const s of signed) {
        const item = stage.items.find((i) => i.index === s.index);
        try {
          if (!item) throw new Error("The signed group does not match this request.");
          const keys = inputKeys(item.psbtBase64);
          await assertUnspent(keys);
          const bal = await fetchBalance({ data: { address: item.intent.from, propertyId: 39 } });
          if (tsdBalanceUnits(bal.balance) !== tsdBalanceUnits(item.intent.amount))
            throw new Error("The TSD balance on that address changed.");
          await assertSession();
          await send(s.txid, s.hex, keys);
        } catch (e) {
          stopped = `Stopped at address #${s.index}: ${(e as Error).message}`;
          break;
        }
        sent.push({ index: s.index, txid: s.txid });
        onSent(s.index, s.txid);
      }
      const held = signed.length - sent.length;
      if (stopped)
        setError(
          `${stopped} ${held} signed payment${held === 1 ? " was" : "s were"} not sent and will be prepared again.`,
        );
      setStage({ kind: "group-sent", sent, held, left: stage.left + held });
    } catch (e) {
      processing.current = false;
      setScanComplete(false);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function checkAgain() {
    if (!uncertain) return;
    setRechecking(true);
    try {
      const r = await recheckTxcAttempt(uncertain.txid, uncertain.inputs);
      if (r === "unknown") {
        setError("Still can't tell whether this payment went out. Try Check again later.");
        return;
      }
      try {
        finishTxcBroadcast(uncertain.txid);
      } catch {
        /* journal unavailable */
      }
      if (r === "not-sent") for (const k of uncertain.inputs) reserved.current.delete(k);
      setError(
        r === "sent"
          ? "Checked again: that payment was sent. Refresh to see the remaining addresses."
          : "Checked again: that payment was not sent. You can prepare it again.",
      );
      setUncertain(null);
      setStage(null);
    } finally {
      setRechecking(false);
    }
  }

  const scanner = (label: string) => (
    <div className="flex items-center gap-2">
      {!busy && !uncertain && (
        <QrScanButton
          continuous
          onScan={(t) => void onScanned(t)}
          progress={scanProgress}
          complete={scanComplete}
          scanError={scanError}
          onScanStart={() => {
            resetScan();
            setError(null);
          }}
        />
      )}
      <span className="text-xs text-muted-foreground">
        {busy ? "Checking and broadcasting…" : label}
      </span>
      {busy && <Loader2 className="h-4 w-4 animate-spin" />}
    </div>
  );
  const problem = (
    <>
      {uncertain && (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">
            Sending was not confirmed. Check this transaction before trying again.
          </p>
          <TxidCard txid={uncertain.txid} />
          <CheckAgainButton checking={rechecking} onCheck={checkAgain} />
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </>
  );
  const back = (
    <Button
      variant="ghost"
      size="sm"
      disabled={busy || !!uncertain}
      onClick={() => {
        setStage(null);
        setError(null);
      }}
    >
      Back
    </Button>
  );

  if (!stage)
    return (
      <div className="mt-4 space-y-2">
        <Button
          type="button"
          variant="outline"
          disabled={disabled || busy || !!uncertain || rows.length === 0}
          onClick={() => void prepare()}
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Layers className="h-4 w-4" />}
          Consolidate in groups · fewer Vault scans
        </Button>
        <p className="text-xs text-muted-foreground">
          Your Vault approves several addresses at once. If address #0 needs separate fee coins, you
          sign one extra payment first and wait for it to confirm.
        </p>
        {problem}
      </div>
    );

  if (stage.kind === "split") {
    const i = stage.intent;
    return (
      <div className="mt-4 space-y-3">
        <h4 className="font-semibold">Step 1 · Prepare {i.coins} fee coins on address #0</h4>
        <p className="text-sm text-muted-foreground">
          Each address in a group needs its own confirmed fee coin. This payment goes from your
          address #0 back to itself: {i.coins} coins of {fmt(i.coinSats)} TXC
          {i.changeSats > 0 && `, and ${fmt(i.changeSats)} TXC returned as one coin`}. Network fee{" "}
          {fmt(i.feeSats)} TXC. Nothing leaves your Vault.
        </p>
        <p className="break-all font-mono text-xs">{i.address}</p>
        <ol className="list-inside list-decimal space-y-1 text-xs text-muted-foreground">
          <li>
            On your Vault, choose <span className="font-medium text-foreground">TXC</span> and tap
            Scan.
          </li>
          <li>Check every output on the Vault is your own address shown above.</li>
          <li>After signing, scan the Vault's signed QR below.</li>
        </ol>
        <VaultAnimatedQr text={stage.payload} />
        {scanner("Scan the signed transaction from Vault")}
        {problem}
        {back}
      </div>
    );
  }
  if (stage.kind === "split-sent")
    return (
      <div className="mt-4 space-y-3">
        <h4 className="font-semibold">Fee coins sent · waiting for one confirmation</h4>
        <p className="text-sm text-muted-foreground">
          Unconfirmed coins are never used. When this payment has confirmed, press Continue to
          prepare the first group.
        </p>
        <TxidCard txid={stage.txid} />
        {problem}
        <div className="flex gap-2">
          <Button disabled={busy} onClick={() => void prepare()}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            Continue
          </Button>
          {back}
        </div>
      </div>
    );
  if (stage.kind === "group") {
    const frames = toParts(stage.text).length;
    const fee = stage.items.reduce((s, i) => s + i.feeSats, 0);
    return (
      <div className="mt-4 space-y-3">
        <h4 className="font-semibold">
          Gather {stage.items.length} address{stage.items.length === 1 ? "" : "es"} in one Vault
          approval
        </h4>
        <p className="text-sm text-muted-foreground">
          All of it goes to your TXC address #0. Total network fee {fmt(fee)} TXC · {frames} QR part
          {frames === 1 ? "" : "s"}.
          {stage.left > 0 &&
            ` ${stage.left} more address${stage.left === 1 ? "" : "es"} follow in the next group.`}
          {stage.aside.length > 0 &&
            ` Left for one-by-one: ${stage.aside.map((n) => `#${n}`).join(", ")}.`}
        </p>
        <div className="max-h-56 overflow-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-muted-foreground">
              <tr>
                <th className="py-1">From</th>
                <th>TSD</th>
                <th>TXC moved</th>
                <th>Fee</th>
              </tr>
            </thead>
            <tbody>
              {stage.items.map((i) => (
                <tr key={i.index} className="border-t border-border">
                  <td className="py-1">
                    <span className="font-medium">#{i.index}</span>{" "}
                    <span className="font-mono text-xs text-muted-foreground">
                      {i.intent.from.slice(0, 8)}…{i.intent.from.slice(-6)}
                    </span>
                  </td>
                  <td>{i.intent.amount}</td>
                  <td>{fmt(i.intent.txcSats)}</td>
                  <td>{fmt(i.intent.feeSats)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ol className="list-inside list-decimal space-y-1 text-xs text-muted-foreground">
          <li>
            On your Vault, choose <span className="font-medium text-foreground">TXC</span> and tap
            Scan.
          </li>
          <li>Check the Vault's list matches the rows above, then approve once.</li>
          <li>Scan the Vault's signed QR below. Payments are sent one after another.</li>
        </ol>
        <VaultAnimatedQr text={stage.text} />
        {scanner("Scan the signed group from Vault")}
        {problem}
        {back}
      </div>
    );
  }
  return (
    <div className="mt-4 space-y-3" aria-live="polite">
      <h4 className="font-semibold">
        {stage.sent.length} payment{stage.sent.length === 1 ? "" : "s"} sent
        {stage.left > 0 ? ` · ${stage.left} address${stage.left === 1 ? "" : "es"} left` : ""}
      </h4>
      <ul className="space-y-1 text-xs text-muted-foreground">
        {stage.sent.map((s) => (
          <li key={s.txid}>
            Address #{s.index} · sent{" "}
            <a className="underline" href={explorerTxUrl(s.txid)} target="_blank" rel="noreferrer">
              {s.txid.slice(0, 12)}…
            </a>
          </li>
        ))}
      </ul>
      {problem}
      <div className="flex gap-2">
        {stage.left > 0 && (
          <Button disabled={busy || !!uncertain} onClick={() => void prepare()}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            Next group
          </Button>
        )}
        <Button
          variant="outline"
          disabled={busy || !!uncertain}
          onClick={() => {
            setStage(null);
            setError(null);
          }}
        >
          Done
        </Button>
      </div>
    </div>
  );
}
