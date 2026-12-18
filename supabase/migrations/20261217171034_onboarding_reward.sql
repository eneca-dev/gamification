-- Автоначисление за прохождение онбординга (замена ручного промокода).
-- Право есть у новичка (14 дней с появления в ws_users) и у вернувшегося из декрета
-- (30 дней с возвращения, если ушёл до релиза 2026-07-01). Начисление общее с промокодом:
-- один idempotency key, поэтому больше 50 💎 на человека не получить.

ALTER TABLE ws_users ADD COLUMN IF NOT EXISTS decree_returned_at timestamptz;

COMMENT ON COLUMN ws_users.decree_returned_at IS
  'Когда синк перевёл сотрудника из команды «Декретный» в другую. Ставится триггером, истории до 2026-12-17 нет';

-- Синк перезаписывает team при возвращении — фиксируем момент, пока OLD.team ещё «Декретный»
CREATE OR REPLACE FUNCTION fn_ws_users_mark_decree_return()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  IF OLD.team = 'Декретный' AND NEW.team IS DISTINCT FROM 'Декретный' THEN
    NEW.decree_returned_at := now();
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_ws_users_mark_decree_return ON ws_users;
CREATE TRIGGER trg_ws_users_mark_decree_return
  BEFORE UPDATE OF team ON ws_users
  FOR EACH ROW EXECUTE FUNCTION fn_ws_users_mark_decree_return();

UPDATE gamification_event_types
SET name = 'Прохождение адаптации',
    description = 'Онбординг пройден: новичок в первые 14 дней или вернувшийся из декрета (ушёл до 01.07.2026) в первые 30 дней. Также начисляется по промокоду',
    updated_at = now()
WHERE key = 'promo_code_onboarding';

-- Туры, которые нужно открыть (админские не нужны). Пропуск тура засчитывается
CREATE OR REPLACE FUNCTION fn_onboarding_required_tours()
RETURNS text[]
LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['dashboard','achievements','store','activity','transactions','help'] $$;

-- Дедлайн окна или NULL, если права нет
CREATE OR REPLACE FUNCTION fn_onboarding_reward_deadline(p_user_id uuid)
RETURNS timestamptz
LANGUAGE plpgsql STABLE
SET search_path TO 'public'
AS $$
DECLARE
  v_created_at  timestamptz;
  v_returned_at timestamptz;
  v_deadline    timestamptz;
BEGIN
  SELECT created_at, decree_returned_at INTO v_created_at, v_returned_at
  FROM ws_users WHERE id = p_user_id;

  IF v_created_at + interval '14 days' >= now() THEN
    v_deadline := v_created_at + interval '14 days';
  END IF;

  -- Ушёл до релиза = между 01.07.2026 и возвращением нет личной работы: ни зелёного дня,
  -- ни использования Revit-плагина. Красные дни не в счёт — их получают и в декрете;
  -- командные и бюджетные бонусы тоже — они начисляются всей команде
  IF v_returned_at + interval '30 days' >= now()
     AND NOT EXISTS (
       SELECT 1 FROM ws_daily_statuses s
       WHERE s.user_id = p_user_id AND s.status = 'green'
         AND s.date >= DATE '2026-07-01' AND s.date < v_returned_at::date
     )
     AND NOT EXISTS (
       SELECT 1 FROM gamification_event_logs e
       WHERE e.user_id = p_user_id AND e.event_type = 'revit_using_plugins'
         AND e.event_date >= DATE '2026-07-01' AND e.event_date < v_returned_at::date
     ) THEN
    v_deadline := GREATEST(v_deadline, v_returned_at + interval '30 days');
  END IF;

  RETURN v_deadline;
END;
$$;

