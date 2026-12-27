-- Tap cards from Settings (NFC Tap to Pay).
--   enabled:  the owner can turn a card off (taps decline at once) and on again
--             without unlinking it. Lost/Remove turns it off first.
--   uid_hint: last 4 characters of the card ID, so the owner can tell cards apart.
--             The full ID is still stored only as an HMAC.
--   nfc_owner_requests: every owner-signed request is single-use; a replay of a
--             captured request inside the signature window is refused.
ALTER TABLE public.nfc_cards ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT true;
ALTER TABLE public.nfc_cards ADD COLUMN IF NOT EXISTS uid_hint text;

CREATE TABLE IF NOT EXISTS public.nfc_owner_requests (
  sig_hash text PRIMARY KEY,
  seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS nfc_owner_requests_seen_idx ON public.nfc_owner_requests(seen_at);
GRANT ALL ON public.nfc_owner_requests TO service_role;
ALTER TABLE public.nfc_owner_requests ENABLE ROW LEVEL SECURITY;

-- A card that is turned off cannot pass the PIN check or reserve a payment,
-- whatever the application code does.
CREATE OR REPLACE FUNCTION public.card_check_pin(p_card_id uuid, p_hash text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE c public.nfc_cards%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.nfc_cards WHERE id = p_card_id FOR UPDATE;
  IF NOT FOUND OR c.status <> 'active' OR c.enabled = false OR c.wrong_pins >= 5 THEN RETURN 'locked'; END IF;
  IF c.pin_hash IS NULL OR c.pin_salt IS NULL THEN RETURN 'pin_setup_required'; END IF;
  IF p_hash IS NULL OR p_hash <> c.pin_hash THEN
    UPDATE public.nfc_cards SET wrong_pins = wrong_pins + 1, status = CASE WHEN wrong_pins + 1 >= 5 THEN 'locked' ELSE status END, updated_at = now() WHERE id = c.id;
    RETURN CASE WHEN c.wrong_pins + 1 >= 5 THEN 'locked' ELSE 'wrong_pin' END;
  END IF;
  UPDATE public.nfc_cards SET wrong_pins = 0 WHERE id = c.id;
  RETURN 'ok';
END $$;

CREATE OR REPLACE FUNCTION public.card_payment_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE c public.nfc_cards%ROWTYPE; spent numeric;
BEGIN
  SELECT * INTO c FROM public.nfc_cards WHERE id = NEW.card_id FOR UPDATE;
  IF NOT FOUND OR c.status <> 'active' OR c.enabled = false THEN RAISE EXCEPTION 'Card is not active'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.amount_units <= 0 OR NEW.amount_units > 9007199254740991 OR NEW.usd <= 0 OR NEW.usd = 'NaN'::numeric OR NEW.usd = 'Infinity'::numeric OR NEW.usd = '-Infinity'::numeric THEN RAISE EXCEPTION 'Invalid payment amount'; END IF;
    IF abs(NEW.amount_units::numeric / 100000000 - NEW.usd) > NEW.usd * 0.01 THEN RAISE EXCEPTION 'TSD and invoice amounts do not match'; END IF;
    NEW.usd := NEW.amount_units::numeric / 100000000;
    SELECT coalesce(sum(amount_units::numeric / 100000000), 0) INTO spent FROM public.nfc_card_payments WHERE card_id = c.id AND status IN ('paid', 'pending') AND created_at >= now() - interval '24 hours';
    IF NEW.usd > c.per_tap_usd OR spent + NEW.usd > c.daily_usd THEN NEW.status := 'approval'; ELSE NEW.status := 'pending'; END IF;
  END IF;
  IF NEW.status = 'pending' AND EXISTS (SELECT 1 FROM public.nfc_card_payments WHERE card_id = c.id AND status = 'pending' AND id <> NEW.id) THEN RAISE EXCEPTION 'Another card payment is still sending'; END IF;
  RETURN NEW;
END $$;
