import { getSessionPassword } from "./session-cache";
import { readWalletStartupState, saveWallet, saveWalletToNewProfile, type UnlockedWallet } from "./storage";

/** Shown when a first-time save finds a wallet already on this device; forms offer "start over" next to it. */
export const WALLET_EXISTS_MESSAGE =
  "A wallet already exists on this device. Unlock it and use Add wallet to keep it and add another. Forgot your password? You can erase this device and start over below.";
export const WALLET_UNREADABLE_MESSAGE =
  "A saved wallet record on this device can't be read, so a new wallet can't be set up over it. Nothing was changed. Try again, or erase this device and start over below.";

/** Add intent is immutable; missing/expired credentials must never select replacement. */
export function managedSeedPassword(add: boolean, unlocked: boolean, initialPassword: string): string {
  if (add) {
    const password = getSessionPassword();
    if (!unlocked || !password) throw new Error("Your session has locked. Go back, unlock your wallet, and try again.");
    return password;
  }
  // Any saved wallet anywhere on the device, readable or not, blocks first-time setup.
  const state = readWalletStartupState();
  if (state === "present") throw new Error(WALLET_EXISTS_MESSAGE);
  if (state === "unreadable") throw new Error(WALLET_UNREADABLE_MESSAGE);
  return initialPassword;
}

export async function saveManagedSeedWallet(wallet: UnlockedWallet, add: boolean, unlocked: boolean, initialPassword: string): Promise<string> {
  // Read again at the save boundary, never from form-mount state.
  const password = managedSeedPassword(add, unlocked, initialPassword);
  if (add) await saveWalletToNewProfile(wallet, password);
  else await saveWallet(wallet, password);
  return password;
}