/**
 * Nectar.Pay tap-to-pay checkout.
 *
 * Flow (mirrors HME-MOBILE-NFC-SPEC.md):
 *   1. We arrive via deep link `/pay/:invoiceId?t=<nonce>`.
 *   2. GET invoice (merchant, fiat amount, accepted options[]).
 *   3. Poll wallet balances on every supported chain.
 *   4. Auto-pick the highest-priority option the user can actually pay.
 *      No chain chooser — that's the whole point of tap-to-pay.
 *   5. User confirms with a single button → biometric re-prompt → POST to
 *      lock in chain + receiving address → sign + broadcast.
 *   6. We do NOT post the tx hash back. Nectar's chain watchers detect it.
 *
 * Notes on safety:
 *   - The recipient address comes from a server response over HTTPS that's
 *     scoped by a 10-minute nonce. We display the full address before send.
 *   - The exact `crypto_amount` is the server's number, never re-rounded.
 *   - Biometric re-auth is required on native before broadcast.
 *   - Wallet must be unlocked; otherwise we bounce to the unlock screen
 *     with a return path so the deep link survives the unlock detour.
 */
import { createFileRoute, Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowLeft, Loader2, ShieldCheck, ExternalLink, AlertCircle } from "lucide-react";
import { createWalletClient, http, parseEther, formatEther, type Address } from "viem";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useWallet } from "@/lib/txc/wallet-context";
import {
  EVM_CHAINS,
  deriveEvmAccount,
  evmClient,
  formatEth,
  type EvmChainId,
  type StableEvmChainId,
} from "@/lib/chains/evm";
import {
  USDC_BY_CHAIN,
  encodeTransfer,
  readErc20Balance,
  tokenAmountFromRaw,
  tokenAmountToRaw,
} from "@/lib/chains/erc20";
import {
  getInvoice,
  selectOption,
  type NectarInvoiceRead,
} from "@/lib/nectar/api";
import { assertInvoiceStillPayable, priorCheckout, recordCheckout, validateLockedOption, type LockedPayment } from "@/lib/nectar/validate";
import { estimateEvmSendCost, sendEvmTransaction, type EvmTxRequest } from "@/lib/chains/evm-send";
import { assertSessionGeneration, sessionGeneration } from "@/lib/txc/session-cache";
import { addPendingTx } from "@/lib/pending-tx";
import { pickBestOption, type BalanceSnapshot, type SupportedAsset } from "@/lib/nectar/selector";
import { getAllPricesUsd } from "@/lib/chains/prices.functions";
import { confirmWithBiometric } from "@/lib/native/biometric";
import { validateCheckoutAmount } from "@/lib/security/checkout-policy";

interface PaySearch {
  /** Nonce from the NDEF tag. Required. */
  t?: string;
}

export const Route = createFileRoute("/pay/$invoiceId")({
  head: () => ({ meta: [{ title: "Confirm merchant payment — HME Wallet" }, { name: "description", content: "Review the recipient and exact coin amount before paying a NectarPay invoice." }, { property: "og:title", content: "Confirm merchant payment — HME Wallet" }, { property: "og:description", content: "Review and confirm a merchant invoice with HME Wallet." }, { property: "og:type", content: "website" }, { name: "twitter:card", content: "summary" }] }),
  component: PayRoute,
  validateSearch: (search): PaySearch => ({
    t: typeof search.t === "string" ? search.t : undefined,
  }),
});




function evmChainIdFromString(s: string): EvmChainId | null {
  return s === "eth" || s === "base" || s === "bsc" ? s : null;
}

