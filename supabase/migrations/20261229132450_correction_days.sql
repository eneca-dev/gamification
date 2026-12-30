-- Only definitions. No updates of existing awards, absences, orders or balances.
-- Separate helpers keep the old admin RPCs and scheduled jobs unchanged.
-- Transferred working days take precedence over weekends and holidays.
CREATE FUNCTION public.fn_correction_day_is_breaker(p_user_id uuid, p_email text, p_date date, p_domain text)
RETURNS boolean LANGUAGE sql STABLE
SET search_path = public, pg_temp AS $body$
SELECT CASE
    WHEN p_domain = 'ws' THEN
      EXISTS (SELECT 1 FROM ws_daily_statuses d
              WHERE d.user_id = p_user_id AND d.date = p_date AND d.status = 'red')
      AND NOT EXISTS (SELECT 1 FROM streak_shield_log l
                      WHERE l.user_id = p_user_id AND l.protected_date = p_date AND l.shield_type = 'ws')
    WHEN p_domain = 'revit' THEN
      -- Breaker: рабочий день (не выходной, не праздник, не абсент), и ни запуска, ни щита.
      (EXISTS (SELECT 1 FROM calendar_workdays cw WHERE cw.date = p_date)
       OR (extract(dow FROM p_date) NOT IN (0, 6)
           AND NOT EXISTS (SELECT 1 FROM calendar_holidays h WHERE h.date = p_date)))
      AND NOT EXISTS (SELECT 1 FROM ws_user_absences a
                      WHERE a.user_email = lower(p_email) AND a.absence_date = p_date)
      AND NOT EXISTS (SELECT 1 FROM elk_plugin_launches l
                      WHERE l.user_email = lower(p_email) AND l.work_date = p_date)
      AND NOT EXISTS (SELECT 1 FROM streak_shield_log sl
                      WHERE sl.user_id = p_user_id AND sl.protected_date = p_date AND sl.shield_type = 'revit')
  END;
