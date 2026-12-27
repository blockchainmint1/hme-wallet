/**
 * One card action at a time across every tab and window of this wallet on
 * this device, so two pages can never sign for the same pocket, change the
 * same card, or write the same journal at once. Web Locks are required: a
 * browser without them (none that run this app) gets a refusal, never an
 * unguarded run, because the promise the card rules make depends on it.
 */
export async function exclusively<T>(key: string, fn: () => Promise<T>): Promise<T | "busy"> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks) throw new Error("This browser cannot coordinate card actions between tabs, so nothing was done. Use a current Chrome, Safari or Firefox.");
  return locks.request(key, { ifAvailable: true }, async (lock) => (lock ? fn() : "busy"));
}

/** The lock for one card's actions. */
export const cardLockKey = (cardId: string) => `hme:card:${cardId}`;
/** The lock for linking a card to this owner (pocket numbers are handed out in order). */
export const linkLockKey = (owner: string) => `hme:cards:link:${owner}`;
