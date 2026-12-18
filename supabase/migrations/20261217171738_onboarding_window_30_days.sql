-- Окно для новичков 14 → 30 дней (как у вернувшихся из декрета) — и для онбординга, и для промокода.
-- Тела функций не переписываем целиком: меняем только интервал в текущих определениях
DO $$
BEGIN
  EXECUTE replace(pg_get_functiondef('fn_onboarding_reward_deadline(uuid)'::regprocedure), 'interval ''14 days''', 'interval ''30 days''');
  EXECUTE replace(pg_get_functiondef('redeem_promo_code(uuid,text)'::regprocedure), 'interval ''14 days''', 'interval ''30 days''');
END;
$$;

-- description показывается в истории операций — коротко
UPDATE gamification_event_types
SET description = 'Прохождение адаптации',
    updated_at = now()
WHERE key = 'promo_code_onboarding';
