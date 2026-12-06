import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { Check, ChevronDown, Download, Eye, Key, Plus, Search, Settings2, ShieldCheck, Sparkles, Wallet } from "lucide-react";
import { useWallet } from "@/lib/txc/wallet-context";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ProfileSwitcher } from "@/components/wallet/ProfileSwitcher";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/** Switch wallets; when the session can't do it silently, ask for that wallet's password. */
function useDesktopSwitch() {
 const { profiles, switchProfile } = useWallet();
 const [busy, setBusy] = useState(false);
 const [askId, setAskId] = useState<string | null>(null);
 const [pw, setPw] = useState("");
 async function go(id: string, password?: string) {
  setBusy(true);
  try {
   const ok = await switchProfile(id, password);
   if (ok) { setAskId(null); setPw(""); toast.success("Switched wallet"); return; }
   if (password) toast.error("Wrong password for that wallet.");
   else setAskId(id);
  } finally { setBusy(false); }
 }
 const label = profiles.find(p => p.id === askId)?.label ?? "this wallet";
 const dialog = <Dialog open={askId !== null} onOpenChange={o => { if (!o) { setAskId(null); setPw(""); } }}><DialogContent><DialogHeader><DialogTitle>Unlock {label}</DialogTitle><DialogDescription>Enter the password for {label} to switch to it.</DialogDescription></DialogHeader><form onSubmit={e => { e.preventDefault(); if (askId && pw) void go(askId, pw); }} className="space-y-4"><Input type="password" autoFocus aria-label="Wallet password" autoComplete="current-password" value={pw} onChange={e => setPw(e.target.value)} /><DialogFooter><Button type="button" variant="ghost" onClick={() => { setAskId(null); setPw(""); }}>Cancel</Button><Button type="submit" disabled={busy || !pw}>Switch</Button></DialogFooter></form></DialogContent></Dialog>;
 return { busy, go, dialog };
}

