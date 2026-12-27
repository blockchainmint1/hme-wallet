/**
 * Settings → NFC Tap to Pay. Link a card by holding it to the phone (native
 * app or Android Chrome), by scanning a QR of its ID, or by typing it; then
 * the list of cards, each opening its own page.
 */
import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ChevronRight, CreditCard, Loader2, Nfc } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { QrScanButton } from "@/components/wallet/QrScanButton";
import { nfcReadAvailable, readCardId } from "@/lib/native/nfc";
import { bumpPocketIndex, cardPocket, nextPocketIndex, normalizeUid, returnAddress, signEnvelope } from "@/lib/card/client";
import { approveCardAction, CHANGE_NOT_APPROVED } from "@/lib/card/approval";
import { exclusively, linkLockKey } from "@/lib/card/exclusive";
import { useCards } from "./use-cards";
import { formatTokenAmount } from "@/lib/txc/tokens";

const DEFAULT_RULES = { perTapUsd: "100", dailyUsd: "500" };

export function CardsPage() {
  const cards = useCards();
  const { seed, wallet, data, balances, error, refresh, fns, sessionCheck } = cards;
  const [nfcOk, setNfcOk] = useState(false);
  const [iosBrowser, setIosBrowser] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [uid, setUid] = useState("");
  const [label, setLabel] = useState("");
  const [pin, setPin] = useState("");
  const [rules, setRules] = useState(DEFAULT_RULES);
  const [busy, setBusy] = useState(false);

  const reading = useRef<AbortController | null>(null);
  useEffect(() => {
    setNfcOk(nfcReadAvailable());
    setIosBrowser(/iPhone|iPad|iPod/i.test(navigator.userAgent));
    // Leaving the page cancels a read in progress and stops the scanner.
    return () => reading.current?.abort();
  }, []);

  async function scan() {
    reading.current?.abort();
    const ctrl = new AbortController();
    reading.current = ctrl;
    setScanning(true);
    try {
      setUid(await readCardId({ signal: ctrl.signal }));
      toast.success("Card read");
    } catch (e) {
      if (!ctrl.signal.aborted) toast.error(e instanceof Error ? e.message : "NFC not available");
    } finally {
      if (reading.current === ctrl) reading.current = null;
      setScanning(false);
    }
  }

  function fromQr(text: string) {
    const m = text.match(/uid[=:]\s*([0-9A-Fa-f:\s-]+)/i);
    const id = normalizeUid(m ? m[1]! : text);
    if (!/^[0-9A-F]{8,20}$/.test(id)) {
      toast.error("That QR doesn't look like a card ID");
      return;
    }
    setUid(id);
    toast.success("Card ID filled in");
  }

  async function link() {
    if (!seed || !data || !wallet) return;
    const id = normalizeUid(uid);
    if (id.length < 4) return toast.error("Card ID looks too short");
    if (!/^\d{4,8}$/.test(pin)) return toast.error("PIN must be 4–8 digits");
    const perTapUsd = Math.max(0, Number(rules.perTapUsd) || 0);
    const dailyUsd = Math.max(0, Number(rules.dailyUsd) || 0);
    let assertSession: () => void;
    try {
      assertSession = sessionCheck();
    } catch (e) {
      return toast.error(e instanceof Error ? e.message : "Wallet locked");
    }
    // Fingerprint / Face ID first, while the tap still counts as a gesture.
    if (!(await approveCardAction("Approve linking this card"))) return toast.error(CHANGE_NOT_APPROVED);
    setBusy(true);
    try {
      const out = await exclusively(linkLockKey(wallet), async () => {
        assertSession();
        // Never reuse a pocket whose key the service once held, on this or
        // another device: the service checks the number is the owner's next one
        // and refuses otherwise. On refusal the list is refreshed and the
        // service's own next number is used, whatever this device remembered.
        const attempt = async (index: number) => {
          const pocket = cardPocket(seed, index);
          assertSession();
          await fns.link({
            data: signEnvelope(seed, "link", {
              uid: id,
              label: label.trim() || `Card ${data.cards.length + 1}`,
              pinRule: "always",
              pin,
              pinAboveUsd: 0,
              perTapUsd,
              dailyUsd,
              pocketIndex: index,
              pocketAddress: pocket.address,
              pocketKeyHex: pocket.keyHex,
              returnAddress: returnAddress(seed),
            }),
          });
          return index;
        };
        const serverNext = (used: number[]) => (used.length ? Math.max(...used) + 1 : 0);
        let index: number;
        try {
          index = await attempt(Math.max(nextPocketIndex(), serverNext(data.usedIndices)));
        } catch (e) {
          if (!(e instanceof Error && /try again/.test(e.message))) throw e;
          const fresh = await fns.list({ data: signEnvelope(seed, "list", {}) });
          index = await attempt(serverNext(fresh.usedIndices));
        }
        bumpPocketIndex(index);
      });
      if (out === "busy") return toast("Another window is linking a card. Try again in a moment.");
      setUid("");
      setLabel("");
      setPin("");
      setRules(DEFAULT_RULES);
      toast.success("Card linked. Load it with TSD and a little TXC for fees, then add a Telegram approver.");
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't link the card");
    } finally {
      setBusy(false);
    }
  }

  if (!seed)
    return (
      <main className="mx-auto max-w-xl px-4 py-8">
        <Back />
        <h1 className="mt-3 text-2xl font-bold">NFC Tap to Pay</h1>
        <p className="mt-4 text-sm text-muted-foreground">
          Unlock a wallet with a seed phrase to manage tap cards. Key-only and Vault wallets can't hold cards.
        </p>
      </main>
    );

  return (
    <main className="mx-auto max-w-xl space-y-4 px-4 py-8">
      <Back />
      <div>
        <h1 className="mt-3 text-2xl font-bold">NFC Tap to Pay</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Tap a card at a NectarPay checkout. Each card pays in TSD from its own small pocket, separate from your
          main wallet. Open a card to set its PIN, limits, Telegram alerts and to load it.
        </p>
      </div>

      {error && <p className="text-sm text-destructive">{error}</p>}

      {data?.cards.map((c) => {
        const b = balances[c.pocketAddress];
        return (
          <Link
            key={c.id}
            to="/wallet/cards/$cardId"
            params={{ cardId: c.id }}
            className="flex items-center gap-3 rounded-xl border border-border bg-card p-4 transition hover:bg-accent/30"
          >
            <CreditCard className="h-6 w-6 shrink-0 text-primary" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-base font-semibold">{c.label}</p>
              <p className="font-mono text-xs text-muted-foreground">
                {c.uidHint ? `…${c.uidHint} · ` : ""}
                {c.status === "locked" ? "Locked" : c.removing ? "Being removed" : c.enabled ? "On" : "Off"}
              </p>
            </div>
            <p className="text-base font-semibold tabular-nums">
              {b?.tsdUnits == null ? "—" : formatTokenAmount(b.tsdUnits, true)}{" "}
              <span className="font-mono text-xs text-muted-foreground">TSD</span>
            </p>
            <ChevronRight className="h-4 w-4 text-muted-foreground" />
          </Link>
        );
      })}
      {data && data.cards.length === 0 && (
        <p className="text-center text-sm text-muted-foreground">No cards yet.</p>
      )}
      {!data && !error && <Loader2 className="mx-auto h-4 w-4 animate-spin" />}

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Nfc className="h-4 w-4" /> Link a card
          </CardTitle>
          <CardDescription className="text-xs">
            Any NFC card or tag works. Only its ID is read; nothing is written to it.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {nfcOk ? (
            <Button onClick={scan} disabled={scanning} className="h-11 w-full">
              {scanning ? "Hold the card to the back of your phone…" : "Tap a card to read it"}
            </Button>
          ) : (
            <div className="space-y-1 rounded-lg border border-border bg-muted/40 p-3">
              <p className="text-sm font-medium">This device can't read cards directly</p>
              <p className="text-xs text-muted-foreground">
                {iosBrowser
                  ? "iPhones can't read NFC cards in a web browser. Type the card's ID below or scan a QR code of it."
                  : "Use the HME Wallet Android app or Chrome on Android to read a card by tapping. Here, type the card's ID or scan a QR code of it."}
              </p>
            </div>
          )}
          <div className="space-y-2">
            <Label htmlFor="card-uid" className="text-sm">Card ID</Label>
            <div className="flex gap-2">
              <Input
                id="card-uid"
                className="h-11 text-base"
                placeholder="04:A2:1B:…"
                autoCapitalize="characters"
                value={uid}
                onChange={(e) => setUid(e.target.value)}
              />
              <QrScanButton onScan={fromQr} />
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="card-label" className="text-sm">Name</Label>
            <Input id="card-label" className="h-11 text-base" placeholder="Blue card" maxLength={40} value={label} onChange={(e) => setLabel(e.target.value)} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="card-pin" className="text-sm">Card PIN (4–8 digits, asked on every tap)</Label>
            <Input
              id="card-pin"
              className="h-11 text-base"
              inputMode="numeric"
              type="password"
              autoComplete="off"
              maxLength={8}
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-2">
              <Label htmlFor="card-new-per-tap" className="text-sm">Instant up to ($ a tap)</Label>
              <Input id="card-new-per-tap" className="h-11 text-base" inputMode="decimal" value={rules.perTapUsd} onChange={(e) => setRules({ ...rules, perTapUsd: e.target.value })} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="card-new-daily" className="text-sm">Daily cap ($)</Label>
              <Input id="card-new-daily" className="h-11 text-base" inputMode="decimal" value={rules.dailyUsd} onChange={(e) => setRules({ ...rules, dailyUsd: e.target.value })} />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">Taps over these amounts wait for your OK on Telegram.</p>
          <Button className="h-11 w-full" disabled={!uid || busy || !data} onClick={link}>
            {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            Link card
          </Button>
        </CardContent>
      </Card>
    </main>
  );
}

function Back() {
  return (
    <Link to="/wallet/settings" className="text-sm text-muted-foreground hover:text-foreground">
      ← Settings
    </Link>
  );
}
