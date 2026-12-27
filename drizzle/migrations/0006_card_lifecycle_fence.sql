-- Tap cards: remediation of audit hme-wallet_1a7b52f (HME-NFC-002/005/007/009/010).
--
-- 002  One authoritative lifecycle per card, in the database:
--      * nfc_cards.lifecycle_version moves on every on/off, removal lock,
--        approver change and kill, so a worker holding an older view cannot
--        finish on its behalf.
--      * nfc_cards.removing_since is the removal lock: while set, the card is
--        off, cannot be turned on, and no payment can be claimed.
--      * card_claim_payment hands out a fenced attempt token (uuid) and the
--        lifecycle version it saw; every later write to that attempt carries the
--        token and changes a row only if it still holds it. An off card is
--        handled inside the claim (declined when unclaimed, 'busy' when another
--        worker's attempt is live), never from a stale read.
--      * card_set_enabled / card_begin_removal / card_keep make the state
--        change and the cancellation of waiting taps one transaction, and
--        report every pending row as in flight (the same rule card_kill uses).
--      * card_approve_payment / card_decline_payment check the approver, the
--        card's state and the request's age under the card's row lock.
-- 005  card_kill re-checks the pocket binding the owner signed at the moment it
--      mutates, and refuses while an unreconciled fallback sweep exists.
-- 007  nfc_card_sweeps keeps the exact inputs and a status machine
--      (submitting / sent / confirmed / not_sent / rejected / uncertain) so a
--      later override reconciles the earlier attempt instead of building anew.
-- 009  nfc_card_payments.invoice_nonce lets the service re-read the invoice at
--      execution time; tsd_verdict_at records when the token verdict was read.
-- 010  nfc_pocket_spends becomes a reservation written BEFORE submission, with
--      the inputs it holds and a status (reserving / submitted / rejected /
--      sent), so a conflict releases one reservation rather than all of them
--      and age alone never releases an unresolved one.

-- ---------- lifecycle ----------
ALTER TABLE public.nfc_cards ADD COLUMN IF NOT EXISTS lifecycle_version integer NOT NULL DEFAULT 0;
ALTER TABLE public.nfc_cards ADD COLUMN IF NOT EXISTS removing_since timestamptz;

ALTER TABLE public.nfc_card_payments ADD COLUMN IF NOT EXISTS attempt_token uuid;
ALTER TABLE public.nfc_card_payments ADD COLUMN IF NOT EXISTS lifecycle_version integer;
ALTER TABLE public.nfc_card_payments ADD COLUMN IF NOT EXISTS invoice_nonce text;
ALTER TABLE public.nfc_card_payments ADD COLUMN IF NOT EXISTS tsd_verdict_at timestamptz;

-- A removed card cannot come back, and a card under removal cannot be turned on.
CREATE OR REPLACE FUNCTION public.nfc_cards_no_resurrect()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'killed' AND (NEW.status <> 'killed' OR NEW.enabled = true) THEN
    RAISE EXCEPTION 'A removed card cannot be turned back on';
  END IF;
  IF NEW.removing_since IS NOT NULL AND NEW.enabled = true THEN
    RAISE EXCEPTION 'A card being removed cannot be turned on';
  END IF;
  RETURN NEW;
END $$;

-- Cancel what has not started on a card: taps waiting for a Telegram OK and
-- pending rows no attempt has claimed (or whose claim has expired without a
-- txid). Rows with a txid, or a live claim, keep their reservation.
CREATE OR REPLACE FUNCTION public.card_cancel_waiting(p_card_id uuid, p_reason text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.nfc_card_payments SET status = 'declined', reason = p_reason, decided_at = now()
    WHERE card_id = p_card_id AND status = 'approval';
  UPDATE public.nfc_card_payments SET status = 'declined', reason = p_reason, decided_at = now()
    WHERE card_id = p_card_id AND status = 'pending' AND txid IS NULL
      AND (attempt_at IS NULL OR attempt_at < now() - interval '2 minutes');
END $$;

-- Every pending row counts: a payment is in flight until it is paid, failed or declined.
CREATE OR REPLACE FUNCTION public.card_in_flight(p_card_id uuid)
RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT count(*)::integer FROM public.nfc_card_payments WHERE card_id = p_card_id AND status = 'pending';
$$;

-- Turn a card on or off. Returns {ok, enabled, in_flight, lifecycle}.
CREATE OR REPLACE FUNCTION public.card_set_enabled(p_card_id uuid, p_owner text, p_enabled boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE c public.nfc_cards%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.nfc_cards WHERE id = p_card_id AND owner_address = p_owner FOR UPDATE;
  IF NOT FOUND OR c.status = 'killed' THEN RAISE EXCEPTION 'Card not found'; END IF;
  IF p_enabled AND c.removing_since IS NOT NULL THEN RAISE EXCEPTION 'This card is being removed and cannot be turned on'; END IF;
  IF p_enabled AND c.pin_hash IS NULL THEN RAISE EXCEPTION 'Set a PIN before activating the card'; END IF;
  UPDATE public.nfc_cards SET enabled = p_enabled, lifecycle_version = lifecycle_version + 1, updated_at = now() WHERE id = c.id;
  IF NOT p_enabled THEN PERFORM public.card_cancel_waiting(c.id, 'Card turned off'); END IF;
  RETURN jsonb_build_object('ok', true, 'enabled', p_enabled, 'in_flight', public.card_in_flight(c.id), 'lifecycle', c.lifecycle_version + 1);
END $$;
REVOKE ALL ON FUNCTION public.card_set_enabled(uuid, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.card_set_enabled(uuid, text, boolean) TO service_role;

-- The removal lock: off, cannot be turned on, no new claims, waiting taps cancelled.
-- Idempotent. Returns {ok, in_flight, lifecycle, removing_since}.
CREATE OR REPLACE FUNCTION public.card_begin_removal(p_card_id uuid, p_owner text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE c public.nfc_cards%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.nfc_cards WHERE id = p_card_id AND owner_address = p_owner FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Card not found'; END IF;
  IF c.status = 'killed' THEN RETURN jsonb_build_object('ok', true, 'in_flight', 0, 'lifecycle', c.lifecycle_version, 'removing_since', c.removing_since); END IF;
  UPDATE public.nfc_cards
    SET enabled = false, removing_since = coalesce(removing_since, now()), lifecycle_version = lifecycle_version + 1, updated_at = now()
    WHERE id = c.id;
  PERFORM public.card_cancel_waiting(c.id, 'Card being removed');
  SELECT * INTO c FROM public.nfc_cards WHERE id = c.id;
  RETURN jsonb_build_object('ok', true, 'in_flight', public.card_in_flight(c.id), 'lifecycle', c.lifecycle_version, 'removing_since', c.removing_since);
END $$;
REVOKE ALL ON FUNCTION public.card_begin_removal(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.card_begin_removal(uuid, text) TO service_role;

-- The owner changed their mind: the lock is released; the card stays off.
CREATE OR REPLACE FUNCTION public.card_keep(p_card_id uuid, p_owner text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE c public.nfc_cards%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.nfc_cards WHERE id = p_card_id AND owner_address = p_owner FOR UPDATE;
  IF NOT FOUND OR c.status = 'killed' THEN RAISE EXCEPTION 'Card not found'; END IF;
  UPDATE public.nfc_cards SET removing_since = NULL, lifecycle_version = lifecycle_version + 1, updated_at = now() WHERE id = c.id;
  RETURN jsonb_build_object('ok', true, 'lifecycle', c.lifecycle_version + 1);
END $$;
REVOKE ALL ON FUNCTION public.card_keep(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.card_keep(uuid, text) TO service_role;

-- ---------- fenced payment claim ----------
-- Called by the service immediately before it signs a payment. Locks the card
-- first, then the row, so it never interleaves with a turn-off, a removal lock
-- or a kill. Returns {result, token, lifecycle}:
--   ok           the attempt is stamped with a fresh token; sign and submit now,
--                and write every later change to this attempt WHERE attempt_token = token
--   card_off     the card is not active, is turned off or is being removed; an
--                unclaimed row was declined here, in this transaction
--   busy         another attempt on this card is still in flight, or this row is
--                held by a live claim of another worker (nothing was changed)
--   not_pending  the row is not a pending, unattempted payment
DROP FUNCTION IF EXISTS public.card_claim_payment(uuid);
CREATE OR REPLACE FUNCTION public.card_claim_payment(p_payment_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE p public.nfc_card_payments%ROWTYPE; c public.nfc_cards%ROWTYPE; t uuid;
BEGIN
  SELECT * INTO p FROM public.nfc_card_payments WHERE id = p_payment_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('result', 'not_pending'); END IF;
  SELECT * INTO c FROM public.nfc_cards WHERE id = p.card_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('result', 'card_off'); END IF;
  SELECT * INTO p FROM public.nfc_card_payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND OR p.status <> 'pending' OR p.txid IS NOT NULL THEN RETURN jsonb_build_object('result', 'not_pending'); END IF;
  IF c.status <> 'active' OR c.enabled = false OR c.removing_since IS NOT NULL THEN
    IF p.attempt_at IS NOT NULL AND p.attempt_at > now() - interval '2 minutes' THEN
      RETURN jsonb_build_object('result', 'busy');
    END IF;
    UPDATE public.nfc_card_payments SET status = 'declined', reason = 'Card is turned off in the wallet', decided_at = now()
      WHERE id = p.id AND status = 'pending' AND txid IS NULL;
    RETURN jsonb_build_object('result', 'card_off');
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.nfc_card_payments o
    WHERE o.card_id = c.id AND o.id <> p.id AND o.status = 'pending'
      AND (o.txid IS NOT NULL OR (o.attempt_at IS NOT NULL AND o.attempt_at > now() - interval '2 minutes'))
  ) THEN RETURN jsonb_build_object('result', 'busy'); END IF;
  IF p.attempt_at IS NOT NULL AND p.attempt_at > now() - interval '2 minutes' THEN RETURN jsonb_build_object('result', 'busy'); END IF;
  t := gen_random_uuid();
  UPDATE public.nfc_card_payments SET attempt_at = now(), attempt_token = t, lifecycle_version = c.lifecycle_version WHERE id = p.id;
  RETURN jsonb_build_object('result', 'ok', 'token', t, 'lifecycle', c.lifecycle_version);
END $$;
REVOKE ALL ON FUNCTION public.card_claim_payment(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.card_claim_payment(uuid) TO service_role;

-- ---------- Telegram approvals, under the card's lock ----------
-- Returns ok | not_allowed | not_open | expired | card_off.
CREATE OR REPLACE FUNCTION public.card_approve_payment(p_payment_id uuid, p_chat_id bigint, p_ttl_seconds integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE p public.nfc_card_payments%ROWTYPE; c public.nfc_cards%ROWTYPE;
BEGIN
  SELECT * INTO p FROM public.nfc_card_payments WHERE id = p_payment_id;
  IF NOT FOUND THEN RETURN 'not_open'; END IF;
  SELECT * INTO c FROM public.nfc_cards WHERE id = p.card_id FOR UPDATE;
  IF NOT FOUND OR NOT (p_chat_id = ANY (c.approver_chat_ids)) THEN RETURN 'not_allowed'; END IF;
  SELECT * INTO p FROM public.nfc_card_payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_open'; END IF;
  IF p.status <> 'approval' THEN RETURN 'not_open'; END IF;
  IF p.created_at < now() - make_interval(secs => p_ttl_seconds) THEN
    UPDATE public.nfc_card_payments SET status = 'declined', reason = 'Approval timed out', decided_at = now() WHERE id = p.id;
    RETURN 'expired';
  END IF;
  IF c.status <> 'active' OR c.enabled = false OR c.removing_since IS NOT NULL THEN
    UPDATE public.nfc_card_payments SET status = 'declined', reason = 'Card is turned off in the wallet', decided_at = now() WHERE id = p.id;
    RETURN 'card_off';
  END IF;
  UPDATE public.nfc_card_payments SET status = 'pending', lifecycle_version = c.lifecycle_version WHERE id = p.id;
  RETURN 'ok';
END $$;
REVOKE ALL ON FUNCTION public.card_approve_payment(uuid, bigint, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.card_approve_payment(uuid, bigint, integer) TO service_role;

CREATE OR REPLACE FUNCTION public.card_decline_payment(p_payment_id uuid, p_chat_id bigint)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE p public.nfc_card_payments%ROWTYPE; c public.nfc_cards%ROWTYPE;
BEGIN
  SELECT * INTO p FROM public.nfc_card_payments WHERE id = p_payment_id;
  IF NOT FOUND THEN RETURN 'not_open'; END IF;
  SELECT * INTO c FROM public.nfc_cards WHERE id = p.card_id FOR UPDATE;
  IF NOT FOUND OR NOT (p_chat_id = ANY (c.approver_chat_ids)) THEN RETURN 'not_allowed'; END IF;
  SELECT * INTO p FROM public.nfc_card_payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_open'; END IF;
  IF p.status <> 'approval' THEN RETURN 'not_open'; END IF;
  UPDATE public.nfc_card_payments SET status = 'declined', reason = 'Declined on Telegram', decided_at = now() WHERE id = p.id;
  RETURN 'ok';
END $$;
REVOKE ALL ON FUNCTION public.card_decline_payment(uuid, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.card_decline_payment(uuid, bigint) TO service_role;

-- Linking a chat as approver moves the lifecycle too (a revoked approver's old view is stale).
CREATE OR REPLACE FUNCTION public.card_link_approver(p_code text, p_chat_id bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE c public.nfc_cards%ROWTYPE; ids bigint[];
BEGIN
  SELECT * INTO c FROM public.nfc_cards WHERE telegram_code = p_code AND status <> 'killed' FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false); END IF;
  ids := array_remove(c.approver_chat_ids, p_chat_id) || p_chat_id;
  IF array_length(ids, 1) > 3 THEN ids := ids[array_length(ids, 1) - 2 : array_length(ids, 1)]; END IF;
  UPDATE public.nfc_cards SET approver_chat_ids = ids, telegram_code = NULL, lifecycle_version = lifecycle_version + 1, updated_at = now() WHERE id = c.id;
  RETURN jsonb_build_object('ok', true, 'label', c.label);
END $$;
REVOKE ALL ON FUNCTION public.card_link_approver(text, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.card_link_approver(text, bigint) TO service_role;

-- ---------- fallback sweeps: exact attempts with a status ----------
ALTER TABLE public.nfc_card_sweeps ADD COLUMN IF NOT EXISTS inputs text[] NOT NULL DEFAULT '{}';
ALTER TABLE public.nfc_card_sweeps ADD COLUMN IF NOT EXISTS resolved_at timestamptz;
ALTER TABLE public.nfc_card_sweeps ADD COLUMN IF NOT EXISTS note text;

-- ---------- checked shutdown with the owner's binding ----------
DROP FUNCTION IF EXISTS public.card_kill(uuid, text);
CREATE OR REPLACE FUNCTION public.card_kill(p_card_id uuid, p_owner text, p_pocket_account integer, p_pocket_address text, p_return_address text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE c public.nfc_cards%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.nfc_cards WHERE id = p_card_id AND owner_address = p_owner FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Card not found'; END IF;
  IF c.pocket_account <> p_pocket_account OR c.pocket_address <> p_pocket_address OR c.return_address <> p_return_address THEN
    RAISE EXCEPTION 'This card''s record does not match your wallet, so nothing was changed';
  END IF;
  IF c.status = 'killed' THEN RETURN true; END IF;
  IF EXISTS (SELECT 1 FROM public.nfc_card_payments WHERE card_id = c.id AND status = 'pending') THEN
    RAISE EXCEPTION 'A tap on this card is still being sent';
  END IF;
  IF EXISTS (SELECT 1 FROM public.nfc_card_sweeps WHERE card_id = c.id AND status IN ('submitting', 'uncertain')) THEN
    RAISE EXCEPTION 'An earlier transfer from this card is not yet accounted for';
  END IF;
  UPDATE public.nfc_cards SET status = 'killed', enabled = false, telegram_code = NULL, lifecycle_version = lifecycle_version + 1, updated_at = now() WHERE id = c.id;
  UPDATE public.nfc_card_payments SET status = 'declined', reason = 'Card removed', decided_at = now() WHERE card_id = c.id AND status = 'approval';
  DELETE FROM public.nfc_card_keys WHERE card_id = c.id;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.card_kill(uuid, text, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.card_kill(uuid, text, integer, text, text) TO service_role;

-- ---------- pocket coin reservations ----------
ALTER TABLE public.nfc_pocket_spends ADD COLUMN IF NOT EXISTS inputs text[] NOT NULL DEFAULT '{}';
ALTER TABLE public.nfc_pocket_spends ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'submitted';
ALTER TABLE public.nfc_pocket_spends ADD COLUMN IF NOT EXISTS resolved_at timestamptz;
