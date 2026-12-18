-- 20261217072920_promo_codes_per_email.sql
-- Личные промокоды адаптации вместо одного общего.
-- HR выпускают код на почту будущего сотрудника (в админке), сотрудник активирует его
-- в первые 14 дней после первого входа (profiles.created_at): +💎 и бейдж «Успешный старт».
-- Старые таблицы из 20261214073110 пустые (активаций не было), поэтому пересоздаются.

DROP FUNCTION IF EXISTS redeem_promo_code(uuid, text);
DROP TABLE IF EXISTS promo_code_redemptions;
DROP TABLE IF EXISTS promo_codes;

-- Одна строка = один выпущенный код. Почта уникальна: на сотрудника один код за всё время.
CREATE TABLE promo_codes (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email        text NOT NULL UNIQUE CHECK (email = lower(btrim(email)) AND email <> ''),
  code         text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9]{8}$'),
  issued_by    uuid REFERENCES ws_users(id),
  issued_at    timestamptz NOT NULL DEFAULT now(),
  reissued_at  timestamptz,
  redeemed_at  timestamptz,
  redeemed_by  uuid UNIQUE REFERENCES ws_users(id),
  event_id     uuid REFERENCES gamification_event_logs(id),
  CHECK ((redeemed_at IS NULL) = (redeemed_by IS NULL))
);

CREATE INDEX promo_codes_issued_by_idx ON promo_codes (issued_by);
CREATE INDEX promo_codes_event_id_idx ON promo_codes (event_id);

-- Без политик: читает и пишет только сервер через service_role
ALTER TABLE promo_codes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON promo_codes FROM anon, authenticated;

-- Сумма начисления берётся из gamification_event_types.coins (правится в /admin/events)
INSERT INTO gamification_event_types (key, name, coins, description, is_active)
VALUES (
  'promo_code_onboarding',
  'Промокод адаптации',
  50,
  'Активация личного промокода из финального блока программы адаптации (в пределах 14 дней после первого входа)',
  true
)
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION redeem_promo_code(p_user_id uuid, p_code text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE
  v_code       text := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  v_now        timestamptz := now();
  v_email      text;
  v_auth_user  uuid;
  v_created_at timestamptz;
  v_promo      promo_codes%ROWTYPE;
  v_coins      integer;
  v_event_id   uuid;
BEGIN
  SELECT lower(email), user_id INTO v_email, v_auth_user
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

  SELECT created_at INTO v_created_at FROM profiles WHERE user_id = v_auth_user;

  IF v_created_at IS NULL THEN
    RAISE EXCEPTION 'Профиль не найден';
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
