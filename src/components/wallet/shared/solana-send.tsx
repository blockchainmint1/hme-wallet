import { Link, useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Loader2, Send as SendIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { TxidCard } from "@/components/wallet/TxidCard";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { QrScanButton } from "@/components/wallet/QrScanButton";
import { AddressBookButton } from "@/components/wallet/AddressBookButton";
import { RecipientSafetyNotice, useRecipientSafety } from "@/components/wallet/RecipientSafety";
import { useWallet } from "@/lib/txc/wallet-context";
import { deriveSolanaAccount, formatSol, isValidSolanaAddress, solToLamports, explorerTxUrl, SOLANA_FEE_RESERVE_LAMPORTS } from "@/lib/solana/network";
import { getSolBalance, resolveSolanaSends, sendSol, SolanaSendUncertainError, unresolvedSolanaSends } from "@/lib/solana/api";
import { assertSessionGeneration, sessionGeneration } from "@/lib/txc/session-cache";




export function SolanaSend({ search = {}, backTo = "/wallet" }: { search?: { to?: string; amount?: string; token?: string; asset?: string }; backTo?: "/wallet" | "/desktop" }) {
  const { seed } = useWallet();
  const navigate = useNavigate();
  const account = useMemo(() => seed ? deriveSolanaAccount(seed) : null, [seed]);
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [sending, setSending] = useState(false);
  const [signature, setSignature] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState<string | null>(null);
  // Earlier sends whose outcome is unknown block a repeat until resolved.
  const unresolved = useQuery({
    queryKey: ["solana-unresolved", account?.address],
    enabled: !!account,
    refetchInterval: 15_000,
    queryFn: async () => {
      await resolveSolanaSends(account!.address).catch(() => undefined);
      return unresolvedSolanaSends(account!.address);
    },
  });
  const blockedByPending = (unresolved.data?.length ?? 0) > 0;
  const balance = useQuery({
    queryKey: ["solana-balance", account?.address],
    enabled: !!account,
    queryFn: () => {
      if (!account) throw new Error("Wallet is locked");
      return getSolBalance(account.address);
    },
  });
  const validTo = isValidSolanaAddress(to);
  const safety = useRecipientSafety({ family: "solana", self: account?.address ?? null }, to, validTo);
  let lamports = 0n;
  try { lamports = solToLamports(amount); } catch { lamports = 0n; }
  const overBalance = lamports + BigInt(SOLANA_FEE_RESERVE_LAMPORTS) > BigInt(balance.data ?? 0);
  const hasAmount = lamports > 0n;

  async function submit() {
    if (!account || !validTo || !hasAmount || overBalance || safety.blocked || sending || blockedByPending) return;
    setSending(true);
    try {
      const generation = sessionGeneration();
      assertSessionGeneration(generation);
      const tx = await sendSol(account, to, lamports);
      setSignature(tx);
      toast.success(`Sent ${amount} SOL`);
    } catch (error) {
      if (error instanceof SolanaSendUncertainError) setUncertain(error.signature);
      toast.error(error instanceof Error ? error.message : "Send failed");
      void unresolved.refetch();
    } finally { setSending(false); }
  }

  if (signature) return <main className="mx-auto max-w-3xl px-4 py-6"><h1 className="text-2xl font-semibold mb-4">Sent</h1><Card><CardContent className="pt-6 space-y-3"><p className="text-sm">{amount} SOL was sent on Solana.</p><TxidCard txid={signature} explorerUrl={explorerTxUrl(signature)} label="Transaction signature" explorerLabel="View on Solscan" /><div className="flex gap-2"><Button className="flex-1" onClick={() => navigate({ to: backTo })}>Done</Button></div></CardContent></Card></main>;

  return <main className="mx-auto max-w-3xl px-4 py-6">
    <Link to={backTo} className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground mb-4"><ArrowLeft className="h-4 w-4" /> Back</Link>
    <h1 className="text-2xl font-semibold mb-6">Send SOL</h1>
    <Card><CardContent className="pt-6 space-y-4">
      <p className="text-sm text-muted-foreground">Available: {balance.data == null ? "…" : `${formatSol(balance.data)} SOL`}</p>
      <div className="space-y-2"><Label htmlFor="solana-to">Recipient address</Label><div className="flex gap-2"><Input id="solana-to" value={to} onChange={(e) => setTo(e.target.value.trim())} placeholder="Solana address" className="font-mono text-sm" autoCapitalize="none" autoCorrect="off" spellCheck={false} /><QrScanButton onScan={(raw) => setTo(raw.trim())} /><AddressBookButton chain="solana" onPick={setTo} /></div>{to && !validTo && <p className="text-xs text-destructive">That isn&apos;t a valid Solana address.</p>}<RecipientSafetyNotice safety={safety} /></div>
      <div className="space-y-2"><Label htmlFor="solana-amount">Amount</Label><Input id="solana-amount" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} inputMode="decimal" placeholder="0.00" />{overBalance && <p className="text-xs text-destructive">More than your balance, before network fee.</p>}</div>
      <p className="text-xs text-muted-foreground">Keep a little SOL in this wallet for the network fee.</p>
      {uncertain && <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs space-y-2"><p>A transfer was broadcast but its result is not confirmed yet. Check it before sending again.</p><TxidCard txid={uncertain} explorerUrl={explorerTxUrl(uncertain)} label="Transaction signature" explorerLabel="View on Solscan" /></div>}
      {blockedByPending && !uncertain && <p className="text-xs text-amber-500">An earlier transfer from this wallet is still unconfirmed. Sending is paused until the network reports its result.</p>}
      <Button className="w-full" size="lg" disabled={!account || !validTo || !hasAmount || overBalance || safety.blocked || sending || blockedByPending} onClick={submit}>{sending ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <SendIcon className="h-4 w-4 mr-2" />}Send SOL</Button>
    </CardContent></Card>
  </main>;
}
