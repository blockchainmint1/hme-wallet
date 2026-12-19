import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Fingerprint } from "lucide-react";
import { readWalletStartupState, type WalletStartupState } from "@/lib/txc/storage";
import { downloadExtensionZip } from "@/lib/extension-download";
import { useWallet } from "@/lib/txc/wallet-context";
import { StartOverButton } from "@/components/wallet/StartOverDialog";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import {
  disableBiometric,
  getBiometricStatus,
  unlockWithBiometric,
  BiometricInvalidatedError,
} from "@/lib/native/biometric";

/** Resolve once the app is visible and focused (Android drops prompts otherwise). */
function waitForForeground(): Promise<void> {
  const ready = () => document.visibilityState === "visible" && document.hasFocus();
  if (ready()) return new Promise((r) => setTimeout(r, 250));
  return new Promise((resolve) => {
    const check = () => {
      if (!ready()) return;
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
      clearInterval(timer);
      setTimeout(resolve, 250);
    };
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    const timer = setInterval(check, 300);
  });
}

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "HME Wallet — self-custodial multi-chain" },
      {
        name: "description",
        content:
          "Open an HME wallet in seconds. A self-custodial wallet for TEXITcoin (TXC), Iskander Coin (ISK), Zero Chill Units (ZCU), and EVM Stablecoins. Your keys stay on your device.",
      },
      { property: "og:title", content: "HME Wallet — self-custodial multi-chain" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
      {
        property: "og:description",
        content: "A self-custodial wallet for TEXITcoin (TXC), Iskander Coin (ISK), Zero Chill Units (ZCU), and EVM Stablecoins.",
      },
    ],
  }),
  component: Home,
});

