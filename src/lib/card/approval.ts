/**
 * One gate before a card change that lets the card spend, or before this
 * device signs a transfer: a fresh fingerprint / Face ID check in the native
 * app. On the web and in the extension the wallet password that unlocked the
 * wallet is the gate, the same rule every Send in HME Wallet follows.
 */
import { confirmWithBiometric } from "@/lib/native/biometric";

export const CHANGE_NOT_APPROVED = "Not changed — the fingerprint / Face ID check didn't pass.";
export const PAYMENT_NOT_APPROVED =
  "Cancelled — the fingerprint / Face ID check didn't pass. Nothing was sent.";

export function approveCardAction(reason: string): Promise<boolean> {
  return confirmWithBiometric(reason);
}