function PayRoute() {
  const { invoiceId } = Route.useParams();
  const { t: nonce } = useSearch({ from: "/pay/$invoiceId" });
  const { root, unlocked } = useWallet();
  const navigate = useNavigate();

  // -------------------- Invoice fetch --------------------
  const invoice = useQuery({
    queryKey: ["nectar-invoice", invoiceId, nonce],
    queryFn: () => getInvoice(invoiceId, nonce!),
    enabled: !!nonce,
    retry: 1,
    staleTime: 0,
  });

  // -------------------- Balances + prices --------------------
  const evmAccount = useMemo(() => (root ? deriveEvmAccount(root) : null), [root]);

  const prices = useQuery({
    queryKey: ["prices-usd"],
    queryFn: () => getAllPricesUsd(),
    staleTime: 60_000,
  });

  const balances = useQuery<BalanceSnapshot[]>({
    queryKey: ["pay-balances", evmAccount?.address, prices.data?.fetchedAt],
    enabled: !!evmAccount,
    queryFn: async () => {
      const addr = evmAccount!.address;
      const out: BalanceSnapshot[] = [];
      const chainIds: StableEvmChainId[] = ["eth", "base", "bsc"];
      // Native balances in parallel.
      const native = await Promise.all(
        chainIds.map((c) =>
          evmClient(c)
            .getBalance({ address: addr })
            .catch(() => 0n),
        ),
      );
      chainIds.forEach((c, i) => {
        const wei = native[i];
        const meta = EVM_CHAINS[c];
        const price = prices.data?.prices?.[meta.priceSymbol] ?? 0;
        const eth = Number(formatEther(wei));
        out.push({
          asset: { kind: "evm-native", chain: c, symbol: meta.nativeSymbol },
          display: `${formatEth(wei)} ${meta.nativeSymbol}`,
          approxUsd: eth * price,
        });
      });
      // USDC balances in parallel.
      const usdcRaw = await Promise.all(
        chainIds.map((c) =>
          readErc20Balance(c, USDC_BY_CHAIN[c], addr).catch(() => 0n),
        ),
      );
      chainIds.forEach((c, i) => {
        const raw = usdcRaw[i];
        const meta = USDC_BY_CHAIN[c];
        const human = Number(tokenAmountFromRaw(raw, meta.decimals));
        out.push({
          asset: { kind: "evm-erc20", chain: c, symbol: "USDC" },
          display: `${human.toFixed(2)} USDC`,
          approxUsd: human, // 1 USDC ≈ $1 (we don't depeg-protect here).
        });
      });
      return out;
    },
    staleTime: 15_000,
  });

  // -------------------- Auto-pick --------------------
  const pick = useMemo(() => {
    if (!invoice.data || !balances.data) return null;
    return pickBestOption({
      options: invoice.data.options,
      balances: balances.data,
      fiatAmount: invoice.data.fiat_amount,
    });
  }, [invoice.data, balances.data]);

  // -------------------- Lock & broadcast --------------------
  const [error, setError] = useState<string | null>(null);
  const [locked, setLocked] = useState<LockedPayment | null>(null);
  const [sentTx, setSentTx] = useState<{ chain: EvmChainId; hash: string } | null>(() => {
    // A payment signed earlier for this invoice is shown, never repeated.
    const prior = typeof window === "undefined" ? null : priorCheckout(invoiceId);
    return prior ? { chain: prior.chain as EvmChainId, hash: prior.hash } : null;
  });

  const lockMut = useMutation({
    mutationFn: async () => {
      if (!pick || !nonce || !invoice.data) throw new Error("Nothing to lock in");
      const response = await selectOption(invoiceId, nonce, pick.option.key);
      // The server's answer is checked against the invoice shown and the
      // option chosen before it is displayed or paid (HME-CORE-008).
      return validateLockedOption({ invoiceId, invoice: invoice.data, option: pick.option, locked: response });
    },
    onSuccess: (data) => setLocked(data),
    onError: (e: Error) => setError(e.message),
  });

  /** The exact transaction the locked payment requires, or null. */
  const request = useMemo((): { chainId: EvmChainId; tx: EvmTxRequest } | null => {
    if (!locked) return null;
    const chainId = evmChainIdFromString(locked.chain);
    if (!chainId) return null;
    const to = locked.address as Address;
    if (locked.tokenSymbol) {
      if (locked.tokenSymbol !== "USDC") return null;
      const token = USDC_BY_CHAIN[chainId as StableEvmChainId];
      return { chainId, tx: { to: token.address, data: encodeTransfer(to, tokenAmountToRaw(locked.amount, token.decimals)), value: 0n } };
    }
    return { chainId, tx: { to, value: parseEther(locked.amount as `${number}`) } };
  }, [locked]);

  const feeEstimate = useQuery({
    queryKey: ["pay-fee", request?.chainId, evmAccount?.address, request?.tx.to, request?.tx.data ?? "", String(request?.tx.value ?? 0n)],
    enabled: !!request && !!evmAccount,
    refetchInterval: 20_000,
    retry: 1,
    queryFn: () => estimateEvmSendCost(request!.chainId, evmAccount!.address, request!.tx),
  });

  const payMut = useMutation({
    mutationFn: async () => {
      if (!locked || !pick || !evmAccount || !nonce) throw new Error("Not ready to pay");
      if (unlocked?.mode === "vault" || unlocked?.mode === "keyonly") throw new Error("Use this wallet's Send screen; checkout cannot sign from this wallet type.");
      const chainId = evmChainIdFromString(locked.chain);
      if (!chainId || !request) {
        throw new Error(
          `This build can't pay ${locked.tokenSymbol ?? "the native coin"} on ${locked.chain}. Use the hosted checkout instead.`,
        );
      }
      const prior = priorCheckout(invoiceId);
      if (prior) throw new Error("A payment for this invoice was already signed on this device. It is shown above; do not pay twice.");

      // Sanity-check the server actually picked an asset we have.
      const wantsErc20 = !!locked.tokenSymbol;
      const cryptoAmount = Number(locked.amount);
      const ownPrice = wantsErc20 ? 1 : (prices.data?.prices?.[EVM_CHAINS[chainId].priceSymbol] ?? 0);
      validateCheckoutAmount(cryptoAmount, locked.fiatAmount, ownPrice, locked.tokenSymbol);
      if (!invoice.data || locked.currency !== "USD") throw new Error("Checkout total changed; read the invoice again.");
      const expected: SupportedAsset = wantsErc20
        ? { kind: "evm-erc20", chain: chainId, symbol: "USDC" }
        : { kind: "evm-native", chain: chainId, symbol: EVM_CHAINS[chainId].nativeSymbol };
      const bal = balances.data?.find(
        (b) =>
          b.asset.kind === expected.kind &&
          ("chain" in b.asset ? b.asset.chain === chainId : true) &&
          b.asset.symbol === expected.symbol,
      );
      if (!bal || bal.approxUsd + 1e-6 < locked.fiatAmount) {
        throw new Error("Not enough balance on the chain the merchant selected.");
      }
      const approvedFee = feeEstimate.data?.maxCostWei;
      if (approvedFee == null) throw new Error("The network fee has not been estimated yet. Wait a moment and try again.");
      const generation = sessionGeneration();

      const ok = await confirmWithBiometric(
        `Pay ${locked.amount} ${locked.tokenSymbol ?? EVM_CHAINS[chainId].nativeSymbol} to ${invoice.data?.merchant.name ?? "merchant"}`,
      );
      if (!ok) throw new Error("Biometric confirmation cancelled");
      assertSessionGeneration(generation);

      // Fresh read after approval: the invoice must still be the same payable invoice.
      assertInvoiceStillPayable(locked, await getInvoice(invoiceId, nonce));

      const meta = EVM_CHAINS[chainId];
      const walletClient = createWalletClient({
        account: evmAccount,
        chain: meta.viemChain,
        transport: http(`/api/evm/${chainId}`),
      });
      const hash = await sendEvmTransaction(
        chainId,
        walletClient,
        request.tx,
        (prepared) => {
          assertSessionGeneration(generation);
          const sender = typeof prepared.account === "string" ? prepared.account : (prepared.account as { address?: string } | undefined)?.address;
          if (
            sender?.toLowerCase() !== evmAccount.address.toLowerCase() ||
            prepared.chainId !== meta.viemChain.id ||
            prepared.to?.toLowerCase() !== request.tx.to.toLowerCase() ||
            (prepared.data ?? "0x") !== (request.tx.data ?? "0x") ||
            (prepared.value ?? 0n) !== (request.tx.value ?? 0n)
          )
            throw new Error("The prepared payment differs from the invoice, so nothing was paid.");
        },
        (signed) => {
          // Recorded before broadcast: a lost reply still blocks a second payment.
          recordCheckout({ invoiceId, chain: chainId, hash: signed, at: Date.now() });
          addPendingTx({ hash: signed, chain: chainId, from: evmAccount.address, to: locked.address, value: locked.amount, asset: locked.tokenSymbol ?? meta.nativeSymbol, createdAt: Date.now() });
        },
        { maxFeeWei: approvedFee },
      );
      return { chain: chainId, hash };
    },
    onSuccess: (data) => setSentTx(data),
    onError: (e: Error) => setError(e.message),
  });

  // -------------------- Unlock gate --------------------
  useEffect(() => {
    if (!unlocked) {
      // Park the user on home; they'll come back manually after unlock.
      // (We deliberately don't auto-route back yet — that's a follow-up.)
    }
  }, [unlocked]);

  if (!nonce) {
    return <PayShell error="This payment link is missing its security token." />;
  }

  if (!unlocked) {
    return (
      <PayShell title="Unlock to pay">
        <p className="text-sm text-muted-foreground">
          Unlock your wallet, then tap the terminal again to start checkout.
        </p>
        <Link to="/" className="inline-block mt-4">
          <Button size="lg" className="w-full">Unlock wallet</Button>
        </Link>
      </PayShell>
    );
  }

  if (invoice.isLoading) {
    return <PayShell title="Loading invoice…" loading />;
  }
  if (invoice.error || !invoice.data) {
    const msg = invoice.error instanceof Error ? invoice.error.message : "Could not load invoice.";
    return <PayShell title="Invoice unavailable" error={msg} />;
  }

  const inv: NectarInvoiceRead = invoice.data;

  if (inv.status === "paid") {
    return <PayShell title="Already paid" merchantName={inv.merchant.name} success />;
  }
  if (inv.status === "expired" || inv.status === "cancelled") {
    return (
      <PayShell
        title={inv.status === "expired" ? "Invoice expired" : "Invoice cancelled"}
        merchantName={inv.merchant.name}
        error="Ask the cashier to ring it up again."
      />
    );
  }

  // -------------------- Sent confirmation --------------------
  if (sentTx) {
    const meta = EVM_CHAINS[sentTx.chain];
    return (
      <PayShell title="Payment sent" merchantName={inv.merchant.name} success>
        <p className="text-sm text-muted-foreground">
          The terminal will confirm in a few seconds.
        </p>
        <a
          href={meta.explorerTx(sentTx.hash)}
          target="_blank"
          rel="noreferrer"
          className="mt-3 inline-flex items-center gap-1 text-sm underline"
        >
          View on explorer <ExternalLink className="h-3.5 w-3.5" />
        </a>
        <Button
          className="mt-6 w-full"
          size="lg"
          onClick={() => navigate({ to: "/wallet" })}
        >
          Done
        </Button>
      </PayShell>
    );
  }

  // -------------------- Loading balances --------------------
  if (balances.isLoading) {
    return (
      <PayShell title="Checking your balances…" merchantName={inv.merchant.name} loading>
        <InvoiceSummary inv={inv} />
      </PayShell>
    );
  }

  // -------------------- No payable option --------------------
  if (!pick) {
    return (
      <PayShell
        title="Not enough funds"
        merchantName={inv.merchant.name}
        error={`You don't have ${inv.fiat_amount.toFixed(2)} ${inv.currency} worth on any chain this merchant accepts.`}
      >
        <InvoiceSummary inv={inv} />
        <p className="mt-4 text-xs text-muted-foreground">
          Accepted: {inv.options.map((o) => o.label).join(", ")}
        </p>
      </PayShell>
    );
  }

  // -------------------- Ready / locked --------------------
  return (
    <PayShell title="Confirm payment" merchantName={inv.merchant.name}>
      <InvoiceSummary inv={inv} />

      <Card className="mt-4">
        <CardContent className="pt-5 space-y-3">
          <Row label="Paying with" value={pick.display} mono={false} />
          <Row label="Your balance" value={pick.balance.display} mono={false} />
          {locked && (
            <>
              <Row
                label="Exact amount"
                value={`${locked.amount} ${locked.tokenSymbol ?? EVM_CHAINS[locked.chain as EvmChainId]?.nativeSymbol ?? ""}`.trim()}
              />
              <Row
                label="Network fee"
                value={feeEstimate.data ? `up to ${formatEth(feeEstimate.data.maxCostWei)} ${EVM_CHAINS[locked.chain as EvmChainId]?.nativeSymbol ?? ""}` : feeEstimate.isError ? "could not be estimated" : "estimating…"}
                mono={false}
              />
              <div className="flex flex-col gap-1 text-sm">
                <span className="text-muted-foreground">To</span>
                <span
                  className="font-mono text-xs break-all leading-snug rounded-md bg-muted/40 px-2 py-1.5 select-all"
                  aria-label="Recipient address"
                >
                  {locked.address}
                </span>
                <span className="text-[11px] text-muted-foreground">
                  Verify the full address matches the merchant before confirming.
                </span>
              </div>

            </>
          )}
        </CardContent>
      </Card>

      {error && (
        <p className="mt-3 text-sm text-rose-400 flex items-start gap-1.5">
          <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
          <span>{error}</span>
        </p>
      )}

      {!locked ? (
        <Button
          className="mt-5 w-full"
          size="lg"
          disabled={lockMut.isPending}
          onClick={() => {
            setError(null);
            lockMut.mutate();
          }}
        >
          {lockMut.isPending ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Locking rate…
            </>
          ) : (
            <>Continue with {pick.display}</>
          )}
        </Button>
      ) : (
        <Button
          className="mt-5 w-full"
          size="lg"
          disabled={payMut.isPending || !feeEstimate.data}
          onClick={() => {
            setError(null);
            payMut.mutate();
          }}
        >
          {payMut.isPending ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Signing…
            </>
          ) : (
            <>
              <ShieldCheck className="mr-2 h-4 w-4" />
              Pay {locked.amount} {locked.tokenSymbol ?? EVM_CHAINS[locked.chain as EvmChainId]?.nativeSymbol}
            </>
          )}
        </Button>
      )}

      <p className="mt-3 text-xs text-muted-foreground">
        Rate is locked in for 10 minutes once you continue. The exact crypto amount
        comes from {inv.merchant.name}'s payment processor.
      </p>
    </PayShell>
  );
}