function Home() {
  const navigate = useNavigate();
  const { unlock, unlocked } = useWallet();
  const [walletState, setWalletState] = useState<WalletStartupState | "checking">("checking");
  const exists = walletState === "present";
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [bio, setBio] = useState<{ available: boolean; enabled: boolean }>({
    available: false,
    enabled: false,
  });
  const [postUpdate, setPostUpdate] = useState(false);

  useEffect(() => {
    // Set by applyWebUpdate() right before the hard reload: the reload wipes
    // the in-memory session key, so the wallet locks. Tell the user this was
    // an update, not a sign-out.
    try {
      if (window.sessionStorage.getItem("hme.postUpdate")) {
        window.sessionStorage.removeItem("hme.postUpdate");
        setPostUpdate(true);
      }
    } catch {
      /* noop */
    }
    try {
      setWalletState(readWalletStartupState());
    } catch {
      // Blocked browser storage is not evidence that the device is empty.
      setWalletState("unreadable");
    }
    getBiometricStatus().then(setBio).catch(() => undefined);
    // Hide the native launch splash once we've mounted the unlock UI so users
    // never see a flash of unstyled content. No-op on web.
    void import("@/lib/native/ui").then(({ hideSplash }) => hideSplash());
  }, []);

  useEffect(() => {
    if (unlocked) navigate({ to: "/wallet" });
  }, [unlocked, navigate]);

  // Android only shows the fingerprint sheet when the app is truly in front.
  // Asking while it is still resuming leaves a request that never answers, so
  // we wait for the screen to be visible and focused, and a request left over
  // from a trip to the background never blocks a fresh one.
  const bioAttempt = useRef(0);
  const [bioBusy, setBioBusy] = useState(false);
  const tryBiometric = useCallback(async () => {
    const attempt = ++bioAttempt.current;
    setError(null);
    setBioBusy(true);
    try {
      await waitForForeground();
      if (attempt !== bioAttempt.current) return;
      const pw = await unlockWithBiometric();
      if (attempt !== bioAttempt.current || !pw) return;
      setBusy(true);
      const ok = await unlock(pw);
      if (!ok) {
        await disableBiometric();
        setBio((s) => ({ ...s, enabled: false }));
        setError("Your password changed. Use your password, then turn fingerprint unlock on again in Settings.");
      } else navigate({ to: "/wallet" });
    } catch (e) {
      if (attempt !== bioAttempt.current) return;
      if (e instanceof BiometricInvalidatedError) setBio((s) => ({ ...s, enabled: false }));
      setError(e instanceof Error ? e.message : "Use your password.");
    } finally {
      if (attempt === bioAttempt.current) {
        setBioBusy(false);
        setBusy(false);
      }
    }
  }, [unlock, navigate]);

  // Auto-prompt once on landing, and again whenever the app comes back to the
  // front while still locked.
  useEffect(() => {
    if (!exists || !bio.enabled) return;
    if (!unlocked) void tryBiometric();
    let wasHidden = false;
    const onVis = () => {
      if (document.visibilityState === "hidden") {
        wasHidden = true;
        return;
      }
      if (wasHidden && !unlockedRef.current) {
        wasHidden = false;
        void tryBiometric();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exists, bio.enabled]);
  const unlockedRef = useRef(unlocked);
  unlockedRef.current = unlocked;

  async function onUnlock(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const ok = await unlock(password);
    setBusy(false);
    if (!ok) setError("Wrong password.");
    else navigate({ to: "/wallet" });
  }

  // Belt-and-suspenders navigation. Prefer the router once React is hydrated;
  // the native static shell also has a tiny fallback script for pre-hydration
  // taps. Do not bypass the router on Capacitor when React is alive.
  const goImport = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      void navigate({ to: "/import" }).catch(() => window.location.assign("/import"));
    },
    [navigate],
  );
  const goCreate = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      void navigate({ to: "/create" }).catch(() => window.location.assign("/create"));
    },
    [navigate],
  );

  const goImportKey = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      void navigate({ to: "/import-key" }).catch(() => window.location.assign("/import-key"));
    },
    [navigate],
  );


  return (
    <main className="mx-auto max-w-3xl px-4 pt-16 pb-12">
      <header className="text-center mb-12">
        <img
          src="/icon-512.webp"
          alt="Honest Money Ecosystem"
          width={64}
          height={64}
          className="mx-auto mb-5 h-16 w-16 rounded-2xl shadow-lg shadow-amber-900/40"
        />

        <h1 className="text-4xl sm:text-5xl font-bold tracking-tight">honest.money</h1>
        <p className="mt-3 text-muted-foreground max-w-xl mx-auto">
          A self-custodial wallet for TEXITcoin (TXC), Iskander Coin (ISK), Zero
          Chill Units (ZCU), EVM's, and so much more. Your seed phrase stays on your
          device, encrypted with your password.
        </p>
      </header>

      {walletState === "checking" ? (
        <Card className="border-border/60" role="status" aria-live="polite">
          <CardHeader>
            <CardTitle>Checking for your wallet…</CardTitle>
            <CardDescription>One moment while we check this device.</CardDescription>
          </CardHeader>
        </Card>
      ) : walletState === "unreadable" ? (
        <Card className="border-border/60" role="alert">
          <CardHeader>
            <CardTitle>We couldn&apos;t check for your wallet</CardTitle>
            <CardDescription>
              Nothing has been changed. Reload to try again before importing or creating a wallet.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button type="button" className="w-full" onClick={() => window.location.reload()}>
              Try again
            </Button>
          </CardContent>
        </Card>
      ) : exists ? (
        <Card className="border-border/60">
          <CardHeader>
            <CardTitle>Unlock your wallet</CardTitle>
            <CardDescription>
              {postUpdate
                ? "Updated to the latest version. For security, updates lock the wallet — unlock to pick up right where you left off."
                : "Enter the password you set when this wallet was created."}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={onUnlock} className="space-y-4">
              <Input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Wallet password"
                autoFocus
                autoComplete="current-password"
              />
              {error && <p className="text-sm text-destructive">{error}</p>}
              <div className="grid grid-cols-3 gap-2">
                <Button type="submit" disabled={busy || !password} className="w-full">
                  {busy ? "Unlocking…" : "Unlock"}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={tryBiometric}
                  disabled={busy || !bio.enabled}
                  className="w-full px-0"
                  aria-label="Unlock with fingerprint"
                  title={bio.enabled ? "Unlock with fingerprint" : "Fingerprint unlock is off — turn it on in Settings"}
                >
                  <Fingerprint className="h-4 w-4" />
                </Button>
                <a
                  href="/import"
                  data-native-route="/import"
                  onClick={goImport}
                  className={buttonVariants({ variant: "outline", className: "w-full justify-center px-2" })}
                  title="Import a different wallet"
                >
                  <span className="truncate">Import</span>
                </a>
              </div>
            </form>
            <div className="mt-4 text-center">
              <StartOverButton
                onErased={() => {
                  setWalletState("empty");
                  setError(null);
                  setPassword("");
                }}
              />
            </div>
          </CardContent>
        </Card>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <Card className="border-border/60 hover:border-primary/60 transition-colors">
              <CardHeader>
                <CardTitle>I already have a wallet</CardTitle>
                <CardDescription>
                  Already use the old TXC Wallet app? Open it, write down your 12 / 24-word seed,
                  and import it here.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <a href="/import" data-native-route="/import" onClick={goImport} className={buttonVariants({ className: "w-full" })}>Import seed phrase</a>
              </CardContent>
            </Card>

            <Card className="border-border/60 hover:border-primary/60 transition-colors">
              <CardHeader>
                <CardTitle>Create a new wallet</CardTitle>
                <CardDescription>
                  Generate a fresh 24-word seed phrase. You'll back it up on the next screen.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <a href="/create" data-native-route="/create" onClick={goCreate} className={buttonVariants({ variant: "secondary", className: "w-full" })}>Create new wallet</a>
              </CardContent>
            </Card>
          </div>

          <Card className="mt-4 border-border/60 hover:border-primary/60 transition-colors">
            <CardHeader>
              <CardTitle>I only have a private key</CardTitle>
              <CardDescription>
                Import a single WIF key (TXC, ISK, LTC or DOGE) — no seed phrase. One key, one
                address, and you keep your own backup of the key.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <a
                href="/import-key"
                data-native-route="/import-key"
                onClick={goImportKey}
                className={buttonVariants({ variant: "outline", className: "w-full" })}
              >
                Import private key
              </a>
            </CardContent>
          </Card>
        </>
      )}

      {(exists || walletState === "empty") && (
        <>
          <IosInstallHint />

          <section className="mt-12 rounded-xl border border-border/60 bg-card/40 p-5 text-sm text-muted-foreground">
            <h2 className="font-semibold text-foreground mb-2">Also available as a browser extension</h2>
            <p className="mb-3">
              The same wallet — same seed phrase, same engine — as a Chrome extension. Works in
              Chrome, Edge, Brave, Arc, and Opera.
            </p>
            <Button type="button" variant="secondary" onClick={downloadExtensionZip}>
              Download the browser extension
            </Button>
            <ol className="mt-3 list-decimal pl-5 space-y-1">
              <li>Unzip the downloaded file.</li>
              <li>Open <code>chrome://extensions</code> in your browser.</li>
              <li>Enable <strong>Developer mode</strong> (toggle in the top-right).</li>
              <li>Click <strong>Load unpacked</strong> and select the unzipped folder.</li>
            </ol>
            <p className="mt-3">
              <Link to="/chrome" className="text-foreground underline underline-offset-4">
                Full install guide, with troubleshooting →
              </Link>
            </p>
          </section>
        </>
      )}

    </main>
  );
}

