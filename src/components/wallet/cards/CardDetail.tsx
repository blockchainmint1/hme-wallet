/**
 * One tap card: balances, on/off, PIN, Telegram limits and approvers, loading
 * it from the main wallet, its web address for the tag, Move back, and
 * Lost/Remove with the confirmation flow from src/lib/card/card-removal.ts.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, Check, Copy, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { QrCode } from "@/components/wallet/QrCode";
import { copyToClipboard } from "@/lib/clipboard";
import { cardPocketPath, signEnvelope } from "@/lib/card/client";
import { cardLockKey, exclusively } from "@/lib/card/exclusive";
import { approveCardAction, CHANGE_NOT_APPROVED, PAYMENT_NOT_APPROVED } from "@/lib/card/approval";
import { AlertTriangle } from "lucide-react";
import { planFunding, sendFunding } from "@/lib/card/fund";
import { cardProgrammingAvailable, cardRoutingUrl, programCardRouting } from "@/lib/native/nfc-routing";
import {
  beginRemoval,
  continueEmptying,
  forceRemove,
  keepCard,
  moveBack,
  reconcile,
  received,
  removedText,
  type Outcome,
  type PocketCard,
  type RemovalDeps,
} from "@/lib/card/card-removal";
import { formatTokenAmount, parseTokenAmount } from "@/lib/txc/tokens";
import { formatTxc, txcToSats } from "@/lib/txc/units";
import { getFeeEstimates } from "@/lib/txc/mempool";
import { txcFeeRate } from "@/lib/txc/fees";
import { useTxcTokenPerAddress } from "@/hooks/use-txc-token-balances";
import { TSD_PROPERTY_ID } from "@/lib/cashout/tsd";
import { friendlyBroadcastError } from "@/lib/broadcast-error";
import { LimitsEditor } from "./LimitsEditor";
import { useCards, verifiedPocket, type CardRow } from "./use-cards";

/** Enough TXC to pay for moving stuck TSD at any fee level; the unused part comes back with it. */
const FEE_TOP_UP_TXC = "0.01";

