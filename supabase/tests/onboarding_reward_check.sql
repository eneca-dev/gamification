-- Самопроверка награды за адаптацию (миграции onboarding_reward, onboarding_window_30_days, onboarding_tours_without_transactions).
-- Создаёт вымышленных сотрудников, прогоняет сценарии и ВСЕГДА откатывается:
-- скрипт заканчивается исключением. Успех — текст «ALL OK: N проверок», провал — «FAIL: ...».
-- Можно запускать на любой базе с применёнными миграциями (SQL Editor / MCP execute_sql).

CREATE FUNCTION pg_temp.mk_user(p_tag text, p_created_ago interval, p_team text DEFAULT 'Команда QA')
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  v_ws uuid := gen_random_uuid();
  v_auth uuid := gen_random_uuid();
  v_email text := 'qa-onb-' || p_tag || '-' || v_ws || '@example.invalid';
BEGIN
  INSERT INTO auth.users(id, email) VALUES (v_auth, v_email);
  INSERT INTO ws_users(id, ws_user_id, email, first_name, last_name, team, is_active, user_id, created_at)
  VALUES (v_ws, 'qa-' || v_ws, v_email, 'QA', p_tag, p_team, true, v_auth, now() - p_created_ago);
  INSERT INTO profiles(user_id, email, onboarding_seen) VALUES (v_auth, v_email, '{}')
  ON CONFLICT (user_id) DO UPDATE SET onboarding_seen = '{}';
  RETURN v_ws;
END $$;

CREATE FUNCTION pg_temp.see(p_ws uuid, p_tours text[])
RETURNS void LANGUAGE sql AS $$
  UPDATE profiles SET onboarding_seen = p_tours
  WHERE user_id = (SELECT user_id FROM ws_users WHERE id = p_ws)
$$;

CREATE FUNCTION pg_temp.balance(p_ws uuid)
RETURNS integer LANGUAGE sql AS $$
  SELECT coalesce((SELECT total_coins FROM gamification_balances WHERE user_id = p_ws), 0)
$$;

CREATE FUNCTION pg_temp.rewards(p_ws uuid)
RETURNS integer LANGUAGE sql AS $$
  SELECT count(*)::int FROM gamification_event_logs WHERE idempotency_key = 'promo_code_onboarding_' || p_ws
$$;

CREATE TEMP TABLE qa_checks(n serial, name text, ok boolean, got text);

CREATE FUNCTION pg_temp.expect_ok(p_name text, p_ok boolean, p_got anyelement)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO qa_checks(name, ok, got) VALUES (p_name, coalesce(p_ok, false), p_got::text)
$$;

DO $qa$
DECLARE
  all_tours text[] := fn_onboarding_required_tours();
  partial text[] := all_tours[1:array_length(all_tours, 1) - 1];
  u uuid;
  v_status jsonb;
  v_before int;
  v_code text;
