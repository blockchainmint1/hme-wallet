import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { QrScanButton } from "@/components/wallet/QrScanButton";
import {
  decodeWif,
  defaultKindFor,
  looksLikeEthereumKey,
  EVM_WALLET_LABEL,
  EVM_WALLET_URL,
  type DecodedWif,
  type WifAddressKind,
} from "@/lib/wif/decode";
import { addWifWallet } from "@/lib/wif/store";
import { addKeyOnlyWalletAlongside, buildKeyOnlyWallet, listWalletProfiles } from "@/lib/txc/storage";
import { saveManagedSeedWallet } from "@/lib/txc/managed-seed-save";
import { saveSession } from "@/lib/txc/session-cache";
import { useWallet } from "@/lib/txc/wallet-context";
import { assessPassword } from "@/lib/security/password-strength";
import { rootFromSeed } from "@/lib/txc/wallet";
import { toast } from "sonner";

export const Route = createFileRoute("/import-key")({
  head: () => ({
    meta: [
      { title: "Import a private key — HME Wallet" },
      {
        name: "description",
        content:
          "Set up an HME wallet from a single WIF private key — no seed phrase required. The key is encrypted on your device with your password.",
      },
      { property: "og:title", content: "Import a private key — HME Wallet" },
      {
        property: "og:description",
        content: "Set up a wallet from a WIF private key. No seed phrase required.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: ImportKeyPage,
});

function ImportKeyPage() {
  const navigate = useNavigate();
  const { loadFromMemory } = useWallet();
  const [wif, setWif] = useState("");
  const [kind, setKind] = useState<WifAddressKind | null>(null);
  const [label, setLabel] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Does this device already hold a wallet? Read after hydration, never during
  // the server render, so the two renders agree.
  const [existing, setExisting] = useState(false);

  useEffect(() => {
    setExisting(listWalletProfiles().length > 0);
  }, []);

  const decoded = useMemo<DecodedWif | null>(() => {
    if (!wif.trim()) return null;
    try {
      return decodeWif(wif);
    } catch {
      return null;
    }
  }, [wif]);

  const wifError = useMemo(() => {
    if (!wif.trim()) return null;
    try {
      decodeWif(wif);
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : "Invalid WIF";
    }
  }, [wif]);

  // An Ethereum key is a sibling app's job, so its error carries a link.
  const ethKeyLike = useMemo(() => looksLikeEthereumKey(wif), [wif]);

  const effectiveKind: WifAddressKind | null = decoded
    ? kind && decoded.addresses[kind]
      ? kind
      : defaultKindFor(decoded)
    : null;

  const verdict = assessPassword(password);
  // A wallet already exists: this key becomes a NEW wallet next to it, and the
  // password typed below must match the one that wallet uses. Nothing is
  // ever replaced.
  const adding = existing;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!decoded || !effectiveKind) return;
    const address = decoded.addresses[effectiveKind];
    if (!address) {
      setError("Selected address type isn't available for this key.");
      return;
    }
    // Decide add-versus-first-wallet from live storage at submit time, never
    // from state captured when the form mounted.
    const add = listWalletProfiles().length > 0;
    if (!add) {
      if (!verdict.ok) {
        setError(verdict.message);
        return;
      }
      if (password !== confirm) {
        setError("Passwords don't match.");
        return;
      }
    }
    setBusy(true);
    setError(null);
    try {
      const wallet = buildKeyOnlyWallet(label.trim() || "Imported keys");
      // Adding verifies the typed password against the wallet already here and
      // then stores the new one in its own profile; a first wallet on a clean
      // device keeps the password just typed.
      const usedPassword = add
        ? await addKeyOnlyWalletAlongside(wallet, password)
        : await saveManagedSeedWallet(wallet, false, false, password);
      // Derive the same anchor root the context will hold, so the WIF is
      // encrypted with the wallet's wrapping key from the very first save.
      const bin = atob(wallet.anchor ?? "");
      const anchor = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) anchor[i] = bin.charCodeAt(i);
      const root = rootFromSeed(anchor);
      await addWifWallet(
        {
          label: label.trim(),
          chain: decoded.chain,
          kind: effectiveKind,
          address,
          compressed: decoded.compressed,
          wif: wif.trim(),
        },
        root,
      );
      await loadFromMemory(wallet);
      // Cache the password with the new session so a full page reload right
      // after importing keys doesn't hit the lock screen.
      await saveSession(wallet, usedPassword);
      toast.success(add ? "Key-only wallet added" : "Key-only wallet created");
      await navigate({ to: "/wallet" });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Import failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto max-w-xl px-4 py-8">
      <Link to="/" className="text-sm text-muted-foreground hover:text-foreground">
        ← Back
      </Link>
      <h1 className="mt-3 text-2xl font-bold">Import a private key</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Set up a wallet from a single WIF private key — no seed phrase needed. The key is
        encrypted on this device with the password you choose.
      </p>

      <div className="mt-4 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 text-amber-200 p-3 text-xs">
        <ShieldAlert className="h-4 w-4 mt-0.5 shrink-0" />
        <div>
          A key-only wallet is <strong>one address per key</strong>: no address rotation, no
          multi-chain recovery, and nothing to write down but the raw key itself. Keep your own
          backup of the WIF — losing it loses the funds. A seed-phrase wallet is safer if you have
          the choice.
        </div>
      </div>

      {adding && (
        <div className="mt-3 flex items-start gap-2 rounded-md border border-primary/40 bg-primary/10 p-3 text-xs">
          <ShieldAlert className="h-4 w-4 mt-0.5 shrink-0" />
          <div>
            This device already holds a wallet. Your key will be added as a{" "}
            <strong>new wallet next to it</strong> — nothing that exists now is replaced — and it
            uses the same password, so enter that password below.
          </div>
        </div>
      )}

      <form onSubmit={submit}>
        <Card className="mt-5">
          <CardHeader>
            <CardTitle>Private key</CardTitle>
            <CardDescription>
              TEXITcoin, IskanderCoin, Litecoin or Dogecoin — Ethereum keys go to{" "}
              <a
                className="underline underline-offset-2"
                href={EVM_WALLET_URL}
                target="_blank"
                rel="noreferrer"
              >
                {EVM_WALLET_LABEL}
              </a>
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div>
              <Label htmlFor="wif">WIF</Label>
              <div className="mt-1 flex gap-2">
                <Input
                  id="wif"
                  value={wif}
                  onChange={(e) => setWif(e.target.value)}
                  placeholder="Paste WIF..."
                  className="font-mono flex-1"
                  autoComplete="off"
                  spellCheck={false}
                  type="password"
                />
                <QrScanButton onScan={(raw) => setWif(raw.trim())} />
              </div>
              {wifError && (
                <p className="mt-1 text-xs text-destructive flex items-start gap-1">
                  <AlertTriangle className="h-3 w-3 mt-0.5 shrink-0" />
                  <span>
                    {wifError}
                    {ethKeyLike && (
                      <>
                        {" "}
                        <a
                          className="underline underline-offset-2"
                          href={EVM_WALLET_URL}
                          target="_blank"
                          rel="noreferrer"
                        >
                          Open {EVM_WALLET_LABEL}
                        </a>
                      </>
                    )}
                  </span>
                </p>
              )}
            </div>

            {decoded && (
              <>
                <div>
                  <Label>Detected</Label>
                  <p className="mt-1 text-sm">
                    <span className="font-semibold">{decoded.chain.toUpperCase()}</span>{" "}
                    <span className="text-muted-foreground">
                      ({decoded.compressed ? "compressed" : "uncompressed"})
                    </span>
                  </p>
                </div>

                <div>
                  <Label>Address type</Label>
                  <div className="mt-2 grid gap-2">
                    {(["bip84", "bip49", "bip44"] as const).map((k) => {
                      const addr = decoded.addresses[k];
                      if (!addr) return null;
                      const active = effectiveKind === k;
                      return (
                        <button
                          key={k}
                          type="button"
                          onClick={() => setKind(k)}
                          className={`text-left rounded-md border px-3 py-2 transition-colors ${
                            active ? "border-primary bg-primary/10" : "border-border hover:bg-accent"
                          }`}
                        >
                          <div className="text-xs uppercase tracking-wide text-muted-foreground">
                            {k === "bip84"
                              ? "Native SegWit"
                              : k === "bip49"
                                ? "Wrapped SegWit"
                                : "Legacy"}
                          </div>
                          <div className="font-mono text-xs break-all">{addr}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <Label htmlFor="label">Label (optional)</Label>
                  <Input
                    id="label"
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder={`${decoded.chain.toUpperCase()} · Imported`}
                    className="mt-1"
                    maxLength={40}
                  />
                </div>
              </>
            )}
          </CardContent>
        </Card>

        <Card className="mt-4">
          <CardHeader>
            <CardTitle>{adding ? "Your wallet password" : "Wallet password"}</CardTitle>
            <CardDescription>
              {adding
                ? "Confirms the password the wallet on this device uses. Your new wallet will use the same one."
                : "Encrypts the private key on this device. It cannot be recovered if you forget it."}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div>
              <Label htmlFor="pw">Password</Label>
              <Input
                id="pw"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="mt-1"
                autoComplete="new-password"
              />
              {!adding && password && !verdict.ok && (
                <p className="mt-1 text-xs text-destructive">{verdict.message}</p>
              )}
              {!adding && password && verdict.ok && (
                <p className="mt-1 text-xs text-muted-foreground">
                  Strength: <span className="text-foreground">{verdict.label}</span>
                </p>
              )}
            </div>
            {!adding && (
              <div>
                <Label htmlFor="pw2">Confirm password</Label>
                <Input
                  id="pw2"
                  type="password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  className="mt-1"
                  autoComplete="new-password"
                />
              </div>
            )}
          </CardContent>
        </Card>

        {error && (
          <div className="mt-4 text-sm text-destructive flex items-center gap-1">
            <AlertTriangle className="h-4 w-4" /> {error}
          </div>
        )}

        <Button
          type="submit"
          className="mt-4 w-full"
          disabled={
            busy ||
            !decoded ||
            !effectiveKind ||
            !password ||
            (!adding && !confirm)
          }
        >
          {busy
            ? "Saving..."
            : adding
              ? "Add key-only wallet"
              : "Create key-only wallet"}
        </Button>
      </form>
    </main>
  );
}
