-- Tap cards: remediation of audit hme-wallet_845da97 (HME-NFC-001/002/006/007/009/010).
--
-- 001  Owner requests are single-use by (owner, nonce): the nonce is part of the
--      signed message, so its identity does not depend on how the signature
--      text happens to be encoded. The 0004 table keyed on a signature digest
--      is replaced (it was never deployed).
-- 002  card_claim_payment: one atomic step that re-checks the card is active and
--      turned on, stamps the attempt time, and refuses while another attempt is
--      in flight, right before the service signs. attempt_at is also what the
--      recheck grace period runs from (009).
-- 006  One live card per UID (a removed card's UID can be linked again), one
--      pocket per owner for all time, one pocket address ever, and card_link
--      creates the card and its key in one transaction with the next pocket number.
-- 007  card_kill makes the lifecycle change and the key deletion one checked
--      transaction; a killed card can never be turned back on; the service's
--      fallback sweep is journaled before it is broadcast.
-- 009  tsd_valid records the token layer's verdict on a paid tap.
-- 010  nfc_pocket_spends: what the service just spent from a pocket, kept in the
--      database rather than in one process's memory.

-- ---------- 001: single-use owner requests, keyed on the signed nonce ----------
DROP TABLE IF EXISTS public.nfc_owner_requests;
CREATE TABLE public.nfc_owner_requests (
  owner text NOT NULL,
  nonce text NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner, nonce)
);
CREATE INDEX nfc_owner_requests_seen_idx ON public.nfc_owner_requests(seen_at);
GRANT ALL ON public.nfc_owner_requests TO service_role;
ALTER TABLE public.nfc_owner_requests ENABLE ROW LEVEL SECURITY;

-- ---------- 002 / 009: payment attempts ----------
ALTER TABLE public.nfc_card_payments ADD COLUMN IF NOT EXISTS attempt_at timestamptz;
ALTER TABLE public.nfc_card_payments ADD COLUMN IF NOT EXISTS tsd_valid boolean;

