import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** Telegram approval limits. The PIN is asked on every tap; that is not a choice here. */
export function LimitsEditor({
  perTap,
  daily,
  onSave,
}: {
  perTap: number;
  daily: number;
  onSave: (perTapUsd: number, dailyUsd: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [p, setP] = useState(String(perTap));
  const [d, setD] = useState(String(daily));
  if (!open)
    return (
      <div className="flex items-start justify-between gap-2">
        <div className="space-y-0.5 text-xs text-muted-foreground">
          <p>PIN: every tap</p>
          <p>
            Telegram approval: {perTap > 0 ? `over $${perTap} a tap` : "every tap"} · over ${daily} a day
          </p>
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setP(String(perTap));
            setD(String(daily));
            setOpen(true);
          }}
        >
          Edit
        </Button>
      </div>
    );
  const pn = Number(p);
  const dn = Number(d);
  const valid = p !== "" && d !== "" && Number.isFinite(pn) && Number.isFinite(dn) && pn >= 0 && dn >= 0;
  return (
    <div className="space-y-3 rounded-md bg-muted p-3">
      <p className="font-mono text-xs uppercase text-muted-foreground">Ask me on Telegram over</p>
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <Label htmlFor="card-per-tap" className="text-xs">$ per tap</Label>
          <Input id="card-per-tap" className="h-11 text-base" inputMode="decimal" value={p} onChange={(e) => setP(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="card-daily" className="text-xs">$ per day</Label>
          <Input id="card-daily" className="h-11 text-base" inputMode="decimal" value={d} onChange={(e) => setD(e.target.value)} />
        </div>
      </div>
      <p className="text-xs text-muted-foreground">$0 = ask for every spend. Taps under these amounts go through with just the PIN.</p>
      <div className="grid grid-cols-2 gap-2">
        <Button size="sm" variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
        <Button size="sm" disabled={!valid} onClick={() => { onSave(pn, dn); setOpen(false); }}>Save</Button>
      </div>
    </div>
  );
}
