-- Дата появления сотрудника в системе (первая синхронизация из Worksection).
-- synced_at для этого не годится: sync-ws-users обновляет её при любом изменении записи
-- (отдел, команда, деактивация). Окно промокода адаптации считается от created_at.

ALTER TABLE ws_users ADD COLUMN created_at timestamptz;

-- Для существующих записей настоящей даты нет: берём самое раннее из следов сотрудника.
-- Каждый след появляется не раньше записи в ws_users, поэтому оценка не позже реальной даты.
UPDATE ws_users w
SET created_at = LEAST(
  w.synced_at,
  (SELECT min(s.created_at) FROM ws_daily_statuses s WHERE s.user_id = w.id),
  (SELECT min(s.date)::timestamptz FROM ws_daily_statuses s WHERE s.user_id = w.id),
  (SELECT min(LEAST(l.created_at, l.event_date::timestamptz)) FROM gamification_event_logs l WHERE l.user_id = w.id),
  (SELECT p.created_at FROM profiles p WHERE p.user_id = w.user_id)
);

ALTER TABLE ws_users ALTER COLUMN created_at SET DEFAULT now();
ALTER TABLE ws_users ALTER COLUMN created_at SET NOT NULL;

-- Дата создания неизменяема: никакой UPDATE (синхронизация, админка, SQL) не сдвинет окно
CREATE OR REPLACE FUNCTION fn_ws_users_keep_created_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  NEW.created_at := OLD.created_at;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION fn_ws_users_keep_created_at() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_ws_users_keep_created_at
BEFORE UPDATE OF created_at ON ws_users
FOR EACH ROW EXECUTE FUNCTION fn_ws_users_keep_created_at();

-- Активация промокода: окно 14 дней от ws_users.created_at, а не от первого входа
CREATE OR REPLACE FUNCTION redeem_promo_code(p_user_id uuid, p_code text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE
  v_code       text := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  v_now        timestamptz := now();
  v_email      text;
  v_created_at timestamptz;
  v_promo      promo_codes%ROWTYPE;
  v_coins      integer;
  v_event_id   uuid;
BEGIN
  SELECT lower(email), created_at INTO v_email, v_created_at
  FROM ws_users WHERE id = p_user_id;

  IF v_email IS NULL THEN
    RAISE EXCEPTION 'Пользователь не найден в системе';
  END IF;

  -- FOR UPDATE: параллельные активации одного кода выполняются по очереди
  SELECT * INTO v_promo FROM promo_codes WHERE code = v_code FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Неверный промокод';
  END IF;

  IF v_promo.email <> v_email THEN
    RAISE EXCEPTION 'Этот промокод выдан другому сотруднику';
  END IF;

  IF v_promo.redeemed_at IS NOT NULL THEN
    RAISE EXCEPTION 'Промокод уже был активирован';
  END IF;

  IF v_now - v_created_at > interval '14 days' THEN
    RAISE EXCEPTION 'Срок активации кода истёк';
  END IF;

  SELECT coins INTO v_coins
  FROM gamification_event_types
  WHERE key = 'promo_code_onboarding' AND is_active;

  IF v_coins IS NULL THEN
    RAISE EXCEPTION 'Начисление за промокод отключено';
  END IF;

  SELECT pe.event_id INTO v_event_id
  FROM process_gamification_event(
    p_user_id            => p_user_id,
    p_user_email         => v_email,
    p_event_type         => 'promo_code_onboarding',
    p_source             => 'promo_code',
    p_event_date         => CURRENT_DATE,
    p_details            => jsonb_build_object('promo_code_id', v_promo.id),
    p_idempotency_key    => 'promo_code_onboarding_' || p_user_id::text,
    p_coins              => v_coins,
    p_create_transaction => false
  ) AS pe;

  -- Событие с таким ключом уже было: начисление не повторяем
  IF v_event_id IS NULL THEN
    RAISE EXCEPTION 'Промокод уже был активирован';
  END IF;

  UPDATE promo_codes
  SET redeemed_at = v_now, redeemed_by = p_user_id, event_id = v_event_id
  WHERE id = v_promo.id;

  RETURN jsonb_build_object('coins', v_coins, 'redeemed_at', v_now);
END;
$$;

REVOKE ALL ON FUNCTION redeem_promo_code(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION redeem_promo_code(uuid, text) TO service_role;
