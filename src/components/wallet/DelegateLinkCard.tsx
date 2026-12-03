/**
 * Approval screen for an `hm-link-delegate` code (Seeds Exchange). The user
 * picks "give access" (instant trades, spending key shared) or "approve every
 * trade" (watch-only, each trade confirmed in the wallet).
 */
import { useEffect, useState } from "react";
import { Loader2, ShieldAlert, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useWallet } from "@/lib/txc/wallet-context";
import {
  fetchDelegateManifest,
  isLinkedElsewhereError,
  LinkedElsewhereError,
  submitDelegate,
  type DelegateManifest,
  type DelegateMode,
} from "@/lib/xpub-link/delegate";
import { useExchangeFeaturesAllowed } from "@/lib/native/capabilities";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { verifyWalletPassword } from "@/lib/txc/storage";
import { EXTRA_CHAIN_LABEL } from "@/lib/xpub-link/delegate-keys";

const CHAIN_LABEL: Record<string, string> = {
  TXC: "TXC / TSD",
  ISK: "ISK",
  BTC: "BTC",
  LTC: "LTC",
  EVM: "ETH / Base / BNB / Zero Chill",
};

/** Relay and site error codes, in plain words. Nothing is shared when these happen. */
export function friendlyLinkError(code: string): string {
  const known: Record<string, string> = {
    invalid_protocol_body: "The wallet's safety check refused to send this link request. Nothing was shared.",
    untrusted_url: "That link points somewhere the wallet won't connect to.",
    upstream_unreachable: "Couldn't reach the site. Try again in a moment.",
    expired: "This link code has expired. Make a fresh one on the site and try again.",
    payload_too_large: "This link request is too large to send. Nothing was shared.",
  };
  return known[code] ?? code;
}

