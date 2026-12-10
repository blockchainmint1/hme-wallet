import { useState } from "react";
import { AlertTriangle } from "lucide-react";
import { useWallet } from "@/lib/txc/wallet-context";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export const START_OVER_PHRASE = "ERASE ALL";

/**
 * Forgotten password escape hatch. Every wallet on this device shares one
 * password, so starting over erases all of them. Funds stay on the
 * blockchain; only each wallet's seed phrase brings it back.
 */
export const START_OVER_TAPS = 5;

export function StartOverButton({ onErased, className }: { onErased?: () => void; className?: string }) {
  const [open, setOpen] = useState(false);
  const [taps, setTaps] = useState(0);
  const left = START_OVER_TAPS - taps;
  function tap() {
    const next = taps + 1;
    if (next >= START_OVER_TAPS) { setTaps(0); setOpen(true); }
    else setTaps(next);
  }
  return (
    <>
      <button
        type="button"
        onClick={tap}
        className={className ?? "text-sm font-bold text-red-600 underline underline-offset-2 hover:text-red-500 dark:text-red-500"}
      >
        Forgot your password? Erase this device and start over
        {taps > 0 && <span className="block text-xs font-semibold">Tap {left} more time{left === 1 ? "" : "s"} to continue</span>}
      </button>
      <StartOverDialog open={open} onOpenChange={setOpen} onErased={onErased} />
    </>
  );
}

export function StartOverDialog({
  open,
  onOpenChange,
  onErased,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onErased?: () => void;
}) {
  const { profiles, eraseAll } = useWallet();
  const [step, setStep] = useState<1 | 2>(1);
  const [hasSeeds, setHasSeeds] = useState(false);
  const [othersGone, setOthersGone] = useState(false);
  const [noUndo, setNoUndo] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);

  const reset = () => { setStep(1); setHasSeeds(false); setOthersGone(false); setNoUndo(false); setTyped(""); };
  const close = (v: boolean) => { if (!v) reset(); onOpenChange(v); };
  const count = profiles.length;
  const ready = hasSeeds && othersGone && noUndo && typed.trim().toUpperCase() === START_OVER_PHRASE;

  async function erase() {
    if (!ready) return;
    setBusy(true);
    try { await eraseAll(); } finally { setBusy(false); }
    close(false);
    onErased?.();
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-destructive">
            <AlertTriangle className="h-5 w-5 shrink-0" /> Erase every wallet on this device?
          </DialogTitle>
          <DialogDescription>
            Your password can't be recovered — not by us, not by anyone. The only way forward is to wipe this
            device and import your wallets again from their seed phrases.
          </DialogDescription>
        </DialogHeader>

        {step === 1 ? (
          <div className="space-y-3 text-sm">
            <div className="rounded-md border border-destructive/50 bg-destructive/10 p-3 text-destructive">
              <p className="font-semibold">
                Do you have OTHER wallets tied to this password? You're about to wipe them ALL.
              </p>
              <p className="mt-1">
                Every wallet on this device uses the same password, so we can't erase just one.
                {count > 0 ? ` This device holds ${count} wallet${count === 1 ? "" : "s"}:` : ""}
              </p>
              {count > 0 && (
                <ul className="mt-2 list-disc pl-5">
                  {profiles.map((p) => (
                    <li key={p.id}>
                      {p.label}
                      {p.mode === "vault" ? " (Vault — re-pair from your Vault)" : p.mode === "keyonly" ? " (private key)" : ""}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <p>
              Your coins are <strong>not</strong> stored on this device — they live on the blockchain. Erasing is safe
              <strong> only if</strong> you have the 12 or 24-word seed phrase (or private key) written down for
              <strong> every</strong> wallet listed above. Without it, that wallet's money is gone for good.
            </p>
            <p className="text-muted-foreground">
              Before you go on: try every password you might have used, and check your password manager.
            </p>
            <DialogFooter className="gap-2">
              <Button type="button" variant="outline" onClick={() => close(false)}>Cancel — keep my wallets</Button>
              <Button type="button" variant="destructive" onClick={() => setStep(2)}>I understand, continue</Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-3 text-sm">
            <label className="flex items-start gap-2">
              <Checkbox checked={hasSeeds} onCheckedChange={(v) => setHasSeeds(v === true)} className="mt-0.5" />
              <span>I have the seed phrase or private key written down for <strong>every</strong> wallet on this device.</span>
            </label>
            <label className="flex items-start gap-2">
              <Checkbox checked={othersGone} onCheckedChange={(v) => setOthersGone(v === true)} className="mt-0.5" />
              <span>I understand <strong>{count > 1 ? `all ${count} wallets` : "every wallet"}</strong> on this device will be erased, not just one.</span>
            </label>
            <label className="flex items-start gap-2">
              <Checkbox checked={noUndo} onCheckedChange={(v) => setNoUndo(v === true)} className="mt-0.5" />
              <span>I understand this can't be undone, and Honest Money can't restore anything for me.</span>
            </label>
            <div>
              <label htmlFor="start-over-confirm" className="mb-1 block">
                Type <span className="font-mono font-semibold">{START_OVER_PHRASE}</span> to confirm
              </label>
              <Input
                id="start-over-confirm"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                data-1p-ignore
                data-lpignore="true"
              />
            </div>
            <DialogFooter className="gap-2">
              <Button type="button" variant="outline" onClick={() => close(false)}>Cancel — keep my wallets</Button>
              <Button type="button" variant="destructive" disabled={!ready || busy} onClick={erase}>
                {busy ? "Erasing…" : "Erase everything and start over"}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