export function DesktopWalletPicker() {
 const { profiles, activeProfileId, unlocked } = useWallet();
 const { busy, go, dialog } = useDesktopSwitch();
 return <div className="flex min-w-0 flex-1 items-center gap-3"><DropdownMenu><DropdownMenuTrigger asChild><Button variant="outline" title="Switch wallet" className="h-10 w-full max-w-sm min-w-0 justify-start"><Wallet className="h-4 w-4 shrink-0"/><span className="min-w-0 flex-1 truncate text-left">{unlocked?.label ?? "Wallet"}</span><ChevronDown className="h-4 w-4 shrink-0"/></Button></DropdownMenuTrigger><DropdownMenuContent align="start" className="w-80 max-w-[90vw]">{profiles.map(p=><DropdownMenuItem key={p.id} disabled={busy} onSelect={()=>{if(p.id!==activeProfileId)void go(p.id);}}><Wallet/><span className="min-w-0 flex-1 truncate">{p.label}</span>{p.id===activeProfileId&&<Check className="text-primary"/>}</DropdownMenuItem>)}<DropdownMenuSeparator/><DropdownMenuItem asChild><Link to="/desktop/wallets"><Settings2/>Manage wallets</Link></DropdownMenuItem></DropdownMenuContent></DropdownMenu><Button asChild variant="outline" className="h-10 shrink-0"><Link to="/desktop/wallet-add"><Plus className="h-4 w-4"/><span className="hidden sm:inline">Add wallet</span></Link></Button>{dialog}</div>;
}
const options = [
 {to:"/desktop/create",title:"Create a wallet",description:"A fresh seed phrase, encrypted with your existing password.",icon:Sparkles},
 {to:"/desktop/import",title:"Import a seed phrase",description:"Bring an existing wallet here without replacing another.",icon:Download},
 {to:"/desktop/vault-add",title:"Pair Cold Storage",description:"Connect an HME Vault signer. Private keys stay offline.",icon:ShieldCheck},
 {to:"/desktop/private-key",title:"Import a private key",description:"Add an encrypted WIF address to the current wallet.",icon:Key},
 {to:"/desktop/watch-add",title:"Track an address",description:"Monitor Cold Storage Coins or public addresses without keys.",icon:Eye},
] as const;
export function DesktopAddWallet(){return <><Link to="/desktop/wallets" className="text-sm text-muted-foreground">← Your wallets</Link><h1 className="mt-4 text-3xl font-semibold">Add wallet</h1><p className="mt-3 text-muted-foreground">Separate wallets. One password. Your existing wallets stay intact.</p><div className="mt-10 grid gap-4 xl:grid-cols-2">{options.map(({to,title,description,icon:Icon})=><Button key={to} variant="outline" asChild className="h-auto min-h-32 justify-start whitespace-normal p-6 text-left"><Link to={to}><Icon className="mr-4 h-6 w-6 shrink-0 text-primary"/><span className="min-w-0"><span className="block text-base font-semibold">{title}</span><span className="mt-2 block text-sm font-normal leading-relaxed text-muted-foreground">{description}</span></span></Link></Button>)}</div></>;}
export function DesktopWalletManagement(){
 const {profiles,activeProfileId,unlocked,rename,refreshProfiles}=useWallet();
 const sw=useDesktopSwitch();
 const [search,setSearch]=useState("");const [editing,setEditing]=useState<string|null>(null);const [label,setLabel]=useState("");
 return <><div className="flex flex-wrap items-start justify-between gap-4"><div><p className="text-xs font-medium uppercase text-muted-foreground">This device</p><h1 className="mt-2 text-3xl font-semibold">Your wallets</h1><p className="mt-3 text-sm text-muted-foreground">Independent wallets, kept together in your desktop workspace.</p></div><Button asChild><Link to="/desktop/wallet-add"><Plus/>Add wallet</Link></Button></div><div className="mt-10 flex flex-wrap items-center justify-between gap-4 border-b border-border pb-5"><h2 className="text-lg font-semibold">Wallet library <span className="ml-2 text-sm font-normal text-muted-foreground">{profiles.length}</span></h2><div className="relative w-64 max-w-full"><Search className="absolute left-3 top-3 h-4 w-4 text-muted-foreground"/><Input aria-label="Search wallets" placeholder="Search wallets" value={search} onChange={e=>setSearch(e.target.value)} className="pl-9"/></div></div><div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr className="border-b border-border text-xs text-muted-foreground"><th className="py-4">Wallet</th><th className="py-4">Signing</th><th className="py-4 text-right">Actions</th></tr></thead><tbody>{profiles.filter(p=>p.label.toLowerCase().includes(search.toLowerCase())).map(p=><tr key={p.id} className="border-b border-border"><td className="min-w-48 py-6 pr-4"><div className="flex items-center gap-3"><span className="rounded-md bg-muted p-3"><Wallet className="h-5 w-5 text-primary"/></span><div className="min-w-0"><p className="break-words font-semibold">{p.label}</p>{p.id===activeProfileId&&<span className="text-xs text-primary">Active wallet</span>}</div></div></td><td className="py-6 pr-3 text-muted-foreground">{p.mode==="vault"?"Cold Storage · QR":p.mode==="keyonly"?"Imported keys":"Seed phrase"}</td><td className="py-6 text-right"><div className="flex justify-end gap-2"><Button variant="ghost" size="sm" onClick={()=>{setEditing(p.id);setLabel(p.label);}}>Rename</Button><Button variant="outline" size="sm" disabled={sw.busy||p.id===activeProfileId} onClick={()=>void sw.go(p.id)}>{p.id===activeProfileId?<><Check className="h-3 w-3"/>Selected</>:"Open"}</Button></div></td></tr>)}</tbody></table></div>{editing&&<form className="mt-6 flex max-w-xl gap-3" onSubmit={async e=>{e.preventDefault();if(!label.trim())return;if(editing===activeProfileId)rename(label.trim());else{const {renameStoredWallet}=await import("@/lib/txc/storage");renameStoredWallet(label.trim(),editing);refreshProfiles();}setEditing(null);toast.success("Wallet renamed");}}><Input aria-label="Wallet name" value={label} onChange={e=>setLabel(e.target.value)} maxLength={40}/><Button disabled={!label.trim()}>Save</Button><Button variant="ghost" type="button" onClick={()=>setEditing(null)}>Cancel</Button></form>}<section className="mt-10 border-t border-border pt-6"><h2 className="text-lg font-semibold">Inside {unlocked?.label}</h2><div className="mt-4 flex flex-wrap gap-3"><Button asChild variant="outline"><Link to="/desktop/shared">Shared wallets & tap cards</Link></Button><Button asChild variant="outline"><Link to="/desktop/watch-add">Track an address</Link></Button><Button asChild variant="outline"><Link to="/desktop/private-key">Import private key</Link></Button></div></section><section className="mt-10 border-t border-border pt-6"><h2 className="mb-3 text-lg font-semibold">Remove from this device</h2><ProfileSwitcher presentation="desktop-management"/></section>{sw.dialog}</>;
}