export function DelegateLinkCard({ manifestUrl, onDone }: { manifestUrl: string; onDone?: () => void }) {
  const { unlocked, activeProfileId } = useWallet();
  const allowed = useExchangeFeaturesAllowed();
  const [manifest, setManifest] = useState<DelegateManifest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [linkedAccount, setLinkedAccount] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<DelegateMode | null>(null);
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  // Seeds said this wallet is linked to a different Seeds account.
  const [elsewhere, setElsewhere] = useState(false);
  const [moveAck, setMoveAck] = useState(false);

  useEffect(() => {
    let live = true;
    setLoadError(null);
    fetchDelegateManifest(manifestUrl)
      .then((m) => live && setManifest(m))
      .catch((e: Error) => live && setLoadError(friendlyLinkError(e.message)));
    return () => {
      live = false;
    };
  }, [manifestUrl]);

  if (!allowed) return <p className="text-xs text-muted-foreground">Trading links aren't available in this version of the app.</p>;
  if (loadError) return <p className="text-xs text-destructive">{loadError}</p>;
  if (done) return <p className="text-sm text-emerald-500">{done}</p>;
  if (!manifest)
    return (
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="h-3 w-3 animate-spin" /> Reading link…
      </p>
    );

  const account = manifest.account;
  const canAccess = manifest.modes.includes("access");
  const canApprove = manifest.modes.includes("approve");
  const extras = manifest.extraChains.map((c) => EXTRA_CHAIN_LABEL[c]).join(", ");
  const update = manifest.replaces;
  const added = (update?.addedExtraChains ?? []).map((c) => EXTRA_CHAIN_LABEL[c]).join(", ");

  async function approve() {
    if (!manifest || !mode || !unlocked?.mnemonic) return;
    setBusy(true);
    setError(null);
    try {
      const moveLink = elsewhere;
      if ((mode === "access" || moveLink) && !await verifyWalletPassword(password, activeProfileId)) throw new Error("Wrong wallet password.");
      setPassword("");
      let rec;
      try {
        rec = await submitDelegate({ manifest, mode, mnemonic: unlocked.mnemonic, passphrase: unlocked.passphrase ?? "", moveLink });
      } catch (e) {
        if (isLinkedElsewhereError((e as Error).message)) {
          setLinkedAccount(e instanceof LinkedElsewhereError ? e.linkedAccount : null);
          if (moveLink) throw new Error(`${manifest.appName} can't move links yet. Sign into the other ${manifest.appName} account and stop Honest Money's access there, then try again.`);
          setElsewhere(true);
          setMoveAck(false);
          return;
        }
        throw e;
      }
      setDone(
        update
          ? `Updated. ${rec.appName}'s link on Trading pocket ${rec.account} now covers ${added ? `${added} as well` : "the same coins"}. Same pocket and addresses, so no coins moved.`
          : mode === "access"
          ? `Linked. ${rec.appName} can now trade from your Trading pocket. Revoke it any time from the Trading pocket card.`
          : `Linked. ${rec.appName} will send each trade to your wallet for approval.`,
      );
      onDone?.();
    } catch (e) {
      setError(friendlyLinkError((e as Error).message));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4 rounded-lg border border-border p-4">
      <div className="flex items-start gap-2">
        <ShieldCheck className="mt-0.5 h-4 w-4 text-emerald-500" />
        <div>
          <p className="text-sm font-semibold">
            {update ? `Update your ${manifest.appName} link` : `How should ${manifest.appName} trade for you?`}
          </p>
          {update && (
            <p className="mt-1 text-xs text-muted-foreground">
              This wallet is already linked to {manifest.appName} on Trading pocket {account}. This replaces that
              link{added ? ` and adds ${added}` : ""}. Same pocket and addresses, so no coins move.
              {update.mode === "access" ? ` ${manifest.appName} already holds this pocket's keys, so only “Give access” is offered.` : ""}
              {update.mode === "approve" && !manifest.modes.includes("approve") ? ` Your current ${manifest.appName} link approves each trade. Re-linking changes it to full access, which shares this pocket's keys with ${manifest.appName}.` : ""}
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            Verified honest.money ecosystem site ({manifest.host}). Trades use a separate Trading pocket
            (branch {account}, reserved for this site by honest.money). Your main wallet is never shared.
          </p>
          {manifest.reusesRevoked && (
            <p className="mt-1 text-xs text-muted-foreground">
              You revoked {manifest.appName} from Trading pocket {account} before. Linking again uses that same pocket
              and addresses. {manifest.appName} kept the old keys when you revoked, so only “Give access” is offered.
            </p>
          )}
          {account !== manifest.requestedAccount && (
            <p className="mt-1 text-xs text-muted-foreground">
              Branch {manifest.requestedAccount} was already used on this wallet, so the next branch honest.money
              reserved for {manifest.appName} is used instead.
            </p>
          )}
          {manifest.purpose && <p className="mt-1 text-xs text-muted-foreground">“{manifest.purpose}”</p>}
          {manifest.chains.length > 0 && (
            <p className="mt-1 text-xs text-muted-foreground">
              Chains: {manifest.chains.map((c) => CHAIN_LABEL[c] ?? c).join(" · ")}
            </p>
          )}
          {extras && (
            <p className="mt-1 text-xs text-muted-foreground">
              With “Give access”, {manifest.appName} can also trade from your {extras} Trading pockets (same branch{" "}
              {account}). Honest Money doesn't show these coins; you see and move them on {manifest.appName}.
            </p>
          )}
        </div>
      </div>

      <div className="grid gap-2">
        {canAccess && (
        <button
          type="button"
          onClick={() => {
            setMode("access");
            setAck(false);
          }}
          className={`rounded-md border p-3 text-left ${mode === "access" ? "border-primary bg-primary/5" : "border-border"}`}
        >
          <p className="text-sm font-medium">Give {manifest.appName} access</p>
          <p className="text-xs text-muted-foreground">Instant trades. No pop-ups.</p>
          <p className="mt-1 flex items-center gap-1 text-xs text-destructive">
            <ShieldAlert className="h-3 w-3" /> {manifest.appName} can spend anything you put in your Trading pocket until you revoke.
          </p>
        </button>
        )}
        {canApprove && (
        <button
          type="button"
          onClick={() => {
            setMode("approve");
            setAck(false);
          }}
          className={`rounded-md border p-3 text-left ${mode === "approve" ? "border-primary bg-primary/5" : "border-border"}`}
        >
          <p className="text-sm font-medium">Approve every trade</p>
          <p className="text-xs text-muted-foreground">
            {manifest.appName} holds no key. Each trade shows up in your wallet and you tap to approve it. Slower, but
            nothing moves without you.
          </p>
          {extras && <p className="mt-1 text-xs text-muted-foreground">Covers only the coins listed above, not {extras}.</p>}
        </button>
        )}
      </div>

      {mode && (
        <label className="flex items-start gap-2 text-xs">
          <Checkbox checked={ack} onCheckedChange={(v) => setAck(v === true)} />
          <span>
            {mode === "access"
              ? `I understand ${manifest.appName} can move the coins in my Trading pocket. Revoking moves them back, and only this site can ever link that pocket again.${extras ? ` Honest Money can't move ${extras} back, so I'll move those out on ${manifest.appName} before revoking.` : ""}`
              : `I'll approve or decline each ${manifest.appName} trade myself.`}
          </span>
        </label>
      )}

      {elsewhere && (
        <div className="space-y-2 rounded-md border border-destructive/50 bg-destructive/5 p-3">
          <p className="flex items-center gap-1 text-sm font-medium text-destructive">
            <ShieldAlert className="h-4 w-4" /> This wallet is linked to a different {manifest.appName} account.
          </p>
          <p className="text-xs text-muted-foreground">
            Move the link to the account you're signed into now? {manifest.appName} cuts off the other account, deletes its
            copy of the keys, cancels its waiting trades and emails both accounts. Nothing is linked yet.
          </p>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
            <dt className="text-muted-foreground">Linked now to</dt>
            <dd className="break-all font-mono">{linkedAccount ?? "not shown by the site"}</dd>
            <dt className="text-muted-foreground">Would move to</dt>
            <dd className="break-all font-mono font-semibold">{manifest.accountLabel ?? "not shown by the site"}</dd>
          </dl>
          {manifest.accountLabel ? (
            <p className="text-xs text-muted-foreground">
              Only continue if "{manifest.accountLabel}" is your account. If someone asked you to do this, stop.
            </p>
          ) : (
            <p className="text-xs text-destructive">
              {manifest.appName} doesn't show which account you're signed into, so the link can't be moved. Sign into the other
              account and stop Honest Money's access there instead.
            </p>
          )}
          <label className="flex items-start gap-2 text-xs">
            <Checkbox checked={moveAck} onCheckedChange={(v) => setMoveAck(v === true)} />
            <span>I understand the other account loses access.</span>
          </label>
        </div>
      )}
      {error && <p className="text-xs text-destructive">{error}</p>}
      {(mode === "access" || elsewhere) && <div className="space-y-2"><Label htmlFor="delegate-password">Wallet password</Label><Input id="delegate-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></div>}
      <Button type="button" disabled={!mode || !ack || busy || !unlocked?.mnemonic || ((mode === "access" || elsewhere) && !password) || (elsewhere && (!moveAck || !manifest.accountLabel))} onClick={approve} className="w-full">
        {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
        {elsewhere ? "Move the link to this account" : mode === "access" ? "Give access" : mode === "approve" ? "Link (approve each trade)" : "Pick an option"}
      </Button>
    </div>
  );
}
