-- 20261214073110_promo_codes.sql
-- Промокод в финальном блоке программы адаптации.
-- Активация в течение 14 дней после регистрации (profiles.created_at) даёт +50 💎
-- и бейдж «Успешный старт». Повторная активация невозможна (UNIQUE на user_id).

-- 1. Справочник кодов. На проде ожидается ровно одна активная запись —
--    смена кода делается через UPDATE, без деплоя.
CREATE TABLE promo_codes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code          text UNIQUE NOT NULL,
  reward_coins  integer NOT NULL DEFAULT 50 CHECK (reward_coins > 0),
  badge_key     text NOT NULL DEFAULT 'successful_start',
  badge_label   text NOT NULL DEFAULT 'Успешный старт',
  is_active     boolean NOT NULL DEFAULT true,
  created_by    uuid REFERENCES auth.users(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE promo_codes ENABLE ROW LEVEL SECURITY;
-- Нет ни одной политики: таблица недоступна через PostgREST ни anon, ни authenticated.
-- Чтение/проверка кода — только изнутри redeem_promo_code (service_role обходит RLS).

-- 2. Факт активации — максимум одна строка на сотрудника за всю историю.
CREATE TABLE promo_code_redemptions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL UNIQUE REFERENCES ws_users(id),
  promo_code_id  uuid NOT NULL REFERENCES promo_codes(id),
  event_id       uuid REFERENCES gamification_event_logs(id),
  redeemed_at    timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE promo_code_redemptions ENABLE ROW LEVEL SECURITY;
-- Тоже без публичных политик — статус читает сервер через service_role (queries.ts).

-- 3. Новый тип события геймификации
INSERT INTO gamification_event_types (key, name, coins, description, is_active)
VALUES (
  'promo_code_onboarding',
  'Промокод адаптации',
  50,
  'Активация промокода из финального блока программы адаптации (в пределах 14 дней после регистрации)',
  true
)
ON CONFLICT (key) DO NOTHING;

-- 4. Seed одной активной записи.
--    ВАЖНО: 'STARTENECA2026' — временное значение-заглушка.
--    Перед реальным использованием заменить его SQL-запросом:
--    UPDATE promo_codes SET code = '<реальный код>' WHERE code = 'STARTENECA2026';
INSERT INTO promo_codes (code, reward_coins, badge_key, badge_label)
VALUES ('STARTENECA2026', 50, 'successful_start', 'Успешный старт');

-- 5. Атомарная функция активации. По образцу purchase_product: вызывается через
--    service_role (createSupabaseAdminClient), поэтому SECURITY DEFINER не нужен —
--    роль уже обходит RLS и имеет GRANT на process_gamification_event.
CREATE OR REPLACE FUNCTION redeem_promo_code(p_user_id uuid, p_code text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE
  v_code            text;
  v_promo           promo_codes%ROWTYPE;
  v_user_email      text;
  v_profile_user_id uuid;
  v_created_at      timestamptz;
  v_event_id        uuid;
BEGIN
  v_code := upper(trim(p_code));

  SELECT email, user_id INTO v_user_email, v_profile_user_id
  FROM ws_users WHERE id = p_user_id;

  IF v_user_email IS NULL THEN
    RAISE EXCEPTION 'Пользователь не найден в системе';
  END IF;

  SELECT * INTO v_promo
  FROM promo_codes
  WHERE code = v_code AND is_active
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Неверный промокод';
  END IF;

  IF v_profile_user_id IS NULL THEN
    RAISE EXCEPTION 'Профиль не найден';
  END IF;

  SELECT created_at INTO v_created_at
  FROM profiles WHERE user_id = v_profile_user_id;

  IF v_created_at IS NULL THEN
    RAISE EXCEPTION 'Профиль не найден';
  END IF;

  IF now() - v_created_at > interval '14 days' THEN
    RAISE EXCEPTION 'Срок активации кода истёк';
  END IF;

  -- Основная защита от повторной активации — UNIQUE(user_id).
  -- При гонке параллельных запросов второй упадёт в unique_violation.
  BEGIN
    INSERT INTO promo_code_redemptions (user_id, promo_code_id)
    VALUES (p_user_id, v_promo.id);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'Промокод уже был активирован';
  END;

  SELECT pe.event_id INTO v_event_id
  FROM process_gamification_event(
    p_user_id         => p_user_id,
    p_user_email      => v_user_email,
    p_event_type      => 'promo_code_onboarding',
    p_source          => 'promo_code',
    p_event_date      => CURRENT_DATE,
    p_details         => jsonb_build_object('promo_code_id', v_promo.id),
    p_idempotency_key => 'promo_code_onboarding_' || p_user_id::text,
    p_coins           => v_promo.reward_coins,
    p_create_transaction => false
  ) AS pe;

  UPDATE promo_code_redemptions
  SET event_id = v_event_id
  WHERE user_id = p_user_id;

  RETURN jsonb_build_object(
    'coins', v_promo.reward_coins,
    'badge_label', v_promo.badge_label,
    'redeemed_at', now()
  );
END;
$$;

-- anon и authenticated перечислены явно: Supabase выдаёт им EXECUTE отдельно от PUBLIC
REVOKE ALL ON FUNCTION redeem_promo_code(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION redeem_promo_code(uuid, text) TO service_role;