BEGIN
  -- 1. Новичок 5 дней: не все туры — не начисляет, плашка с прогрессом и сроком +30 дней
  u := pg_temp.mk_user('new5', interval '5 days');
  PERFORM pg_temp.see(u, partial);
  PERFORM pg_temp.expect_ok('новичок без одного тура: не начисляет', fn_grant_onboarding_reward(u) = false, fn_grant_onboarding_reward(u));
  v_status := fn_onboarding_reward_status(u);
  PERFORM pg_temp.expect_ok('новичок без одного тура: плашка видит открытые туры', jsonb_array_length(v_status->'seen') = array_length(partial, 1), v_status);
  PERFORM pg_temp.expect_ok('новичок: срок = появление + 30 дней',
    (v_status->>'deadline')::timestamptz = (SELECT created_at + interval '30 days' FROM ws_users WHERE id = u), v_status->>'deadline');

  -- 2. Тот же новичок открыл последний тур — +50 один раз, плашка пропадает
  v_before := pg_temp.balance(u);
  PERFORM pg_temp.see(u, all_tours);
  PERFORM pg_temp.expect_ok('новичок все туры: начисляет', fn_grant_onboarding_reward(u) = true, true);
  PERFORM pg_temp.expect_ok('новичок все туры: баланс +50', pg_temp.balance(u) - v_before = 50, pg_temp.balance(u) - v_before);
  PERFORM pg_temp.expect_ok('повтор не начисляет', fn_grant_onboarding_reward(u) = false, false);
  PERFORM pg_temp.expect_ok('ровно одно событие', pg_temp.rewards(u) = 1, pg_temp.rewards(u));
  PERFORM pg_temp.expect_ok('после начисления плашки нет', fn_onboarding_reward_status(u) IS NULL, fn_onboarding_reward_status(u));
  PERFORM pg_temp.expect_ok('в истории: «Прохождение адаптации», источник onboarding',
    EXISTS (SELECT 1 FROM view_user_transactions v WHERE v.user_id = u AND v.description = 'Прохождение адаптации' AND v.source = 'onboarding'),
    (SELECT json_agg(json_build_object('d', description, 's', source)) FROM view_user_transactions WHERE user_id = u));

  PERFORM pg_temp.expect_ok('тур «Операции» не обязателен',
    all_tours = ARRAY['dashboard','achievements','store','activity','help'], all_tours);

  -- 3. Границы окна новичка
  u := pg_temp.mk_user('new29', interval '29 days 23 hours');
  PERFORM pg_temp.see(u, all_tours);
  PERFORM pg_temp.expect_ok('новичок 29д 23ч: начисляет', fn_grant_onboarding_reward(u) = true, false);
  u := pg_temp.mk_user('new31', interval '30 days 1 minute');
  PERFORM pg_temp.see(u, all_tours);
  PERFORM pg_temp.expect_ok('новичок 30д 1мин: нет права', fn_onboarding_reward_deadline(u) IS NULL, fn_onboarding_reward_deadline(u));
  PERFORM pg_temp.expect_ok('новичок 30д 1мин: не начисляет', fn_grant_onboarding_reward(u) = false, true);
  PERFORM pg_temp.expect_ok('новичок 30д 1мин: плашки нет', fn_onboarding_reward_status(u) IS NULL, true);

  -- 4. Старый сотрудник в декрете, после релиза не работал (только красные дни)
  u := pg_temp.mk_user('decree_ok', interval '200 days', 'Декретный');
  INSERT INTO ws_daily_statuses(user_id, date, status) VALUES (u, DATE '2026-06-15', 'green'), (u, DATE '2026-08-03', 'red');
  PERFORM pg_temp.see(u, all_tours);
  PERFORM pg_temp.expect_ok('в декрете: нет права', fn_onboarding_reward_deadline(u) IS NULL, fn_onboarding_reward_deadline(u));
  PERFORM pg_temp.expect_ok('в декрете: не начисляет', fn_grant_onboarding_reward(u) = false, true);
  v_before := pg_temp.balance(u);
  UPDATE ws_users SET team = 'Команда QA' WHERE id = u;
  PERFORM pg_temp.expect_ok('возвращение: дата проставлена', (SELECT decree_returned_at IS NOT NULL FROM ws_users WHERE id = u), false);
  PERFORM pg_temp.expect_ok('возвращение с открытыми турами: триггер начислил +50', pg_temp.balance(u) - v_before = 50, pg_temp.balance(u) - v_before);
  PERFORM pg_temp.expect_ok('возвращение: срок = возвращение + 30 дней',
    fn_onboarding_reward_deadline(u) = (SELECT decree_returned_at + interval '30 days' FROM ws_users WHERE id = u), fn_onboarding_reward_deadline(u));

  -- 5. Вернулась из декрета без открытых туров — право есть, плашка видна, начисление после туров
  u := pg_temp.mk_user('decree_later', interval '200 days', 'Декретный');
  UPDATE ws_users SET team = 'Команда QA' WHERE id = u;
  PERFORM pg_temp.expect_ok('возвращение без туров: не начислено', pg_temp.rewards(u) = 0, pg_temp.rewards(u));
  PERFORM pg_temp.expect_ok('возвращение без туров: плашка видна', fn_onboarding_reward_status(u) IS NOT NULL, fn_onboarding_reward_status(u));
  PERFORM pg_temp.see(u, all_tours);
  PERFORM pg_temp.expect_ok('возвращение, потом туры: начисляет', fn_grant_onboarding_reward(u) = true, false);

  -- 6. Ушла в декрет после релиза: зелёный день после 01.07
  u := pg_temp.mk_user('decree_green', interval '200 days', 'Декретный');
  INSERT INTO ws_daily_statuses(user_id, date, status) VALUES (u, DATE '2026-08-03', 'green');
  PERFORM pg_temp.see(u, all_tours);
  UPDATE ws_users SET team = 'Команда QA' WHERE id = u;
  PERFORM pg_temp.expect_ok('зелёный день после релиза: нет права', fn_onboarding_reward_deadline(u) IS NULL, fn_onboarding_reward_deadline(u));
  PERFORM pg_temp.expect_ok('зелёный день после релиза: не начислено', pg_temp.rewards(u) = 0, pg_temp.rewards(u));

  -- 7. Ушла после релиза: пользовалась Revit-плагином после 01.07
  u := pg_temp.mk_user('decree_revit', interval '200 days', 'Декретный');
  INSERT INTO gamification_event_logs(user_id, user_email, event_type, source, event_date, details, idempotency_key)
  SELECT u, email, 'revit_using_plugins', 'revit', DATE '2026-07-22', '{}', 'qa_revit_' || u FROM ws_users WHERE id = u;
  PERFORM pg_temp.see(u, all_tours);
  UPDATE ws_users SET team = 'Команда QA' WHERE id = u;
  PERFORM pg_temp.expect_ok('Revit после релиза: нет права', fn_onboarding_reward_deadline(u) IS NULL, fn_onboarding_reward_deadline(u));
  PERFORM pg_temp.expect_ok('Revit после релиза: не начислено', pg_temp.rewards(u) = 0, pg_temp.rewards(u));

  -- 8. Работа до релиза не мешает (Revit 30.06)
  u := pg_temp.mk_user('decree_revit_before', interval '200 days', 'Декретный');
  INSERT INTO gamification_event_logs(user_id, user_email, event_type, source, event_date, details, idempotency_key)
  SELECT u, email, 'revit_using_plugins', 'revit', DATE '2026-06-30', '{}', 'qa_revit_' || u FROM ws_users WHERE id = u;
  UPDATE ws_users SET team = 'Команда QA' WHERE id = u;
  PERFORM pg_temp.expect_ok('Revit до релиза: право есть', fn_onboarding_reward_deadline(u) IS NOT NULL, fn_onboarding_reward_deadline(u));

  -- 9. Возвращение больше 30 дней назад
  u := pg_temp.mk_user('decree_old_return', interval '200 days', 'Декретный');
  UPDATE ws_users SET team = 'Команда QA' WHERE id = u;
  UPDATE ws_users SET decree_returned_at = now() - interval '30 days 1 minute' WHERE id = u;
  PERFORM pg_temp.see(u, all_tours);
  PERFORM pg_temp.expect_ok('вернулась 30д 1мин назад: нет права', fn_onboarding_reward_deadline(u) IS NULL, fn_onboarding_reward_deadline(u));

  -- 10. Обычная смена команды и старый сотрудник
  u := pg_temp.mk_user('old', interval '200 days');
  PERFORM pg_temp.see(u, all_tours);
  UPDATE ws_users SET team = 'Команда QA 2' WHERE id = u;
  PERFORM pg_temp.expect_ok('обычная смена команды: дата не ставится', (SELECT decree_returned_at IS NULL FROM ws_users WHERE id = u), false);
  PERFORM pg_temp.expect_ok('старый сотрудник: не начисляет', fn_grant_onboarding_reward(u) = false, true);
  PERFORM pg_temp.expect_ok('старый сотрудник: плашки нет', fn_onboarding_reward_status(u) IS NULL, true);

  -- 11. Промокод и онбординг вместе дают не больше 50
  u := pg_temp.mk_user('promo', interval '20 days');
  v_code := 'QA' || upper(substr(md5(u::text), 1, 6));
  v_code := translate(v_code, '01', '23');
  INSERT INTO promo_codes(email, code) SELECT lower(email), v_code FROM ws_users WHERE id = u;
  v_before := pg_temp.balance(u);
  PERFORM redeem_promo_code(u, v_code);
  PERFORM pg_temp.see(u, all_tours);
  PERFORM pg_temp.expect_ok('промокод, затем туры: онбординг не начисляет', fn_grant_onboarding_reward(u) = false, true);
  PERFORM pg_temp.expect_ok('промокод + туры: итого +50', pg_temp.balance(u) - v_before = 50, pg_temp.balance(u) - v_before);

  -- 12. Промокод работает 20-й день (окно 30), онбординг потом не мешает промокоду и наоборот
  u := pg_temp.mk_user('onb_then_promo', interval '20 days');
  PERFORM pg_temp.see(u, all_tours);
  PERFORM fn_grant_onboarding_reward(u);
  v_code := translate('QB' || upper(substr(md5(u::text), 1, 6)), '01', '23');
  INSERT INTO promo_codes(email, code) SELECT lower(email), v_code FROM ws_users WHERE id = u;
  BEGIN
    PERFORM redeem_promo_code(u, v_code);
    PERFORM pg_temp.expect_ok('онбординг, затем промокод: отказ', false, 'промокод прошёл'::text);
  EXCEPTION WHEN raise_exception THEN
    PERFORM pg_temp.expect_ok('онбординг, затем промокод: отказ', SQLERRM = 'Промокод уже был активирован', SQLERRM);
  END;

  -- 13. Без профиля (ни разу не входил) — не начисляет и не падает
  u := gen_random_uuid();
  INSERT INTO ws_users(id, ws_user_id, email, first_name, last_name, created_at)
  VALUES (u, 'qa-' || u, 'qa-onb-noprofile-' || u || '@example.invalid', 'QA', 'noprofile', now());
  PERFORM pg_temp.expect_ok('без профиля: не начисляет', fn_grant_onboarding_reward(u) = false, true);
END $qa$;

DO $report$
DECLARE
  v_failed text;
  v_total int;
BEGIN
  SELECT count(*) INTO v_total FROM qa_checks;
  SELECT string_agg(n || '. ' || name || ' (получено: ' || coalesce(got, 'NULL') || ')', E'\n' ORDER BY n)
  INTO v_failed FROM qa_checks WHERE NOT ok;
  IF v_failed IS NOT NULL THEN
    RAISE EXCEPTION E'FAIL:\n%', v_failed;
  END IF;
  RAISE EXCEPTION 'ALL OK: % проверок (всё откатано)', v_total;
END $report$;