export function CardDetail({ cardId }: { cardId: string }) {
  const api = useCards();
  const { seed, root, unlocked, data, balances, mismatches, refresh, removal, fns, account, sessionCheck } = api;
  const qc = useQueryClient();
  const perAddr = useTxcTokenPerAddress();
  const card = data?.cards.find((c) => c.id === cardId) ?? null;
  const bal = card ? balances[card.pocketAddress] : undefined;
  const mismatch = card ? (mismatches[card.id] ?? null) : null;
  /** The card as the rules see it: pocket re-derived from the seed. Throws on a mismatch. */
  const pocketOf = (c: CardRow): PocketCard => {
    if (!seed) throw new Error("Wallet locked");
    return verifiedPocket(seed, c);
  };

  const [flow, setFlow] = useState<Outcome>({ kind: "idle" });
  const [working, setWorking] = useState(false);
  const workingRef = useRef(false);
  const [gone, setGone] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [newPin, setNewPin] = useState("");
  const [fundOpen, setFundOpen] = useState(false);
  const [fundTsd, setFundTsd] = useState("100");
  const [fundTxc, setFundTxc] = useState("0.5");
  const [canProgram, setCanProgram] = useState(false);
  const [programStage, setProgramStage] = useState<string | null>(null);
  const [programmed, setProgrammed] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => setCanProgram(cardProgrammingAvailable()), []);

  const copy = async (t: string) => {
    if (await copyToClipboard(t)) {
      setCopied(t);
      setTimeout(() => setCopied(null), 1500);
    }
  };

  /** Run one card action at a time, and show where it left the card. */
  const act = useCallback(
    async (run: (deps: RemovalDeps, c: PocketCard) => Promise<Outcome>, failed: string): Promise<Outcome | null> => {
      if (!removal || !card || workingRef.current) return null;
      workingRef.current = true;
      setWorking(true);
      try {
        const out = await exclusively(cardLockKey(card.id), () => run(removal, pocketOf(card)));
        if (out === "busy") {
          toast("Another window is working on this card. Try again in a moment.");
          return null;
        }
        setFlow(out);
        return out;
      } catch (e) {
        toast.error(friendlyBroadcastError(e) || failed);
        return null;
      } finally {
        workingRef.current = false;
        setWorking(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [removal, card, seed],
  );

  // Account for any transfer this device has on record for this card: on
  // load and every 30 s while one is outstanding. Never sends funds.
  const settle = useCallback(async () => {
    if (!removal || !card || workingRef.current) return;
    try {
      if (!removal.store.tracked().includes(card.id)) return;
      const out = await exclusively(cardLockKey(card.id), () => reconcile(removal, pocketOf(card)));
      if (out === "busy") return;
      setFlow(out);
      if (out.kind === "removed") {
        toast.success(removedText(card.label, out, true));
        setGone(true);
        await refresh();
      } else if (out.kind === "done") {
        toast.success(`Confirmed: ${received(out.transfer)} is back in your wallet.`);
        await refresh();
      }
    } catch (e) {
      setFlow({ kind: "unknown", why: e instanceof Error ? e.message : "Couldn't check the transfer" });
    }
  }, [removal, card, refresh]);

  useEffect(() => {
    void settle();
    const t = setInterval(() => void settle(), 30_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card?.id, removal]);

  /**
   * A settings change. Every change starts from the verified card context:
   * a card whose record does not match this wallet may only be turned off.
   * Runs under the card's lock with a session check after the owner's approval.
   */
  async function change(patch: Record<string, unknown>, key: string, ok?: string, needsApproval = true) {
    if (!seed || !card) return;
    const onlyOff = Object.keys(patch).length === 1 && patch["enabled"] === false;
    if (mismatch && !onlyOff) return toast.error(`This card's record does not match your wallet. ${mismatch} Only turning it off is allowed.`);
    let assertSession: () => void;
    try {
      assertSession = sessionCheck();
      if (!onlyOff) verifiedPocket(seed, card);
    } catch (e) {
      return toast.error(e instanceof Error ? e.message : "This card cannot be changed from here");
    }
    if (needsApproval && !(await approveCardAction("Approve this card change"))) return toast.error(CHANGE_NOT_APPROVED);
    setBusy(key);
    try {
      const out = await exclusively(cardLockKey(card.id), async () => {
        assertSession();
        await fns.update({ data: signEnvelope(seed, "update", { cardId: card.id, ...patch }) });
      });
      if (out === "busy") return toast("Another window is working on this card. Try again in a moment.");
      if (ok) toast.success(ok);
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Update failed");
    } finally {
      setBusy(null);
    }
  }

  async function load() {
    if (!seed || !root || !unlocked || !card || !account.data) return;
    let tsdUnits = 0n;
    let txcSats = 0;
    try {
      tsdUnits = fundTsd.trim() ? parseTokenAmount(fundTsd, true) : 0n;
      txcSats = fundTxc.trim() ? txcToSats(fundTxc) : 0;
    } catch (e) {
      return toast.error(e instanceof Error ? e.message : "Enter an amount");
    }
    if (tsdUnits <= 0n && txcSats <= 0) return toast.error("Enter an amount");
    // The verified card context first: pocket AND return address must be this wallet's.
    let ctx: PocketCard;
    let assertSession: () => void;
    try {
      ctx = verifiedPocket(seed, card);
      assertSession = sessionCheck();
    } catch (e) {
      return toast.error(e instanceof Error ? e.message : "This card cannot be loaded from here");
    }
    if (!(await approveCardAction("Approve loading this card"))) return toast.error(PAYMENT_NOT_APPROVED);
    const what = [tsdUnits > 0n ? `${formatTokenAmount(tsdUnits, true)} TSD` : "", txcSats > 0 ? `${formatTxc(txcSats)} TXC` : ""]
      .filter(Boolean)
      .join(" and ");
    if (!window.confirm(`Send ${what} from your wallet to “${card.label}”?`)) return;
    setBusy("fund");
    try {
      const out = await exclusively(cardLockKey(card.id), async () => {
        assertSession();
        const own = [...account.data!.external, ...account.data!.internal].map((d) => d.address);
        const [tsdPerAddr, fees] = await Promise.all([
          tsdUnits > 0n ? perAddr({ data: { addresses: own, propertyIds: [TSD_PROPERTY_ID] } }) : null,
          getFeeEstimates().catch(() => null),
        ]);
        const plan = planFunding({
          snapshot: account.data!,
          walletKind: unlocked.kind,
          perAddr: tsdPerAddr,
          pocket: ctx.address,
          tsdUnits,
          txcSats,
          feeRate: txcFeeRate(fees),
        });
        // Coins verified, then the session checked once more, then signed.
        return sendFunding(plan, root, unlocked.kind, account.data!.nextChangeIndex, { beforeSign: assertSession });
      });
      if (out === "busy") return toast("Another window is working on this card. Try again in a moment.");
      toast.success(`${what} sent to ${card.label}. Network fee ${formatTxc(out.feeSats)} TXC. ${out.txid.slice(0, 10)}…`);
      setFundOpen(false);
      void qc.invalidateQueries({ queryKey: ["account"] });
      void qc.invalidateQueries({ queryKey: ["txs"] });
      setTimeout(() => void refresh(), 4000);
    } catch (e) {
      toast.error(friendlyBroadcastError(e));
    } finally {
      setBusy(null);
    }
  }

  async function addFee() {
    setFundTsd("");
    setFundTxc(FEE_TOP_UP_TXC);
    setFundOpen(true);
    toast(`Enter nothing for TSD and send ${FEE_TOP_UP_TXC} TXC, then press Try again.`);
  }

  function announce(out: Outcome | null) {
    if (!out || !card) return;
    if (out.kind === "sent") toast.success(`${received(out.transfer)} sent to your wallet. Waiting for the network to confirm.`);
    else if (out.kind === "not-approved") toast.error(PAYMENT_NOT_APPROVED);
    else if (out.kind === "nothing") toast("Nothing in this pocket to move");
    else if (out.kind === "remove-uncertain") toast.error(out.note ?? "The card could not be removed yet.");
    else if (out.kind === "removed") {
      toast.success(removedText(card.label, out));
      setGone(true);
    } else if (out.kind === "busy") toast(out.why ?? "This pocket has a transaction still confirming. Try again in a few minutes.");
    else if (out.kind === "unknown") toast.error(out.why);
  }

  // The fresh owner check happens inside the rules, right before this device signs.
  async function withdraw() {
    announce(await act(moveBack, "Couldn't move funds"));
  }

  async function removeCard() {
    if (!card) return;
    if (
      !window.confirm(
        `Remove "${card.label}"?\n\nUse this for a lost card or one you no longer want. Taps stop immediately and its TSD and TXC are sent back to your wallet. The card leaves this list once the network confirms they arrived, and it can never be turned back on. You can link the same card again later as a new card.`,
      )
    )
      return;
    const out = await act(beginRemoval, "Couldn't turn the card off");
    announce(out);
    await refresh();
  }

  async function carryOn() {
    announce(await act(continueEmptying, "Couldn't move funds"));
  }

  async function checkNow() {
    const out = await act(reconcile, "Couldn't check the transfer");
    if (out?.kind === "removed" || out?.kind === "done") {
      if (card) toast.success(out.kind === "removed" ? removedText(card.label, out) : `Confirmed: ${received(out.transfer)} is back in your wallet.`);
      if (out.kind === "removed") setGone(true);
      await refresh();
    }
  }

  async function keep() {
    if (!removal || !card) return;
    const out = await act(async (deps, c) => {
      await keepCard(deps, c);
      const p = deps.store.get(c.id);
      return p ? { kind: "waiting", transfer: p } : { kind: "idle" };
    }, "Couldn't keep the card");
    if (!out) return;
    if (out.kind === "waiting") void checkNow();
    toast("Card kept. It is still turned off; switch it on when you want to use it.");
    await refresh();
  }

  async function removeAnyway() {
    if (!card) return;
    const holds =
      bal?.tsdUnits == null || bal?.txcSats == null
        ? "an unknown balance"
        : `${formatTokenAmount(bal.tsdUnits, true)} TSD and ${formatTxc(bal.txcSats)} TXC`;
    if (
      !window.confirm(
        `Remove "${card.label}" now, before its funds are confirmed home?\n\nIts pocket currently shows ${holds}.\nPocket: ${cardPocketPath(card.pocketIndex)}\n${card.pocketAddress}\n\nThe card service will send what it can still find there to your wallet before it deletes the card's key. If it cannot read the pocket's TSD it will refuse rather than guess. Anything it can't move stays yours at that pocket path, which this wallet can always derive.`,
      )
    )
      return;
    const out = await act(forceRemove, "Couldn't remove the card");
    if (out?.kind === "removed") {
      toast.success(removedText(card.label, out));
      setGone(true);
    } else if (out?.kind === "remove-failed") toast.error(out.why);
    else if (out?.kind === "remove-uncertain") toast.error(out.note ?? "The card could not be removed yet.");
    else if (out?.kind === "not-approved") toast.error(CHANGE_NOT_APPROVED);
    await refresh();
  }

  const programCancel = useRef<AbortController | null>(null);
  useEffect(() => () => programCancel.current?.abort(), []);

  async function program() {
    if (!seed || !card || programStage) return;
    let assertSession: () => void;
    try {
      verifiedPocket(seed, card);
      assertSession = sessionCheck();
    } catch (e) {
      return toast.error(e instanceof Error ? e.message : "This card cannot be programmed from here");
    }
    if (!(await approveCardAction("Approve programming this card"))) return toast.error(CHANGE_NOT_APPROVED);
    if (
      !window.confirm(
        `Replace all web addresses and other stored contents on “${card.label}” with its HME Wallet address?\n\nKeep only this card against the phone the whole time: the phone writes to whichever tag is in range, and a write to the wrong tag cannot be undone. No money or keys are written.`,
      )
    )
      return;
    setProgrammed(false);
    const cancel = new AbortController();
    programCancel.current = cancel;
    try {
      assertSession();
      await programCardRouting(
        card.id,
        async (uid) => {
          // The server is asked with a fresh signature; the session must still be ours when it answers.
          assertSession();
          const ok = (await fns.check({ data: signEnvelope(seed, "check", { cardId: card.id, uid }) })).matches;
          assertSession();
          return ok;
        },
        (stage) =>
          setProgramStage(
            stage === "read" ? "Hold this card to your phone…" : stage === "write" ? "Writing — keep the same card against your phone…" : "Lift the card, then tap the same card again to verify…",
          ),
        undefined,
        undefined,
        cancel.signal,
      );
      setProgrammed(true);
      toast.success("Card address written and verified");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't program this card");
    } finally {
      if (programCancel.current === cancel) programCancel.current = null;
      setProgramStage(null);
    }
  }

  if (!seed)
    return (
      <main className="mx-auto max-w-xl px-4 py-8">
        <BackLink />
        <p className="mt-4 text-sm text-muted-foreground">Unlock a wallet with a seed phrase to manage tap cards.</p>
      </main>
    );
  if (!data)
    return (
      <main className="mx-auto max-w-xl px-4 py-8">
        <BackLink />
        <p className="mt-4 flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading card…</p>
      </main>
    );
  if (!card)
    return (
      <main className="mx-auto max-w-xl px-4 py-8">
        <BackLink />
        <p className="mt-4 text-sm text-muted-foreground">{gone ? "This card has been removed." : "Card not found."}</p>
      </main>
    );

  let removing = false;
  let pending: ReturnType<NonNullable<typeof removal>["store"]["get"]> = null;
  let storeProblem: string | null = null;
  try {
    removing = !!removal?.store.removing(card.id);
    pending = removal?.store.get(card.id) ?? null;
  } catch (e) {
    storeProblem = e instanceof Error ? e.message : "This device's card records can't be read";
  }
  // The service holds the removal lock (taken here or on another of this wallet's devices).
  const lockedElsewhere = card.removing && !removing;
  const locked = card.status === "locked";
  const blocked = !!mismatch || !!storeProblem;
  const verifiedAddress = mismatch ? null : card.pocketAddress;

  return (
    <main className="mx-auto max-w-xl space-y-4 px-4 py-8">
      <BackLink />

      <Card>
        <CardContent className="space-y-4 pt-5">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-2xl font-bold">{card.label}</p>
              <p className="font-mono text-xs text-muted-foreground">
                {card.uidHint ? `…${card.uidHint} · ` : ""}pocket {card.pocketIndex}
              </p>
              {locked && <p className="text-xs text-destructive">Locked after wrong PINs</p>}
            </div>
            <div className="flex items-center gap-2 text-xs">
              {card.enabled ? "On" : "Off"}
              <Switch
                checked={card.enabled}
                disabled={removing || !!card.removing || busy === "enabled"}
                aria-label="Card on or off"
                onCheckedChange={(v) => change({ enabled: v }, "enabled", v ? "Card turned on" : "Card turned off", v)}
              />
            </div>
          </div>
          {mismatch && (
            <div role="alert" className="flex gap-2 rounded-md border border-destructive/50 bg-destructive/10 p-3 text-xs">
              <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" />
              <p>
                This card's record does not match this wallet. {mismatch} You can turn the card off, but nothing can be
                loaded, moved or removed from here.
              </p>
            </div>
          )}
          {storeProblem && (
            <div role="alert" className="flex gap-2 rounded-md border border-destructive/50 bg-destructive/10 p-3 text-xs">
              <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" />
              <p>{storeProblem}</p>
            </div>
          )}
          {lockedElsewhere && (
            <div role="status" className="flex gap-2 rounded-md border border-border bg-muted p-3 text-xs">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <p>
                This card is being removed from another of your devices. It stays off and cannot be turned on; finish the
                removal there, or press Lost / Remove here to take it over.
              </p>
            </div>
          )}
          <div className="flex gap-8">
            <div>
              <p className="text-3xl font-bold tabular-nums">{bal?.tsdUnits == null ? "—" : formatTokenAmount(bal.tsdUnits, true)}</p>
              <p className="font-mono text-xs text-muted-foreground">TSD</p>
            </div>
            <div>
              <p className="text-3xl font-bold tabular-nums">{bal?.txcSats == null ? "—" : formatTxc(bal.txcSats)}</p>
              <p className="font-mono text-xs text-muted-foreground">TXC for fees</p>
            </div>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <Button size="sm" variant={fundOpen ? "outline" : "default"} className="h-11" aria-expanded={fundOpen} disabled={blocked} onClick={() => setFundOpen(!fundOpen)}>
              {fundOpen ? "Close" : "Load"}
            </Button>
            <Button size="sm" variant="outline" className="h-11" disabled={working || blocked} onClick={withdraw}>
              Move back
            </Button>
            <Button size="sm" variant="destructive" className="h-11" disabled={working || blocked} onClick={removeCard}>
              Lost / Remove
            </Button>
          </div>

          {fundOpen && (
            <div className="space-y-3 rounded-md border border-primary/40 bg-muted/40 p-3">
              <div>
                <p className="text-base font-semibold">Load this card</p>
                <p className="text-xs text-muted-foreground">
                  From your main wallet, in one transaction. TXC pays the network fee of each tap and arrives as several
                  small coins so quick taps don't wait on each other.
                </p>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label htmlFor="fund-tsd" className="text-xs">TSD</Label>
                  <Input id="fund-tsd" className="h-11 text-base" inputMode="decimal" value={fundTsd} onChange={(e) => setFundTsd(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="fund-txc" className="text-xs">TXC (fees)</Label>
                  <Input id="fund-txc" className="h-11 text-base" inputMode="decimal" value={fundTxc} onChange={(e) => setFundTxc(e.target.value)} />
                </div>
              </div>
              <Button className="h-11 w-full" disabled={busy === "fund" || !account.data} onClick={load}>
                {busy === "fund" ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
                {account.data ? "Send to this card" : "Reading your wallet…"}
              </Button>
              <details className="border-t border-border pt-2 text-center">
                <summary className="cursor-pointer text-xs text-muted-foreground">Or send from another wallet</summary>
                <div className="space-y-2 pt-3">
                  {verifiedAddress && <QrCode value={verifiedAddress} size={160} copyValue={verifiedAddress} />}
                  <p className="break-all font-mono text-xs">{verifiedAddress}</p>
                  <p className="text-xs text-muted-foreground">Send TSD plus a little TXC for fees. {cardPocketPath(card.pocketIndex)}</p>
                </div>
              </details>
            </div>
          )}

          <FlowPanel
            out={flow}
            pending={!!pending}
            removing={removing}
            busy={working}
            onCheck={checkNow}
            onCarryOn={carryOn}
            onAddFee={addFee}
            onKeep={keep}
            onRemoveAnyway={removeAnyway}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">PIN and limits</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <LimitsEditor perTap={card.perTapUsd} daily={card.dailyUsd} onSave={(perTapUsd, dailyUsd) => change({ perTapUsd, dailyUsd }, "limits", "Limits saved")} />
          <div className="space-y-2 border-t border-border pt-3">
            <Label htmlFor="card-new-pin" className="text-sm">Change PIN</Label>
            <div className="flex gap-2">
              <Input
                id="card-new-pin"
                className="h-11 text-base"
                type="password"
                inputMode="numeric"
                autoComplete="off"
                maxLength={8}
                placeholder="New PIN (4–8 digits)"
                value={newPin}
                onChange={(e) => setNewPin(e.target.value.replace(/\D/g, ""))}
              />
              <Button
                className="h-11"
                variant="outline"
                disabled={!/^\d{4,8}$/.test(newPin) || busy === "pin"}
                onClick={() => change({ pin: newPin, pinRule: "always" }, "pin", "PIN changed").then(() => setNewPin(""))}
              >
                Save
              </Button>
            </div>
          </div>
          {locked && (
            <Button size="sm" variant="outline" className="h-11" disabled={busy === "unlock"} onClick={() => change({ unlock: true }, "unlock", "Card unlocked")}>
              Unlock card
            </Button>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Telegram alerts and approvals</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p className="text-xs text-muted-foreground">
            Taps over this card's limits wait for an OK in Telegram. Up to three people can approve — you and, say, a
            parent. Everyone linked is also told when the card pays.
          </p>
          <p>
            {card.approvers > 0
              ? `${card.approvers} approver${card.approvers > 1 ? "s" : ""} linked.`
              : "No approver yet: taps over the limits are declined."}
          </p>
          {card.telegramCode ? (
            <div className="space-y-2 text-xs">
              <p>1. Open the bot in Telegram and press <span className="font-medium">Start</span>.</p>
              <Button asChild size="sm" variant="outline" className="h-11">
                <a href={`https://t.me/${data.bot}?start=${card.telegramCode}`} target="_blank" rel="noreferrer">
                  Open @{data.bot}
                </a>
              </Button>
              <p>2. If the bot doesn't say you're linked, send it this code as a message:</p>
              <div className="flex items-center gap-2">
                <span className="rounded-md border border-border px-2 py-1 font-mono text-sm tracking-wider">{card.telegramCode}</span>
                <Button size="sm" variant="outline" onClick={() => copy(card.telegramCode!)}>
                  {copied === card.telegramCode ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                </Button>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="ghost" onClick={() => refresh()}>I've done it</Button>
                <Button size="sm" variant="ghost" disabled={busy === "tg"} onClick={() => change({ newTelegramCode: true }, "tg", "New code made")}>Make a new code</Button>
              </div>
            </div>
          ) : (
            <Button size="sm" variant="outline" className="h-11" disabled={busy === "tg"} onClick={() => change({ newTelegramCode: true }, "tg")}>
              Add an approver
            </Button>
          )}
          {card.approvers > 0 && (
            <Button size="sm" variant="ghost" className="text-destructive" disabled={busy === "tg-clear"} onClick={() => change({ clearApprovers: true }, "tg-clear", "Approvers removed")}>
              Remove all approvers
            </Button>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Card web address</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-xs text-muted-foreground">
            Written on the card, this opens the card's page when it is held to a phone. NectarPay checkouts only read the
            card's ID, so this is optional.
          </p>
          <p className="break-all font-mono text-xs">{cardRoutingUrl(card.id)}</p>
          <div className="flex flex-wrap gap-2">
            {canProgram && (
              <Button size="sm" className="h-11" disabled={!!programStage} onClick={program}>
                {programStage ? "Programming…" : "Program card"}
              </Button>
            )}
            <Button size="sm" variant="outline" className="h-11" onClick={() => copy(cardRoutingUrl(card.id))}>
              {copied === cardRoutingUrl(card.id) ? <Check className="mr-1 h-3 w-3" /> : <Copy className="mr-1 h-3 w-3" />} Copy address
            </Button>
          </div>
          {programStage && <p role="status" className="text-xs text-primary">{programStage}</p>}
          {programmed && <p role="status" className="text-xs text-muted-foreground">Card address verified on this phone.</p>}
          {!canProgram && (
            <p className="text-xs text-muted-foreground">
              To write it, open this page in Chrome on Android with NFC turned on, or write the address with an NFC tag
              app. Don't lock the tag.
            </p>
          )}
        </CardContent>
      </Card>

      {card.payments.length > 0 && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">Card spends</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="divide-y divide-border text-xs">
              {card.payments.map((p) => (
                <li key={p.id} className="flex justify-between gap-2 py-2" title={p.reason ?? undefined}>
                  <span className="min-w-0 truncate">
                    {p.merchant || "NectarPay"} · {new Date(p.created_at).toLocaleString()}
                  </span>
                  <span className="shrink-0 font-mono">
                    ${p.usd.toFixed(2)}{" "}
                    {p.status === "approval"
                      ? "waiting"
                      : p.status === "paid"
                        ? p.settlement === "tsd_settled"
                          ? "paid"
                          : p.settlement === "tsd_rejected"
                            ? "TSD refused"
                            : "paid, TSD settling"
                        : p.status}
                  </span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </main>
  );
}

function BackLink() {
  return (
    <Link to="/wallet/cards" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
      <ArrowLeft className="h-4 w-4" /> All cards
    </Link>
  );
}

/** What a card's emptying or removal is waiting on, with the one thing the owner can do about it. */
function FlowPanel({
  out,
  pending,
  removing,
  busy,
  onCheck,
  onCarryOn,
  onAddFee,
  onKeep,
  onRemoveAnyway,
}: {
  out: Outcome;
  pending: boolean;
  removing: boolean;
  busy: boolean;
  onCheck: () => void;
  onCarryOn: () => void;
  onAddFee: () => void;
  onKeep: () => void;
  onRemoveAnyway: () => void;
}) {
  if (out.kind === "idle" || out.kind === "nothing" || out.kind === "done" || out.kind === "removed" || out.kind === "not-approved") return null;
  const t = "transfer" in out ? out.transfer : undefined;
  let text = "";
  let action: { label: string; run: () => void } | null = null;
  switch (out.kind) {
    case "sent":
    case "waiting":
      text = `${received(out.transfer)} is on its way to your wallet. Waiting for the network to confirm.`;
      action = { label: "Check now", run: onCheck };
      break;
    case "busy":
      text = out.why ?? "A transaction for this pocket is still confirming.";
      action = pending || removing ? { label: "Check now", run: onCheck } : { label: "Try again", run: onCarryOn };
      break;
    case "tsd-unverified":
      text = `The TXC network confirmed the transfer. Waiting for the token layer to confirm the ${received(out.transfer).split(" and ")[0]} arrived.`;
      action = { label: "Check again", run: onCheck };
      break;
    case "dust":
      text = `${out.txc.toFixed(8)} TXC is left in this pocket: too little to pay for its own transfer, so it stays. ${removing ? "Keep the card, or remove it anyway and leave this amount at the pocket path." : ""}`;
      action = { label: "Check again", run: onCheck };
      break;
    case "remove-uncertain":
      text = out.note ?? "The card service submitted a sweep it could not confirm. The card stays until it is.";
      action = { label: "Check again", run: onCheck };
      break;
    case "unknown":
      text = `${out.why.replace(/[.\s]+$/, "")}. The card stays here until this can be confirmed.`;
      action = pending || removing ? { label: "Check again", run: onCheck } : { label: "Try again", run: onCarryOn };
      break;
    case "not-found":
      text = "The network has no record of this transfer after 20 minutes and its coins are unspent, so the funds are still in the pocket.";
      action = { label: "Send again", run: onCarryOn };
      break;
    case "holding":
      text = `This card is turned off and still holds ${out.tsd > 0 ? `${out.tsd.toFixed(2)} TSD and ` : ""}${out.txc.toFixed(8)} TXC.`;
      action = { label: "Move funds back", run: onCarryOn };
      break;
    case "more-coins":
      text = `${out.txc.toFixed(8)} TXC is still in this pocket: it held more coins than fit in one transfer.`;
      action = { label: "Move the rest", run: onCarryOn };
      break;
    case "tsd-left":
      text = `${out.tsd.toFixed(2)} TSD is still in this pocket${out.rejected ? ": the network did not accept the TSD part of the transfer" : ""}.`;
      action = { label: "Try again", run: onCarryOn };
      break;
    case "needs-fee":
      text = `${out.tsd.toFixed(2)} TSD is still in this pocket, with too little TXC to pay for moving it.`;
      action = { label: `Add ${FEE_TOP_UP_TXC} TXC for the fee`, run: onAddFee };
      break;
    case "remove-failed":
      text = `The card couldn't be removed: ${out.why}`;
      action = { label: "Try again", run: onCheck };
      break;
  }
  return (
    <div className="space-y-2 rounded-md border border-border bg-muted p-3 text-xs" role="status">
      <p className="font-mono uppercase text-muted-foreground">{removing ? "Being removed" : "Moving funds back"}</p>
      <p>{text}</p>
      {t && (
        <p className="break-all text-muted-foreground">
          Network fee {formatTxc(t.feeSats)} TXC. Transfer {t.txid}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {action && (
          <Button size="sm" variant="outline" disabled={busy} onClick={action.run}>
            {busy ? "Working…" : action.label}
          </Button>
        )}
        {out.kind === "needs-fee" && (
          <Button size="sm" variant="outline" disabled={busy} onClick={onCarryOn}>Try again</Button>
        )}
        {removing && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={onKeep}>Keep card</Button>
        )}
        {removing && (
          <Button size="sm" variant="ghost" className="text-destructive" disabled={busy} onClick={onRemoveAnyway}>Remove anyway</Button>
        )}
      </div>
    </div>
  );
}
