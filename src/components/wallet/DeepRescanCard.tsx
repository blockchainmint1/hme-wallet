/**
 * Manual escape hatch — clears the persisted TXC scan hint and re-walks the
 * full BIP44 gap limit on next open. Normally the fast-frontier refresh keeps
 * things accurate on its own; this is here for recovery if funds are ever
 * received on an address way outside the known window.
 */
import { useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { RefreshCw } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useWallet } from "@/lib/txc/wallet-context";
import { clearReservations } from "@/lib/txc/spent-outpoints";
import { DEEP_GAP_CHOICES, DEEP_GAP_MAX, scanAccount } from "@/lib/txc/scan";
import { formatTxc } from "@/lib/txc/units";
import { useTxcTokenTotals } from "@/hooks/use-txc-token-balances";
import { TSD_PROPERTY_ID } from "@/lib/cashout/tsd";
import { formatTokenAmount } from "@/lib/txc/tokens";

export function DeepRescanCard({ compact }: { compact?: boolean }) {
  const { root, unlocked } = useWallet();
  const qc = useQueryClient();
  const fetchTokenTotals = useTxcTokenTotals();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [gap, setGap] = useState<number>(20);
  const [lastGap, setLastGap] = useState<number | null>(null);

  const rescan = async (depth: number) => {
    if (!root || !unlocked) return;
    setBusy(true);
    setMsg(null);
    try {
      // A deep scan ignores old hints and saves fresh ones itself. Only release
      // locally set-aside coins after a complete scan; a failed lookup must not
      // change payment state or masquerade as an empty address.
      const snap = await scanAccount(root, unlocked.kind, { deep: true, gap: depth });
      clearReservations();
      setLastGap(depth);
      await qc.invalidateQueries({ queryKey: ["account"] });
      await qc.invalidateQueries({ queryKey: ["txs"] });

      const addresses = [...snap.external, ...snap.internal].map((a) => a.address);
      let tsdResult = "TSD could not be read — open the wallet to retry.";
      try {
        const totals = await fetchTokenTotals({
          data: { addresses, propertyIds: [TSD_PROPERTY_ID] },
        });
        const units = BigInt(totals[TSD_PROPERTY_ID] ?? "0");
        tsdResult = `TSD found: ${formatTokenAmount(units, true)} TSD.`;
        await qc.invalidateQueries({ queryKey: ["txc-token-balances"] });
        await qc.invalidateQueries({ queryKey: ["txc-token-balances-per-addr"] });
        await qc.invalidateQueries({ queryKey: ["tsd-balance-usd"] });
      } catch {
        // The completed TXC scan is still useful; never print a partial TSD total.
      }

      const last = snap.nextReceiveIndex - 1;
      setMsg(
        `Searched until ${depth} empty addresses in a row. ` +
          (last >= 0
            ? `Last used receive address: #${last}. `
            : "No used receive addresses found. ") +
          `TXC found: ${formatTxc(snap.balanceSats, { withUnit: true })}. ${tsdResult} Balance and history are refreshing.`,
      );
    } catch {
      setMsg(
        "The TXC service didn't answer every address, so the scan stopped. No empty result was saved — try again in a minute.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className={compact ? "rounded-none border-0 bg-transparent shadow-none" : undefined}>
      {!compact && (
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <RefreshCw className="h-5 w-5" /> Deep rescan (TXC & TSD)
          </CardTitle>
          <CardDescription>
            Normal refreshes only check the addresses you're actively using. Run a deep rescan if a
            balance ever looks wrong or you've restored an older backup that used many addresses. It
            also releases any coins the wallet set aside for a transaction that never confirmed.
          </CardDescription>
        </CardHeader>
      )}
      <CardContent className={compact ? "p-0" : undefined}>
        <p className="mb-2 text-xs text-muted-foreground">
          How far to look: keep searching until this many empty addresses in a row. Store sales
          (like NectarPay) can leave long runs of empty addresses.
        </p>
        <div className="mb-3 flex flex-wrap gap-2" role="group" aria-label="Search depth">
          {DEEP_GAP_CHOICES.map((g) => (
            <Button
              key={g}
              type="button"
              size="sm"
              variant={gap === g ? "default" : "outline"}
              aria-pressed={gap === g}
              onClick={() => setGap(g)}
              disabled={busy}
            >
              {g}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={() => rescan(gap)} disabled={busy}>
            {busy ? "Searching… this can take a few minutes" : "Run deep rescan"}
          </Button>
          {lastGap !== null && lastGap < DEEP_GAP_MAX && !busy && (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                const next = Math.min(DEEP_GAP_MAX, lastGap + 20);
                setGap(next);
                void rescan(next);
              }}
            >
              Keep going +20
            </Button>
          )}
        </div>
        {msg && <p className="mt-2 text-xs text-muted-foreground">{msg}</p>}
      </CardContent>
    </Card>
  );
}