-- Called by the service immediately before it signs a payment. Locks the card
-- row so a turn-off, a kill or another claim cannot interleave.
--   ok               the attempt is stamped; sign and submit now
--   card_off         the card is not active or is turned off: decline the row
--   not_pending      the row is not a pending, unattempted payment
--   busy             another attempt on this card is still in flight
CREATE OR REPLACE FUNCTION public.card_claim_payment(p_payment_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE p public.nfc_card_payments%ROWTYPE; c public.nfc_cards%ROWTYPE;
BEGIN
  SELECT * INTO p FROM public.nfc_card_payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND OR p.status <> 'pending' OR p.txid IS NOT NULL THEN RETURN 'not_pending'; END IF;
  SELECT * INTO c FROM public.nfc_cards WHERE id = p.card_id FOR UPDATE;
  IF NOT FOUND OR c.status <> 'active' OR c.enabled = false THEN RETURN 'card_off'; END IF;
  IF EXISTS (
    SELECT 1 FROM public.nfc_card_payments o
    WHERE o.card_id = c.id AND o.id <> p.id AND o.status = 'pending'
      AND (o.txid IS NOT NULL OR (o.attempt_at IS NOT NULL AND o.attempt_at > now() - interval '2 minutes'))
  ) THEN RETURN 'busy'; END IF;
  IF p.attempt_at IS NOT NULL AND p.attempt_at > now() - interval '2 minutes' THEN RETURN 'busy'; END IF;
  UPDATE public.nfc_card_payments SET attempt_at = now() WHERE id = p.id;
  RETURN 'ok';
END $$;
REVOKE ALL ON FUNCTION public.card_claim_payment(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.card_claim_payment(uuid) TO service_role;

-- ---------- 006: uniqueness ----------
-- Refuse to continue if two live cards already share a pocket: that needs a
-- person, not a migration, to decide which card keeps it.
DO $$
DECLARE dup text;
BEGIN
  SELECT string_agg(format('%s/%s', owner_address, pocket_account), ', ') INTO dup
  FROM (SELECT owner_address, pocket_account FROM public.nfc_cards GROUP BY 1, 2 HAVING count(*) > 1) d;
  IF dup IS NOT NULL THEN RAISE EXCEPTION 'nfc_cards: duplicate owner/pocket assignments must be resolved first: %', dup; END IF;
  SELECT string_agg(pocket_address, ', ') INTO dup
  FROM (SELECT pocket_address FROM public.nfc_cards GROUP BY 1 HAVING count(*) > 1) d;
  IF dup IS NOT NULL THEN RAISE EXCEPTION 'nfc_cards: duplicate pocket addresses must be resolved first: %', dup; END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS nfc_cards_owner_pocket_once ON public.nfc_cards(owner_address, pocket_account);
CREATE UNIQUE INDEX IF NOT EXISTS nfc_cards_pocket_address_once ON public.nfc_cards(pocket_address);
-- A UID is unique among cards that are not removed, so a removed card can be linked again.
ALTER TABLE public.nfc_cards DROP CONSTRAINT IF EXISTS nfc_cards_uid_hash_key;
CREATE UNIQUE INDEX IF NOT EXISTS nfc_cards_live_uid_once ON public.nfc_cards(uid_hash) WHERE status <> 'killed';

-- Create a card and its key together. The caller names the pocket number it
-- derived; it must be the owner's next one (every number ever used counts,
-- removed cards included), so a pocket whose key the service once held is
-- never handed out twice.
CREATE OR REPLACE FUNCTION public.card_link(
  p_owner text, p_uid_hash text, p_uid_hint text, p_label text,
  p_pocket_account integer, p_pocket_address text, p_return_address text,
  p_pin_hash text, p_pin_salt text, p_per_tap_usd numeric, p_daily_usd numeric,
  p_telegram_code text, p_enc_key text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE next_index integer; new_id uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('nfc_cards:' || p_owner));
  SELECT coalesce(max(pocket_account) + 1, 0) INTO next_index FROM public.nfc_cards WHERE owner_address = p_owner;
  IF p_pocket_account <> next_index THEN RAISE EXCEPTION 'pocket_index_stale' USING ERRCODE = 'P0001'; END IF;
  INSERT INTO public.nfc_cards (owner_address, uid_hash, uid_hint, label, pocket_account, pocket_address, return_address,
    pin_hash, pin_salt, pin_rule, pin_above_usd, per_tap_usd, daily_usd, telegram_code, enabled)
  VALUES (p_owner, p_uid_hash, p_uid_hint, p_label, p_pocket_account, p_pocket_address, p_return_address,
    p_pin_hash, p_pin_salt, 'always', 0, p_per_tap_usd, p_daily_usd, p_telegram_code, true)
  RETURNING id INTO new_id;
  INSERT INTO public.nfc_card_keys (card_id, enc_key) VALUES (new_id, p_enc_key);
  RETURN new_id;
END $$;
REVOKE ALL ON FUNCTION public.card_link(text, text, text, text, integer, text, text, text, text, numeric, numeric, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.card_link(text, text, text, text, integer, text, text, text, text, numeric, numeric, text, text) TO service_role;

-- ---------- 007: checked shutdown, no resurrection, journaled fallback sweep ----------
CREATE OR REPLACE FUNCTION public.nfc_cards_no_resurrect()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'killed' AND (NEW.status <> 'killed' OR NEW.enabled = true) THEN
    RAISE EXCEPTION 'A removed card cannot be turned back on';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS nfc_cards_no_resurrect ON public.nfc_cards;
CREATE TRIGGER nfc_cards_no_resurrect BEFORE UPDATE ON public.nfc_cards FOR EACH ROW EXECUTE FUNCTION public.nfc_cards_no_resurrect();

-- Shut a card down for good: status, enabled, Telegram code, waiting approvals
-- and the key, in one transaction. Returns true when the card is now killed
-- (also when it already was), raises on any failure.
CREATE OR REPLACE FUNCTION public.card_kill(p_card_id uuid, p_owner text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE c public.nfc_cards%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.nfc_cards WHERE id = p_card_id AND owner_address = p_owner FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Card not found'; END IF;
  IF EXISTS (SELECT 1 FROM public.nfc_card_payments WHERE card_id = c.id AND status = 'pending') THEN
    RAISE EXCEPTION 'A tap on this card is still being sent';
  END IF;
  UPDATE public.nfc_cards SET status = 'killed', enabled = false, telegram_code = NULL, updated_at = now() WHERE id = c.id;
  UPDATE public.nfc_card_payments SET status = 'declined', reason = 'Card removed', decided_at = now() WHERE card_id = c.id AND status = 'approval';
  DELETE FROM public.nfc_card_keys WHERE card_id = c.id;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.card_kill(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.card_kill(uuid, text) TO service_role;

CREATE TABLE IF NOT EXISTS public.nfc_card_sweeps (
  txid text PRIMARY KEY,
  card_id uuid NOT NULL,
  pocket_address text NOT NULL,
  to_address text NOT NULL,
  tsd_units bigint NOT NULL,
  hex text NOT NULL,
  status text NOT NULL DEFAULT 'submitting',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS nfc_card_sweeps_card_idx ON public.nfc_card_sweeps(card_id, created_at DESC);
GRANT ALL ON public.nfc_card_sweeps TO service_role;
ALTER TABLE public.nfc_card_sweeps ENABLE ROW LEVEL SECURITY;

-- ---------- 010: what the service just spent from each pocket ----------
CREATE TABLE IF NOT EXISTS public.nfc_pocket_spends (
  txid text PRIMARY KEY,
  pocket_address text NOT NULL,
  hex text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS nfc_pocket_spends_pocket_idx ON public.nfc_pocket_spends(pocket_address, created_at DESC);
GRANT ALL ON public.nfc_pocket_spends TO service_role;
ALTER TABLE public.nfc_pocket_spends ENABLE ROW LEVEL SECURITY;
