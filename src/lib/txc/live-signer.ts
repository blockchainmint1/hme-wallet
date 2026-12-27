/**
 * The one root key the app is allowed to sign with right now.
 *
 * A send screen captures `root` in a closure. If the wallet locks, switches
 * profile or is deleted while a biometric prompt or a network call is open,
 * that closure still holds the old key. Every builder asks here before it
 * signs, so a stale closure fails instead of spending from a wallet the user
 * no longer has open. Outside the app (tests, server code, the extension's
 * own unlock flow) nothing is registered and the check stays off.
 */
import { SessionChangedError } from "./session-cache";

let live: object | null = null;
let armed = false;

/** Called by the wallet context whenever the unlocked root changes (null on lock). */
export function setLiveSigner(root: object | null): void {
  live = root;
  armed = true;
}

/** Throws unless `root` is the root the app currently has unlocked. */
export function assertLiveSigner(root: object): void {
  if (!armed) return;
  if (root === live) return;
  throw new SessionChangedError();
}

/** Test hook: forget any registration so builders run unguarded again. */
export function resetLiveSignerForTests(): void {
  live = null;
  armed = false;
}