$body$;
REVOKE ALL ON FUNCTION public.fn_correction_day_is_breaker(uuid,text,date,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_correction_day_is_breaker(uuid,text,date,text) TO service_role;

CREATE FUNCTION public.fn_correction_remove_event_v2(p_event_id uuid)
RETURNS jsonb LANGUAGE plpgsql
SET search_path = public, pg_temp AS $body$
DECLARE
  ev gamification_event_logs%rowtype;
  tx gamification_transactions%rowtype;
  old_balance integer;
BEGIN
  SELECT * INTO STRICT ev FROM gamification_event_logs WHERE id=p_event_id FOR UPDATE;
  IF NOT (fn_correction_is_removable_event(ev.event_type,ev.source)
      OR (ev.event_type='streak_daily_bonus' AND ev.source IN ('ws','revit'))) THEN
    RAISE EXCEPTION 'Для этого события требуется отдельный сценарий';
  END IF;
  SELECT * INTO tx FROM gamification_transactions WHERE event_id=ev.id FOR UPDATE;
  IF (tx.user_id IS DISTINCT FROM ev.user_id AND tx.id IS NOT NULL) OR EXISTS (
    SELECT 1 FROM shop_orders WHERE transaction_id=tx.id OR refund_transaction_id=tx.id
  ) THEN RAISE EXCEPTION 'Операция связана с заказом или другим сотрудником'; END IF;
  SELECT total_coins INTO old_balance FROM gamification_balances WHERE user_id=ev.user_id FOR UPDATE;
  IF tx.id IS NOT NULL THEN
    IF coalesce(old_balance,0) < tx.coins THEN
      RAISE EXCEPTION 'Недостаточно кристаллов для полного отзыва начисления';
    END IF;
    DELETE FROM gamification_transactions WHERE id=tx.id;
    INSERT INTO gamification_balances AS b(user_id,total_coins,updated_at)
      VALUES (ev.user_id,-tx.coins,now())
      ON CONFLICT (user_id) DO UPDATE SET total_coins=b.total_coins-tx.coins,updated_at=now();
  END IF;
  DELETE FROM gamification_event_logs WHERE id=ev.id;
  RETURN jsonb_build_object('ok',true,'transaction_id',tx.id,'event_type',ev.event_type,
     'source',ev.source,'event_date',ev.ranking_date,'coins',coalesce(tx.coins,0),
     'balance_before',coalesce(old_balance,0),'balance_after',coalesce(old_balance,0)-coalesce(tx.coins,0));
END;
$body$;
REVOKE ALL ON FUNCTION public.fn_correction_remove_event_v2(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_correction_remove_event_v2(uuid) TO service_role;

CREATE FUNCTION public.fn_correction_remove_shield_v2(p_user_id uuid, p_date date, p_shield_type text, p_admin_id uuid)
RETURNS jsonb LANGUAGE plpgsql
SET search_path = public, pg_temp AS $body$
DECLARE
  shield streak_shield_log%rowtype;
  quota_month date;
  refund jsonb;
  rolled jsonb := '[]';
BEGIN
  FOR shield IN SELECT * FROM streak_shield_log
    WHERE user_id=p_user_id AND shield_type=p_shield_type AND protected_date=p_date
    ORDER BY id FOR UPDATE
  LOOP
    quota_month := date_trunc('month',shield.created_at AT TIME ZONE 'Europe/Minsk')::date;
    refund := NULL;
    DELETE FROM streak_shield_log WHERE id=shield.id;
    IF NOT shield.is_free THEN
      PERFORM 1 FROM shop_orders WHERE id=shield.order_id AND user_id=p_user_id FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Не удалось подтвердить владельца заказа щита'; END IF;
      DELETE FROM streak_shield_credits WHERE order_id=shield.order_id AND user_id=p_user_id;
      -- A failed refund must roll back both the quota change and the correction.
      refund := cancel_order(shield.order_id,p_admin_id,'correction: shield rolled back');
      IF refund->>'refund_transaction_id' IS NULL THEN RAISE EXCEPTION 'Возврат за щит не подтверждён'; END IF;
    END IF;
    UPDATE streak_shield_quota SET
      free_used=free_used-shield.is_free::int, paid_used=paid_used-(NOT shield.is_free)::int
    WHERE user_id=p_user_id AND shield_type=p_shield_type AND month=quota_month;
    IF NOT FOUND THEN RAISE EXCEPTION 'Не найдена квота щита'; END IF;
    rolled := rolled || jsonb_build_object('shield_type',p_shield_type,'date',p_date,
      'was_free',shield.is_free,'order_id',shield.order_id,'refund',refund->'refund_amount');
  END LOOP;
  RETURN jsonb_build_object('ok',true,'rolled_back',rolled);
END;
$body$;
REVOKE ALL ON FUNCTION public.fn_correction_remove_shield_v2(uuid, date, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_correction_remove_shield_v2(uuid, date, text, uuid) TO service_role;

CREATE FUNCTION public.fn_correction_daily_bonus_v2(p_user_id uuid, p_source text, p_through date)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $body$
DECLARE
  v_email text;
  v_day date;
  v_first_day date;
  v_running integer := 0;
  v_cycle integer;
  v_coins integer;
  v_expected jsonb := '[]'::jsonb;
  v_actual record;
  v_expected_row record;
  v_removed jsonb;
BEGIN
  IF p_source NOT IN ('ws', 'revit') THEN RAISE EXCEPTION 'invalid source'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.streak_bonus_periods) THEN RETURN; END IF;
  SELECT lower(email), greatest(date '2026-07-01', (created_at AT TIME ZONE 'Europe/Minsk')::date)
    INTO v_email, v_first_day FROM public.ws_users WHERE id = p_user_id;
  IF v_email IS NULL THEN RAISE EXCEPTION 'unknown user'; END IF;
  v_cycle := CASE WHEN p_source = 'ws' THEN 90 ELSE 30 END;

  FOR v_day IN
    SELECT gs::date FROM generate_series(v_first_day::timestamp, p_through::timestamp, interval '1 day') gs
  LOOP
    IF public.fn_correction_day_is_breaker(p_user_id, v_email, v_day, p_source) THEN
      v_running := 0;
      CONTINUE;
    END IF;
    IF public.fn_streak_day_delta(p_user_id, v_email, v_day, p_source) = 1 THEN
      v_running := v_running + 1;
      IF v_running >= 8 AND EXISTS (
        SELECT 1 FROM public.streak_bonus_periods p
        WHERE p.starts_on <= v_day AND (p.ends_before IS NULL OR v_day < p.ends_before)
      ) AND (
        (p_source = 'ws' AND EXISTS (
          SELECT 1 FROM public.ws_daily_statuses d
          WHERE d.user_id = p_user_id AND d.date = v_day AND d.status = 'green'))
        OR (p_source = 'revit' AND EXISTS (
          SELECT 1 FROM public.gamification_event_logs g
          WHERE g.user_id = p_user_id AND g.event_type = 'revit_using_plugins'
            AND g.details->>'revit_revoked' IS DISTINCT FROM 'true' AND g.event_date = v_day))
      ) THEN
        v_coins := (v_running - 1) / 7;
        v_expected := v_expected || jsonb_build_object(
          'date', v_day, 'streak_day', v_running, 'coins', v_coins);
      END IF;
      IF v_running = v_cycle THEN v_running := 0; END IF;
    END IF;
  END LOOP;

  FOR v_actual IN
    SELECT g.id, g.details, t.coins,
      CASE WHEN p_source = 'ws' THEN g.ranking_date ELSE g.event_date END AS work_date
    FROM public.gamification_event_logs g
    LEFT JOIN public.gamification_transactions t ON t.event_id = g.id
    WHERE g.user_id = p_user_id AND g.source = p_source
      AND g.event_type = 'streak_daily_bonus'
      AND (CASE WHEN p_source = 'ws' THEN g.ranking_date ELSE g.event_date END) BETWEEN v_first_day AND p_through
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_expected) e
      WHERE (e->>'date')::date = v_actual.work_date
        AND (e->>'streak_day')::integer = (v_actual.details->>'streak_day')::integer
        AND (e->>'coins')::integer = v_actual.coins
    ) THEN
      v_removed := public.fn_correction_remove_event_v2(v_actual.id);
      IF COALESCE((v_removed->>'ok')::boolean, false) = false THEN
        RAISE EXCEPTION 'could not remove stale streak daily bonus %', v_actual.id;
      END IF;
    END IF;
  END LOOP;

  FOR v_expected_row IN
    SELECT (e->>'date')::date AS work_date,
           (e->>'streak_day')::integer AS streak_day
    FROM jsonb_array_elements(v_expected) e
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM public.gamification_event_logs g
      WHERE g.user_id = p_user_id AND g.source = p_source
        AND g.event_type = 'streak_daily_bonus'
        AND CASE WHEN p_source = 'ws' THEN g.ranking_date ELSE g.event_date END = v_expected_row.work_date
    ) THEN
      PERFORM public.fn_award_streak_daily_bonus(
        p_user_id, p_source, v_expected_row.work_date, v_expected_row.streak_day);
    END IF;
  END LOOP;