-- Начисляет, если окно открыто и все туры открыты. Идемпотентна: повтор вернёт false
CREATE OR REPLACE FUNCTION fn_grant_onboarding_reward(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE
  v_email    text;
  v_seen     text[];
  v_coins    integer;
  v_event_id uuid;
BEGIN
  IF fn_onboarding_reward_deadline(p_user_id) IS NULL THEN
    RETURN false;
  END IF;

  SELECT lower(u.email), p.onboarding_seen INTO v_email, v_seen
  FROM ws_users u
  JOIN profiles p ON p.user_id = u.user_id OR lower(p.email) = lower(u.email)
  WHERE u.id = p_user_id
  LIMIT 1;

  IF v_email IS NULL OR NOT (coalesce(v_seen, '{}') @> fn_onboarding_required_tours()) THEN
    RETURN false;
  END IF;

  SELECT coins INTO v_coins
  FROM gamification_event_types
  WHERE key = 'promo_code_onboarding' AND is_active;

  IF v_coins IS NULL THEN
    RETURN false;
  END IF;

  SELECT pe.event_id INTO v_event_id
  FROM process_gamification_event(
    p_user_id            => p_user_id,
    p_user_email         => v_email,
    p_event_type         => 'promo_code_onboarding',
    p_source             => 'onboarding',
    p_event_date         => CURRENT_DATE,
    p_details            => '{}'::jsonb,
    p_idempotency_key    => 'promo_code_onboarding_' || p_user_id::text,
    p_coins              => v_coins,
    p_create_transaction => false
  ) AS pe;

  RETURN v_event_id IS NOT NULL;
END;
$$;

-- Туры могли быть открыты ещё в декрете — тогда начисляем в момент возвращения.
-- Ошибка начисления не должна ронять синк сотрудников
CREATE OR REPLACE FUNCTION fn_ws_users_grant_on_decree_return()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  BEGIN
    PERFORM fn_grant_onboarding_reward(NEW.id);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'onboarding reward on decree return failed for %: %', NEW.id, SQLERRM;
  END;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_ws_users_grant_on_decree_return ON ws_users;
CREATE TRIGGER trg_ws_users_grant_on_decree_return
  -- OF team, а не OF decree_returned_at: колонку ставит BEFORE-триггер, в SET синка её нет
  AFTER UPDATE OF team ON ws_users
  FOR EACH ROW
  WHEN (NEW.decree_returned_at IS DISTINCT FROM OLD.decree_returned_at)
  EXECUTE FUNCTION fn_ws_users_grant_on_decree_return();

-- Статус для плашки на главной: NULL — не показывать (нет права или уже начислено)
CREATE OR REPLACE FUNCTION fn_onboarding_reward_status(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path TO 'public'
AS $$
DECLARE
  v_deadline timestamptz := fn_onboarding_reward_deadline(p_user_id);
  v_seen     text[];
  v_coins    integer;
BEGIN
  IF v_deadline IS NULL OR EXISTS (
    SELECT 1 FROM gamification_event_logs
    WHERE idempotency_key = 'promo_code_onboarding_' || p_user_id::text
  ) THEN
    RETURN NULL;
  END IF;

  SELECT coins INTO v_coins
  FROM gamification_event_types
  WHERE key = 'promo_code_onboarding' AND is_active;
  IF v_coins IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT p.onboarding_seen INTO v_seen
  FROM ws_users u
  JOIN profiles p ON p.user_id = u.user_id OR lower(p.email) = lower(u.email)
  WHERE u.id = p_user_id
  LIMIT 1;

  RETURN jsonb_build_object(
    'deadline', v_deadline,
    'coins', v_coins,
    'seen', (SELECT coalesce(jsonb_agg(t), '[]'::jsonb)
             FROM unnest(fn_onboarding_required_tours()) t
             WHERE t = ANY (coalesce(v_seen, '{}')))
  );
END;
$$;

REVOKE ALL ON FUNCTION fn_onboarding_reward_deadline(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION fn_grant_onboarding_reward(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION fn_onboarding_reward_status(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION fn_onboarding_reward_deadline(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION fn_grant_onboarding_reward(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION fn_onboarding_reward_status(uuid) TO service_role;