function IosInstallHint() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const ua = window.navigator.userAgent;
    const isIos = /iPhone|iPad|iPod/.test(ua);
    const isSafari = /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
    const standalone =
      window.matchMedia?.("(display-mode: standalone)").matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true;
    const nativeOrExt =
      window.location.protocol === "capacitor:" ||
      window.location.protocol === "chrome-extension:";
    setShow(isIos && isSafari && !standalone && !nativeOrExt);
  }, []);
  if (!show) return null;
  return (
    <section className="mt-12 rounded-xl border border-border/60 bg-card/40 p-5 text-sm text-muted-foreground">
      <h2 className="font-semibold text-foreground mb-2">On iPhone? Add it to your Home Screen</h2>
      <p className="mb-3">
        The web version is always up to date — no app store, no downloads. Add it to your Home
        Screen and it opens like an app.
      </p>
      <ol className="list-decimal pl-5 space-y-1">
        <li>
          Tap the <strong>Share</strong> button in Safari (the square with an arrow).
        </li>
        <li>
          Scroll down and tap <strong>Add to Home Screen</strong>.
        </li>
        <li>
          Tap <strong>Add</strong>. Done — the honest.money icon is now on your Home Screen.
        </li>
      </ol>
      <p className="mt-3 border-t border-border/60 pt-3">
        One thing to know: the Home Screen app keeps its own wallet, separate from Safari. Open it
        once and import your seed phrase — Settings &rarr; Backup shows it again if you need it.
        After that it just works, and always loads the latest version.
      </p>
    </section>

  );
}