END;
$body$;
REVOKE ALL ON FUNCTION public.fn_correction_daily_bonus_v2(uuid,text,date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_correction_daily_bonus_v2(uuid,text,date) TO service_role;

CREATE FUNCTION public.fn_correction_replay_streak_v2(p_user_id uuid, p_domain text)
RETURNS jsonb LANGUAGE plpgsql
SET search_path = public, pg_temp AS $body$
DECLARE
  v_email text;
  v_today date := fn_minsk_today();
  v_yesterday date := v_today - 1;
  v_anchor_before date;
  v_cycles_before int;
  v_longest_before int;
  v_pending_before date;
  v_pending_expires timestamptz;
  v_anchor date;
  v_cycle_len int;
  v_thresholds int[];
  v_type_prefix text;
  v_type_suffix text;
  v_source text;
  v_streaks_table text;
  v_longest_col text;
  v_skipped boolean;
  v_pending_cleared boolean := false;
  v_bonuses_awarded jsonb := '[]'::jsonb;
  v_bonuses_revoked jsonb := '[]'::jsonb;
  v_cycles_count int := 0;
  v_max_running int := 0;
  v_running int := 0;
  v_cycle_start date := NULL;
  v_d date;
  v_t int;
  v_bonus_coins int;
  v_expected jsonb := '[]'::jsonb;
  v_rev_row record;
  v_removed jsonb;
BEGIN
  IF p_domain = 'ws' THEN
    v_cycle_len := 90; v_thresholds := ARRAY[7, 30, 90];
    v_type_prefix := 'ws_streak_'; v_type_suffix := ''; v_source := 'ws';
    v_streaks_table := 'ws_user_streaks'; v_longest_col := 'longest_streak';
  ELSIF p_domain = 'revit' THEN
    v_cycle_len := 30; v_thresholds := ARRAY[7, 30];
    v_type_prefix := 'revit_streak_'; v_type_suffix := '_bonus'; v_source := 'revit';
    v_streaks_table := 'revit_user_streaks'; v_longest_col := 'best_streak';
  ELSE
    RAISE EXCEPTION 'invalid domain: %', p_domain;
  END IF;

  SELECT email INTO v_email FROM ws_users WHERE id = p_user_id;

  EXECUTE format('INSERT INTO %I (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING',v_streaks_table)
    USING p_user_id;
  EXECUTE format(
    'SELECT streak_start_date, completed_cycles, pending_reset_date, pending_reset_expires_at, %I FROM %I WHERE user_id = $1 FOR UPDATE',
    v_longest_col, v_streaks_table)
    INTO v_anchor_before, v_cycles_before, v_pending_before, v_pending_expires, v_longest_before
    USING p_user_id;

  IF v_pending_before IS NOT NULL AND NOT fn_correction_day_is_breaker(p_user_id, v_email, v_pending_before, p_domain) THEN
    EXECUTE format(
      'UPDATE %I SET pending_reset_date=NULL, pending_reset_expires_at=NULL, updated_at=now() WHERE user_id=$1',
      v_streaks_table)
      USING p_user_id;
    v_pending_cleared := true;
  END IF;

  FOR v_d IN SELECT ds::date FROM generate_series(greatest(date '2026-07-01', (SELECT (created_at AT TIME ZONE 'Europe/Minsk')::date FROM ws_users WHERE id=p_user_id))::timestamp, v_yesterday::timestamp, '1 day'::interval) ds
  LOOP
    -- An open shield window is still reversible. Do not remove prior milestones.
    IF v_d = v_pending_before AND v_pending_expires > now() AND NOT v_pending_cleared THEN
      EXIT;
    END IF;
    IF fn_correction_day_is_breaker(p_user_id, v_email, v_d, p_domain) THEN
      v_running := 0;
      v_cycle_start := NULL;
      CONTINUE;
    END IF;

    IF fn_streak_day_delta(p_user_id, v_email, v_d, p_domain) = 1 THEN
      IF v_cycle_start IS NULL THEN
        v_cycle_start := v_d;
      END IF;
      v_running := v_running + 1;
      IF v_running > v_max_running THEN v_max_running := v_running; END IF;

      -- Промежуточные пороги: 7, 30 (для WS); 7 (для Revit).
      FOREACH v_t IN ARRAY v_thresholds LOOP
        IF v_t = v_cycle_len THEN CONTINUE; END IF;
        IF v_running = v_t THEN
          v_expected := v_expected || jsonb_build_object(
            'type', v_type_prefix || v_t::text || v_type_suffix,
            'date', v_d, 'cycle_start', v_cycle_start);
        END IF;
      END LOOP;

      -- Закрытие полного цикла (90 WS / 30 Revit).
      IF v_running = v_cycle_len THEN
        v_expected := v_expected || jsonb_build_object(
          'type', v_type_prefix || v_cycle_len::text || v_type_suffix,
          'date', v_d, 'cycle_start', v_cycle_start, 'closes_cycle', true);
        v_cycles_count := v_cycles_count + 1;
        v_running := 0;
        v_cycle_start := NULL;
      END IF;
    END IF;
    -- delta = 0 (absent): running не меняется, cycle_start не сдвигается — заморозка.
  END LOOP;

  -- Якорь = cycle_start незакрытого цикла или NULL, если цикла нет.
  v_anchor := v_cycle_start;

  -- ===== Отзыв «лишних» бонусов =====
  FOR v_rev_row IN
    SELECT g.id, g.event_type, g.ranking_date AS event_date
    FROM gamification_event_logs g
    WHERE g.user_id = p_user_id
      AND g.source = v_source
      AND g.event_type IN (
        v_type_prefix || '7' || v_type_suffix,
        v_type_prefix || '30' || v_type_suffix,
        v_type_prefix || v_cycle_len::text || v_type_suffix
      )
      AND g.ranking_date >= greatest(date '2026-07-01', (SELECT (created_at AT TIME ZONE 'Europe/Minsk')::date FROM ws_users WHERE id=p_user_id))::timestamp::date
      AND g.ranking_date <= v_yesterday
      AND (v_pending_cleared OR v_pending_before IS NULL OR v_pending_expires <= now() OR g.ranking_date < v_pending_before)
    ORDER BY g.ranking_date, g.id
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_expected) e
      WHERE e->>'type' = v_rev_row.event_type
        AND (e->>'date')::date = v_rev_row.event_date
    ) THEN
      v_removed := fn_correction_remove_event_v2(v_rev_row.id);
      IF (v_removed->>'ok')::boolean THEN
        v_bonuses_revoked := v_bonuses_revoked || jsonb_build_object(
          'type', v_rev_row.event_type,
          'date', v_rev_row.event_date,
          'coins', v_removed->'coins');
      END IF;
    END IF;
  END LOOP;

  -- ===== Выдача недостающих бонусов =====
  FOR v_rev_row IN SELECT (e->>'type')::text as etype, (e->>'date')::date as edate
                   FROM jsonb_array_elements(v_expected) e
                   ORDER BY (e->>'date')::date
  LOOP
    IF EXISTS (
      SELECT 1 FROM gamification_event_logs g
      WHERE g.user_id = p_user_id
        AND g.event_type = v_rev_row.etype
        AND g.source = v_source AND g.ranking_date = v_rev_row.edate
    ) THEN
      CONTINUE;
    END IF;

    SELECT coins INTO v_bonus_coins FROM gamification_event_types
      WHERE key = v_rev_row.etype AND is_active;
    IF v_bonus_coins IS NULL THEN CONTINUE; END IF;

    SELECT skipped INTO v_skipped FROM process_gamification_event(
      p_user_id, v_email, v_rev_row.etype, v_source, v_rev_row.edate,
      CASE WHEN v_rev_row.etype = v_type_prefix || v_cycle_len::text || v_type_suffix
           THEN jsonb_build_object('completed_cycles', v_cycles_count) ELSE '{}'::jsonb END,
      v_rev_row.etype || '_' || p_user_id || '_' || v_rev_row.edate,
      v_bonus_coins, true);
    IF v_skipped THEN RAISE EXCEPTION 'Конфликт существующего бонуса за %', v_rev_row.edate; END IF;
    v_bonuses_awarded := v_bonuses_awarded || jsonb_build_object(
      'type', v_rev_row.etype, 'date', v_rev_row.edate, 'coins', v_bonus_coins);
  END LOOP;

  -- Запись финальных значений: якорь, циклы, longest/best.
  EXECUTE format(
    'UPDATE %I SET streak_start_date=$1, completed_cycles=$2, current_streak=$5, %I = GREATEST(COALESCE(%I,0), $3), updated_at=now() WHERE user_id=$4',
    v_streaks_table, v_longest_col, v_longest_col)
    USING v_anchor, v_cycles_count, v_max_running, p_user_id, v_running;

  PERFORM public.fn_correction_daily_bonus_v2(p_user_id, p_domain,
    CASE WHEN NOT v_pending_cleared AND v_pending_before IS NOT NULL AND v_pending_expires > now()
      THEN least(v_yesterday, v_pending_before - 1) ELSE v_yesterday END);

  RETURN jsonb_build_object('ok', true, 'domain', p_domain,
    'anchor_before', v_anchor_before, 'anchor_after', v_anchor,
    'cycles_before', COALESCE(v_cycles_before, 0), 'cycles_after', v_cycles_count,
    'longest_before', COALESCE(v_longest_before, 0),
    'longest_after', GREATEST(COALESCE(v_longest_before, 0), v_max_running),
    'current_streak', v_running,
    'pending_cleared', v_pending_cleared,
    'bonuses_awarded', v_bonuses_awarded,
    'bonuses_revoked', v_bonuses_revoked);
