/**
 * One fresh owner check before this device signs a transfer out of a card
 * pocket, lets a card spend again, or overrides the removal rules. In the
 * native app that is fingerprint / Face ID when it is set up on the phone,
 * and the wallet password otherwise, so a phone without biometrics can still
 * manage its cards. On the web and in the extension the wallet password that
 * unlocked the wallet is the gate, the same rule every Send in HME Wallet
 * follows.
 */
import { confirmWithBiometric, isBiometricAvailable } from "@/lib/native/biometric";
import { isNative } from "@/lib/native/platform";
import { unlockWallet } from "@/lib/txc/storage";

export const CHANGE_NOT_APPROVED = "Not changed — the owner check didn't pass.";
export const PAYMENT_NOT_APPROVED = "Cancelled — the owner check didn't pass. Nothing was sent.";

/** Ask for the wallet password and check it against the unlocked wallet's envelope. */
async function approveWithPassword(reason: string): Promise<boolean> {
  if (typeof window === "undefined") return false;
  const pw = window.prompt(`${reason}\n\nEnter your wallet password to confirm.`);
  if (!pw) return false;
  try {
    const w = await unlockWallet(pw);
    return !!w;
  } catch {
    return false;
  }
}

export async function approveCardAction(reason: string): Promise<boolean> {
  if (!isNative()) return true;
  let biometric = false;
  try {
    biometric = await isBiometricAvailable();
  } catch {
    biometric = false;
  }
  if (biometric) return confirmWithBiometric(reason);
  return approveWithPassword(reason);
}