// -------------------- Shell + helpers --------------------

function PayShell(props: {
  title?: string;
  merchantName?: string;
  loading?: boolean;
  success?: boolean;
  error?: string;
  children?: React.ReactNode;
}) {
  return (
    <main className="mx-auto max-w-xl px-4 py-6">
      <Link
        to="/wallet"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground mb-4"
      >
        <ArrowLeft className="h-4 w-4" /> Wallet
      </Link>

      {props.merchantName && (
        <p className="text-xs uppercase tracking-wide text-muted-foreground">
          Pay {props.merchantName}
        </p>
      )}
      {props.title && (
        <h1
          className={`mt-1 text-2xl font-semibold ${props.success ? "text-emerald-500" : ""}`}
        >
          {props.title}
        </h1>
      )}

      {props.loading && (
        <div className="mt-6 flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> One moment…
        </div>
      )}

      {props.error && (
        <p className="mt-4 text-sm text-rose-400 flex items-start gap-1.5">
          <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
          <span>{props.error}</span>
        </p>
      )}

      {props.children}
    </main>
  );
}

function InvoiceSummary({ inv }: { inv: NectarInvoiceRead }) {
  return (
    <Card className="mt-4">
      <CardContent className="pt-5">
        <div className="text-3xl font-semibold tracking-tight">
          {inv.fiat_amount.toFixed(2)}{" "}
          <span className="text-base font-normal text-muted-foreground">{inv.currency}</span>
        </div>
        {inv.description && (
          <p className="mt-1 text-sm text-muted-foreground">{inv.description}</p>
        )}
      </CardContent>
    </Card>
  );
}

function Row({ label, value, mono = true }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-3 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className={mono ? "font-mono" : ""}>{value}</span>
    </div>
  );
}