END;
$body$;
REVOKE ALL ON FUNCTION public.fn_correction_replay_streak_v2(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_correction_replay_streak_v2(uuid, text) TO service_role;

-- Day corrections use the same event keys as the scheduled WS and Revit jobs.
CREATE FUNCTION public.fn_correction_days(p_user uuid, p_input jsonb, p_admin uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $body$
DECLARE
  emp ws_users%rowtype;
  is_ws boolean := p_input->>'correctionType'='fix_ws_day';
  mode text := p_input->>'mode';
  absence text := p_input->>'absenceType';
  old_status text;
  day date;
  ev record;
  revit_key text;
  has_absence boolean;
  has_launch boolean;
  launch_id uuid;
  created_launches uuid[] := '{}';
  had_revit boolean;
  revoked uuid;
  revoked_amount integer;
  replay_revit boolean := NOT is_ws;
  replay jsonb;
  shield jsonb;
  steps jsonb := '[]';
  coins integer;
  changed boolean := false;
BEGIN
  SELECT * INTO STRICT emp FROM ws_users WHERE id=p_user;
  IF NOT emp.is_active THEN RAISE EXCEPTION 'Дни неактивного сотрудника нельзя пересчитывать'; END IF;
  IF (is_ws AND mode NOT IN ('green','absent','red')) OR (NOT is_ws AND mode NOT IN ('add','remove'))
    OR (mode='absent' AND coalesce(absence,'') NOT IN ('vacation','sick_leave','sick_day','day_off'))
    OR mode IS NULL OR coalesce(jsonb_array_length(p_input->'dates'),0)=0
  THEN RAISE EXCEPTION 'Проверьте режим, дни и тип отсутствия'; END IF;

  FOR day IN SELECT DISTINCT value::date FROM jsonb_array_elements_text(p_input->'dates') ORDER BY 1
  LOOP
    IF day < greatest(date '2026-07-01',(emp.created_at AT TIME ZONE 'Europe/Minsk')::date)
       OR day >= fn_minsk_today() THEN RAISE EXCEPTION 'Недоступная дата %',day; END IF;
    SELECT status INTO old_status FROM ws_daily_statuses WHERE user_id=p_user AND date=day FOR UPDATE;
    IF EXISTS (SELECT FROM ws_user_absences WHERE absence_date=day
        AND user_email=lower(emp.email) AND user_id IS DISTINCT FROM p_user) THEN
      RAISE EXCEPTION 'Проверьте привязку отсутствия к сотруднику за %',day;
    END IF;
    has_absence := EXISTS(SELECT FROM ws_user_absences WHERE user_id=p_user AND absence_date=day);
    has_launch := EXISTS(SELECT FROM elk_plugin_launches WHERE user_email=lower(emp.email) AND work_date=day);
    revit_key := 'revit_green_'||lower(emp.email)||'_'||day;
    had_revit := EXISTS(SELECT FROM gamification_event_logs WHERE user_id=p_user AND source='revit'
      AND event_type='revit_using_plugins' AND ranking_date=day);

    SELECT id INTO revoked FROM gamification_event_logs WHERE user_id=p_user AND source='revit'
      AND event_type='revit_using_plugins' AND ranking_date=day AND details->>'revit_revoked'='true';
    IF is_ws THEN
      IF old_status=mode AND (mode='absent')=has_absence
        AND (mode<>'absent' OR EXISTS (SELECT FROM ws_daily_statuses WHERE user_id=p_user AND date=day AND absence_type=absence))
        AND (mode<>'green' OR EXISTS(SELECT FROM gamification_event_logs WHERE user_id=p_user
          AND event_type='green_day' AND ranking_date=day))
        AND NOT EXISTS (SELECT FROM gamification_event_logs WHERE user_id=p_user AND source='ws'
          AND ranking_date=day AND event_type IN ('green_day','red_day') AND event_type<>mode||'_day')
      THEN
        steps := fn_correction_push_step(steps,jsonb_array_length(steps)+1,'day_skip','skip','Без изменений',
          jsonb_build_object('date',day,'status',mode));
        CONTINUE;
      END IF;
      changed := true;
      IF mode<>'red' THEN
        shield := fn_correction_remove_shield_v2(p_user,day,'ws',p_admin);
        IF jsonb_array_length(shield->'rolled_back')>0 THEN
          steps := fn_correction_push_step(steps,jsonb_array_length(steps)+1,'remove_shield','done','Возврат щита WS',shield);
        END IF;
      END IF;
      FOR ev IN SELECT id,event_type FROM gamification_event_logs
        WHERE user_id=p_user AND source='ws' AND ranking_date=day AND (
          (mode<>'green' AND event_type='green_day') OR (mode<>'red' AND event_type IN
            ('red_day','wrong_status_report','task_dynamics_violation','section_red',
             'streak_reset_timetracking','streak_reset_wrong_status','streak_reset_section','streak_reset_dynamics')))
        ORDER BY event_type,id
      LOOP
        steps := fn_correction_push_step(steps,jsonb_array_length(steps)+1,'remove_event','done',
          'Отзыв события',fn_correction_remove_event_v2(ev.id));
      END LOOP;

      IF mode='red' THEN
        DELETE FROM ws_user_absences WHERE user_id=p_user AND absence_date=day;
        INSERT INTO ws_daily_statuses(user_id,date,status,absence_type,red_reasons)
          VALUES(p_user,day,'red',NULL,'[{"type":"red_day"}]')
          ON CONFLICT (user_id,date) DO UPDATE SET status='red',absence_type=NULL,
            red_reasons=CASE WHEN ws_daily_statuses.status='red' THEN ws_daily_statuses.red_reasons ELSE excluded.red_reasons END;
      ELSE
        PERFORM fn_correction_set_day_status(p_user,day,mode,absence);
      END IF;
      steps := fn_correction_push_step(steps,jsonb_array_length(steps)+1,'set_day_status','done','Новый статус',
        jsonb_build_object('date',day,'status_before',old_status,'status_after',mode,'absence_type',absence));
      IF mode IN ('green','red') AND NOT EXISTS(SELECT FROM gamification_event_logs
        WHERE user_id=p_user AND source='ws' AND event_type=mode||'_day' AND ranking_date=day)
      THEN
        SELECT t.coins INTO STRICT coins FROM gamification_event_types t WHERE key=mode||'_day' AND is_active;
        IF mode='red' THEN coins:=0; END IF;
        IF (SELECT skipped FROM process_gamification_event(p_user,emp.email,mode||'_day','ws',day,'{}',
            'ws_'||mode||'_day_'||p_user||'_'||day,coins,true))
        THEN RAISE EXCEPTION 'Конфликт события за %',day; END IF;
        steps := fn_correction_push_step(steps,jsonb_array_length(steps)+1,
          CASE WHEN mode='green' THEN 'award_green_day' ELSE 'add_red_day' END,'done','День учтён',
          jsonb_build_object('date',day,'coins',coins));
      END IF;
      IF mode<>'absent' AND NOT has_absence AND old_status IS DISTINCT FROM 'absent' THEN CONTINUE; END IF;
      replay_revit := true;
    END IF;

    -- Preserve the Revit event key on a manual withdrawal. A later telemetry
    -- upsert must not award the same launch again or erase the real launch.
    IF mode='remove' AND had_revit AND revoked IS NULL THEN
      SELECT e.id,t.coins INTO STRICT revoked,revoked_amount FROM gamification_event_logs e
        JOIN gamification_transactions t ON t.event_id=e.id AND t.user_id=p_user
        WHERE e.user_id=p_user AND e.source='revit' AND e.event_type='revit_using_plugins' AND e.ranking_date=day;
      IF (SELECT total_coins FROM gamification_balances WHERE user_id=p_user)<revoked_amount THEN
        RAISE EXCEPTION 'Недостаточно кристаллов для отзыва Revit';
      END IF;
      UPDATE gamification_event_logs e SET details=coalesce(e.details,'{}')||jsonb_build_object(
        'revit_revoked',true,'correction_cancelled',true,'cancelled_coins',revoked_amount,
        'cancelled_byn',(SELECT byn_amount FROM gamification_transactions WHERE event_id=e.id))
        WHERE e.id=revoked;
      UPDATE gamification_transactions SET coins=0,byn_amount=0 WHERE event_id=revoked;
      UPDATE gamification_balances SET total_coins=total_coins-revoked_amount,updated_at=now() WHERE user_id=p_user;
      steps:=fn_correction_push_step(steps,jsonb_array_length(steps)+1,'revit_remove','done','Отзыв Revit',
        jsonb_build_object('event_date',day,'coins',revoked_amount));
      changed:=true;
    ELSIF mode='add' AND revoked IS NOT NULL THEN
      IF has_absence OR NOT has_launch OR NOT (EXISTS (SELECT FROM calendar_workdays WHERE date=day)
        OR (extract(dow FROM day) NOT IN (0,6) AND NOT EXISTS (SELECT FROM calendar_holidays WHERE date=day))) THEN
        RAISE EXCEPTION 'Восстановление Revit недоступно за %',day;
      END IF;
      SELECT (details->>'cancelled_coins')::integer INTO STRICT revoked_amount FROM gamification_event_logs WHERE id=revoked;
      UPDATE gamification_transactions t SET coins=revoked_amount,byn_amount=(e.details->>'cancelled_byn')::numeric
        FROM gamification_event_logs e WHERE e.id=revoked AND t.event_id=e.id AND t.user_id=p_user AND t.coins=0;
      IF NOT FOUND THEN RAISE EXCEPTION 'Исходное начисление Revit изменилось'; END IF;
      UPDATE gamification_event_logs SET details=details-'revit_revoked'-'correction_cancelled'-'cancelled_coins'-'cancelled_byn'
        WHERE id=revoked;
      UPDATE gamification_balances SET total_coins=total_coins+revoked_amount,updated_at=now() WHERE user_id=p_user;
      steps:=fn_correction_push_step(steps,jsonb_array_length(steps)+1,'revit_add','done','Восстановление Revit',
        jsonb_build_object('date',day,'coins',revoked_amount));
      changed:=true;
    ELSIF mode='absent' THEN
      shield := fn_correction_remove_shield_v2(p_user,day,'revit',p_admin);
      IF jsonb_array_length(shield->'rolled_back')>0 THEN
        steps := fn_correction_push_step(steps,jsonb_array_length(steps)+1,'remove_shield','done','Возврат щита Revit',shield);
      END IF;
      FOR ev IN SELECT id,event_type FROM gamification_event_logs WHERE user_id=p_user AND source='revit'
        AND ranking_date=day AND ((event_type='revit_using_plugins' AND id IS DISTINCT FROM revoked) OR event_type='revit_streak_reset')
        ORDER BY id
      LOOP
        changed := true;
        steps := fn_correction_push_step(steps,jsonb_array_length(steps)+1,
          CASE WHEN ev.event_type='revit_streak_reset' THEN 'remove_revit_reset' ELSE 'revit_remove' END,
          'done','Отзыв Revit',fn_correction_remove_event_v2(ev.id));
      END LOOP;
    ELSIF mode<>'remove' AND NOT had_revit AND (has_launch OR mode='add') THEN
      IF (mode='add' AND has_absence) OR NOT (EXISTS(SELECT FROM calendar_workdays WHERE date=day)
          OR (extract(dow FROM day) NOT IN (0,6) AND NOT EXISTS(SELECT FROM calendar_holidays WHERE date=day)))
      THEN
        IF mode='add' THEN RAISE EXCEPTION 'Нельзя начислить Revit за выходной или отсутствие (%)',day; END IF;
        CONTINUE;
      END IF;
      shield := fn_correction_remove_shield_v2(p_user,day,'revit',p_admin);
      IF jsonb_array_length(shield->'rolled_back')>0 THEN
        steps := fn_correction_push_step(steps,jsonb_array_length(steps)+1,'remove_shield','done','Возврат щита Revit',shield);
      END IF;
      -- Reuse the trigger even when restoring the original launch after an absence.
      IF has_launch THEN
        UPDATE elk_plugin_launches SET launch_count=launch_count WHERE user_email=lower(emp.email) AND work_date=day;
      ELSE
        INSERT INTO elk_plugin_launches(user_email,work_date,plugin_name,launch_count)
          VALUES(lower(emp.email),day,coalesce(nullif(p_input->>'pluginName',''),'ManualCorrection'),1)
          RETURNING id INTO launch_id;
        created_launches := array_append(created_launches,launch_id);
      END IF;
      SELECT t.coins INTO coins FROM gamification_event_logs e JOIN gamification_transactions t ON t.event_id=e.id
        WHERE e.idempotency_key=revit_key AND e.user_id=p_user AND t.user_id=p_user;
      IF NOT FOUND THEN RAISE EXCEPTION 'Не удалось создать начисление Revit за %',day; END IF;
      changed := true;
      steps := fn_correction_push_step(steps,jsonb_array_length(steps)+1,'revit_add','done','Начисление Revit',
        jsonb_build_object('date',day,'coins',coins));
      FOR ev IN SELECT id FROM gamification_event_logs WHERE user_id=p_user AND source='revit'
        AND ranking_date=day AND event_type='revit_streak_reset'
      LOOP
        steps := fn_correction_push_step(steps,jsonb_array_length(steps)+1,'remove_revit_reset','done','Отмена сброса',fn_correction_remove_event_v2(ev.id));
      END LOOP;
    END IF;
  END LOOP;
  IF NOT changed THEN RAISE EXCEPTION 'Выбранные дни уже в этом состоянии'; END IF;
  IF is_ws THEN
    replay := fn_correction_replay_streak_v2(p_user,'ws');
    steps := fn_correction_push_step(steps,jsonb_array_length(steps)+1,'replay_streak_ws','done','Пересчёт WS',replay);
  END IF;
  IF replay_revit AND (NOT is_ws OR EXISTS(SELECT FROM revit_user_streaks WHERE user_id=p_user)
      OR EXISTS(SELECT FROM elk_plugin_launches WHERE user_email=lower(emp.email))) THEN
    replay := fn_correction_replay_streak_v2(p_user,'revit');
    steps := fn_correction_push_step(steps,jsonb_array_length(steps)+1,'replay_streak_revit','done','Пересчёт Revit',replay);
  END IF;
  RETURN jsonb_build_object('steps',steps,'launch_ids',created_launches);
END;
$body$;
REVOKE ALL ON FUNCTION public.fn_correction_days(uuid,jsonb,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_correction_days(uuid,jsonb,uuid) TO service_role;
