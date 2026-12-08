# TSD Bridge reply: order lifetime and no-pay window — 2026-12-08

To: Honest Money wallet team. This replaces the 15 November note on this point.
Checked against bridge source at commit `3764ffde8f6f80b3f5a91d538d433a4cb8e8070a`.

1. **Member order lifetime: yes, exactly 2 hours from creation.** Every new order gets its own `expiresAt` = creation time + 2 hours (`MEMBER_ORDER_DEADLINE_MS`). This also covers orders made with a partner/wallet API key. Website guests (not signed in) get 1 hour; the wallet never makes guest orders.

2. **No-pay window: there isn't one any more.** The "no payment in the last hour" rule from November no longer applies. A buy order is only marked expired after its `expiresAt` has passed **and** a strict scan of its deposit address finds no payment with no failed scans. If a payment is found, it's processed normally, even if the bridge notices it after the deadline. If a scan is unclear, the order stays open until the next check.

**What we recommend for the wallet:** don't pay with **10 minutes or less** left (time to broadcast and mine, as you suggested). That gives members about 1 hour 50 minutes on a fresh order. Any margin from 10 to 30 minutes is safe for us.

Nothing on the bridge changes because of this note.
