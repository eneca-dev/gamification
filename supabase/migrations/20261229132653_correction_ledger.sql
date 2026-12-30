-- Apply after 20261229132450_correction_days.sql. No historical backfill.
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.admin_corrections
  DROP CONSTRAINT admin_corrections_correction_type_check,
  ADD CONSTRAINT admin_corrections_correction_type_check CHECK (correction_type IN (
    'fix_ws_day','fix_revit_day','delete_transaction','add_transaction','edit_transaction',
    'reconcile_balance','undo_correction')),
  ADD COLUMN appeal_id uuid,
  ADD COLUMN undo_payload jsonb,
  ADD COLUMN undone_by uuid REFERENCES public.admin_corrections(id);
ALTER TABLE public.feedback ADD COLUMN appeal_snapshot jsonb;
CREATE INDEX admin_corrections_appeal ON public.admin_corrections(appeal_id) WHERE appeal_id IS NOT NULL;
-- New journal entries include server-authored undo instructions.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.admin_corrections FROM anon, authenticated, PUBLIC;

CREATE VIEW public.view_correction_transactions WITH (security_invoker=true) AS
SELECT t.user_id,t.id transaction_id,t.created_at,t.coins,t.byn_amount,
  e.event_type,e.source,e.event_date,e.ranking_date,
  CASE WHEN e.source='ws' THEN e.event_date-1 ELSE e.event_date END work_date,
  coalesce(nullif(e.details->>'description',''),nullif(e.details->>'product_name',''),k.description,k.name) description,
  e.details, k.name event_name,
  (e.source='admin' AND e.event_type='balance_correction'
    OR left(coalesce(e.idempotency_key,''),13)='admin_manual_') is_manual,
  coalesce(e.details->>'correction_cancelled','false')='true' cancelled,
  (o.id IS NULL AND e.user_id=t.user_id AND (
    (e.source='admin' AND e.event_type='balance_correction') OR
    (e.source='ws' AND e.event_type IN ('green_day','wrong_status_report','task_dynamics_violation','section_red',
      'budget_ok_l2','budget_ok_l3','budget_ok_l3_lead_bonus','budget_revoked_l2','budget_revoked_l3',
      'budget_revoked_l3_lead','budget_exceeded_l2','budget_exceeded_l3','deadline_ok_l3','deadline_revoked_l3',
      'master_planner','master_planner_l2','master_planner_revoked','master_planner_l2_revoked',
      'ws_streak_7','ws_streak_30','ws_streak_90')) OR
    (e.source='revit' AND e.event_type IN ('revit_using_plugins','revit_streak_7_bonus','revit_streak_30_bonus'))
    OR (left(coalesce(e.idempotency_key,''),13)='admin_manual_' AND e.source IN ('ws','revit','contest')
      AND e.event_type NOT IN ('red_day','streak_shield_used'))
  ) AND coalesce(e.details->>'correction_cancelled','false')<>'true'
    AND coalesce(e.details->>'reconciliation','')<>'history') editable,
  o.id order_id
FROM public.gamification_transactions t JOIN public.gamification_event_logs e ON e.id=t.event_id
JOIN public.gamification_event_types k ON k.key=e.event_type
LEFT JOIN public.shop_orders o ON o.transaction_id=t.id OR o.refund_transaction_id=t.id;
REVOKE ALL ON public.view_correction_transactions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.view_correction_transactions TO service_role;

-- A stable, per-employee state for preview comparison. Only changed rows enter undo_payload.
CREATE FUNCTION public.fn_correction_state(p_user uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public, pg_temp AS $body$
  SELECT coalesce(jsonb_object_agg(k,v),'{}') FROM (
    SELECT 'event:'||id k,to_jsonb(e) v FROM gamification_event_logs e WHERE user_id=p_user
    UNION ALL SELECT 'tx:'||id,to_jsonb(t) FROM gamification_transactions t WHERE user_id=p_user
    UNION ALL SELECT 'day:'||date,to_jsonb(d) FROM ws_daily_statuses d WHERE user_id=p_user
    UNION ALL SELECT 'absence:'||id,to_jsonb(a) FROM ws_user_absences a WHERE user_id=p_user
    UNION ALL SELECT 'launch:'||id,to_jsonb(l) FROM elk_plugin_launches l
      WHERE user_email=(SELECT lower(email) FROM ws_users WHERE id=p_user)
    UNION ALL SELECT 'ws',to_jsonb(w) FROM ws_user_streaks w WHERE user_id=p_user
    UNION ALL SELECT 'revit',to_jsonb(r) FROM revit_user_streaks r WHERE user_id=p_user
    UNION ALL SELECT 'shield:'||id,to_jsonb(s) FROM streak_shield_log s WHERE user_id=p_user
    UNION ALL SELECT 'quota:'||shield_type||':'||month,to_jsonb(q) FROM streak_shield_quota q WHERE user_id=p_user
  ) entries
$body$;

CREATE FUNCTION public.fn_correction_money(p_user uuid,p_input jsonb,p_operation uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $body$
DECLARE
  scenario text := p_input->>'correctionType';
  mode text := p_input->>'mode';
  email_address text;
  typ text := p_input->>'eventType';
  src text;
  work_day date := (p_input->>'eventDate')::date;
  amount integer := (p_input->>'coinsOverride')::integer;
  note text := nullif(btrim(p_input->>'description'),'');
  old_tx view_correction_transactions%rowtype;
  old_balance integer;
  total bigint;
  delta integer;
  ev_id uuid;
  rate numeric;
  old_amount integer;
  byn numeric;
  event_details jsonb;
  message text;
BEGIN
  SELECT email INTO STRICT email_address FROM ws_users WHERE id=p_user;
  SELECT total_coins INTO STRICT old_balance FROM gamification_balances WHERE user_id=p_user;
  SELECT coalesce(sum(coins),0) INTO total FROM gamification_transactions WHERE user_id=p_user;
  IF work_day>fn_minsk_today() OR work_day<date '2026-07-01' THEN RAISE EXCEPTION 'Проверьте дату операции'; END IF;
  IF p_input->>'relatedId' IS NOT NULL AND (typ IS DISTINCT FROM 'balance_correction' OR NOT EXISTS (
    SELECT FROM gamification_transactions WHERE user_id=p_user AND id=(p_input->>'relatedId')::uuid
  )) THEN RAISE EXCEPTION 'Не удалось подтвердить исходную операцию для компенсации'; END IF;
  IF scenario IN ('edit_transaction','delete_transaction') THEN
    SELECT * INTO old_tx FROM view_correction_transactions
      WHERE user_id=p_user AND transaction_id=(p_input->>'transactionId')::uuid;
    IF NOT FOUND OR old_tx.editable IS NOT TRUE THEN RAISE EXCEPTION 'Операция недоступна для изменения у выбранного сотрудника'; END IF;
    IF old_tx.coins IS DISTINCT FROM (p_input->>'expectedCoins')::integer THEN
      RAISE EXCEPTION 'Сумма уже изменилась. Обновите карточку';
    END IF;
    typ := old_tx.event_type;
    src := old_tx.source;
    old_amount := old_tx.coins;
    IF scenario='delete_transaction' THEN
      IF typ IN ('green_day','revit_using_plugins') OR typ LIKE '%streak%' THEN
        RAISE EXCEPTION 'Для этого начисления измените день или сумму';
      END IF;
      amount:=0;
      work_day:=old_tx.work_date;
      message:='Отмена операции с сохранением истории';
    ELSE
      work_day:=coalesce(work_day,old_tx.work_date);
      IF work_day<>old_tx.work_date AND (NOT old_tx.is_manual OR typ IN ('green_day','revit_using_plugins')) THEN
        RAISE EXCEPTION 'Нельзя переносить дату автоматического события';
      END IF;
      IF amount IS NULL OR (amount=0 AND old_amount<>0) OR
          (NOT old_tx.is_manual AND old_amount::bigint*amount<0) THEN
        RAISE EXCEPTION 'Проверьте сумму и знак операции';
      END IF;
      IF amount=old_amount AND work_day=old_tx.work_date AND coalesce(note,'')=coalesce(old_tx.details->>'description','') THEN
        RAISE EXCEPTION 'Нет изменений';
      END IF;
      message:='Изменение операции';
    END IF;
    delta:=amount-old_amount;
    SELECT t.event_id INTO STRICT ev_id FROM gamification_transactions t WHERE t.id=old_tx.transaction_id;
    event_details:=coalesce(old_tx.details,'{}');
    IF scenario='delete_transaction' THEN
      event_details:=event_details||jsonb_build_object('correction_cancelled',true,'cancelled_coins',old_amount);
    ELSE
      event_details:=event_details-'description';
      IF note IS NOT NULL THEN event_details:=event_details||jsonb_build_object('description',note); END IF;
    END IF;
    UPDATE gamification_event_logs SET details=event_details,
      event_date=CASE WHEN src='ws' THEN work_day+1 ELSE work_day END,
      ranking_date=CASE WHEN work_day=old_tx.work_date THEN old_tx.ranking_date ELSE work_day END
      WHERE id=ev_id AND user_id=p_user;
    byn:=old_tx.byn_amount;
    IF delta<>0 THEN
      SELECT r.rate INTO rate FROM crystal_rates r WHERE r.created_at<=old_tx.created_at ORDER BY r.created_at DESC,r.id DESC LIMIT 1;
      IF rate IS NULL THEN SELECT r.rate INTO rate FROM crystal_rates r ORDER BY r.created_at,r.id LIMIT 1; END IF;
      IF rate IS NULL OR rate<=0 THEN RAISE EXCEPTION 'Не удалось определить исторический курс'; END IF;
      byn:=round(amount/rate,2);
    END IF;
    UPDATE gamification_transactions SET coins=amount,byn_amount=byn WHERE id=old_tx.transaction_id AND user_id=p_user;
  ELSE
    IF scenario='reconcile_balance' THEN
      typ:='balance_correction'; src:='admin'; work_day:=fn_minsk_today();
      IF old_balance=total THEN RAISE EXCEPTION 'Расхождения уже нет'; END IF;
      IF mode='history' THEN
        amount:=old_balance-total; delta:=0; note:='Восстановление истории';
        message:='Запись разницы в историю без изменения баланса';
      ELSIF mode='balance' THEN
        delta:=total-old_balance; amount:=NULL; message:='Приведение баланса к сумме операций';
      ELSIF mode='explain' THEN
        delta:=0; amount:=NULL; message:='Зафиксирована причина расхождения';
      ELSE RAISE EXCEPTION 'Неизвестный способ сверки'; END IF;
    ELSIF scenario='add_transaction' THEN
      IF typ IS NULL OR NOT fn_correction_is_addable_event(typ) OR typ IN
        ('green_day','red_day','streak_shield_used','revit_using_plugins') OR work_day IS NULL THEN
        RAISE EXCEPTION 'Для этого события требуется отдельный сценарий';
      END IF;
      SELECT coalesce(amount,k.coins) INTO amount FROM gamification_event_types k
        WHERE k.key=typ AND (k.is_active OR k.key='balance_correction');
      IF amount IS NULL OR amount=0 THEN RAISE EXCEPTION 'Укажите ненулевую сумму для доступного события'; END IF;
      src:=CASE WHEN typ='balance_correction' THEN 'admin'
          WHEN typ='revit_team_contest_top1_bonus' THEN 'revit'
          WHEN typ LIKE '%contest_top1_bonus' THEN 'contest' ELSE 'ws' END;
      delta:=amount;
      message:='Ручная операция';
    ELSE RAISE EXCEPTION 'Неизвестный сценарий'; END IF;
    IF amount IS NOT NULL THEN
      event_details:=jsonb_strip_nulls(jsonb_build_object('description',note,
        'related_transaction_id',p_input->>'relatedId','reconciliation',CASE WHEN scenario='reconcile_balance' THEN mode END));
      INSERT INTO gamification_event_logs(user_id,user_email,event_type,source,event_date,details,idempotency_key)
        VALUES(p_user,email_address,typ,src,work_day,event_details,'admin_manual_'||p_operation)
        RETURNING id INTO ev_id;
      -- For backdated manual awards, use the chosen day in the leaderboard too.
      UPDATE gamification_event_logs SET ranking_date=work_day WHERE id=ev_id;
      INSERT INTO gamification_transactions(user_id,user_email,event_id,coins)
        VALUES(p_user,email_address,ev_id,amount) RETURNING byn_amount INTO byn;
    END IF;
  END IF;
  IF old_balance+delta<0 THEN RAISE EXCEPTION 'Недостаточно кристаллов. Частичное списание не выполняется'; END IF;
  IF delta<>0 THEN
    UPDATE gamification_balances SET total_coins=total_coins+delta,updated_at=now() WHERE user_id=p_user;
  END IF;
  RETURN jsonb_build_array(jsonb_build_object('n',1,'key','money','state','done','message',message,
    'data',jsonb_build_object('old_coins',old_amount,'coins',amount,'delta',delta,'source',src,'event_type',typ,
      'date',work_day,'old_date',old_tx.work_date,'old_byn',old_tx.byn_amount,'byn',byn,'description',event_details->>'description',
      'old_description',old_tx.details->>'description','transaction_id',old_tx.transaction_id)));
END;
$body$;

-- Undo rechecks the affected rows, never replaces an employee's whole ledger.
CREATE FUNCTION public.fn_correction_day_guard(p_state jsonb)
RETURNS text LANGUAGE sql STABLE SET search_path = public, pg_temp AS $body$
  SELECT md5(jsonb_build_array(fn_minsk_today(),jsonb_object_agg(key,value))::text)
  FROM jsonb_each(p_state)
  WHERE key NOT LIKE 'tx:%' AND (key NOT LIKE 'event:%' OR
    value->>'event_type' IN ('green_day','red_day','revit_using_plugins','wrong_status_report','section_red','task_dynamics_violation')
    OR value->>'event_type' LIKE '%streak%')
$body$;

CREATE FUNCTION public.fn_correction_undo(p_user uuid, p_original uuid, p_state jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $body$
DECLARE
  undo jsonb;
  item record;
  previous jsonb;
  following jsonb;
  balance_delta integer;
  event_row gamification_event_logs%rowtype;
  tx_row gamification_transactions%rowtype;
BEGIN
  SELECT undo_payload INTO undo FROM admin_corrections
    WHERE id=p_original AND target_user_id=p_user AND status='applied' AND undone_by IS NULL
      AND correction_type<>'undo_correction' FOR UPDATE;
  IF undo IS NULL THEN RAISE EXCEPTION 'Нет доступного снимка для отмены'; END IF;
  IF undo->>'gap' IS NOT NULL AND (undo->>'gap')::bigint IS DISTINCT FROM (
    SELECT b.total_coins-coalesce(sum(t.coins),0) FROM gamification_balances b
      LEFT JOIN gamification_transactions t ON t.user_id=b.user_id WHERE b.user_id=p_user GROUP BY b.total_coins
  ) THEN RAISE EXCEPTION 'Расхождение уже изменено. Выполните новую сверку'; END IF;
  IF undo->>'day_guard' IS NOT NULL AND undo->>'day_guard'<>fn_correction_day_guard(p_state) THEN
    RAISE EXCEPTION 'После корректировки изменились дни или серии. Нужна новая корректировка';
  END IF;
  balance_delta:=-(undo->>'balance_delta')::integer;
  IF (SELECT total_coins FROM gamification_balances WHERE user_id=p_user)+balance_delta<0 THEN
    RAISE EXCEPTION 'Недостаточно кристаллов для отмены';
  END IF;
  FOR item IN SELECT * FROM jsonb_each(undo->'rows') LOOP
    IF coalesce(p_state->item.key,'null'::jsonb) IS DISTINCT FROM (item.value->'after') THEN
      RAISE EXCEPTION 'Связанные записи уже изменены. Обновите карточку';
    END IF;
  END LOOP;
  -- Remove new transactions before new events. Restore old events before old transactions.
  FOR item IN SELECT key,value,split_part(key,':',1) kind FROM jsonb_each(undo->'rows')
    ORDER BY CASE WHEN key LIKE 'tx:%' AND value->'before'='null'::jsonb THEN 0
                  WHEN key LIKE 'event:%' THEN 1 ELSE 2 END,key
  LOOP
    previous:=nullif(item.value->'before','null'::jsonb);
    following:=nullif(item.value->'after','null'::jsonb);
    CASE item.kind
      WHEN 'tx' THEN
        IF previous IS NULL THEN
          DELETE FROM gamification_transactions WHERE id=(following->>'id')::uuid AND user_id=p_user;
        ELSE
          tx_row:=jsonb_populate_record(NULL::gamification_transactions,previous);
          IF following IS NULL THEN
            INSERT INTO gamification_transactions SELECT tx_row.*;
          ELSE
            UPDATE gamification_transactions SET coins=tx_row.coins,byn_amount=tx_row.byn_amount
              WHERE id=tx_row.id AND user_id=p_user;
          END IF;
        END IF;
      WHEN 'event' THEN
        IF previous IS NULL THEN
          DELETE FROM gamification_event_logs WHERE id=(following->>'id')::uuid AND user_id=p_user;
        ELSE
          event_row:=jsonb_populate_record(NULL::gamification_event_logs,previous);
          IF following IS NULL THEN
            -- trg_fix_ws_event_date increments on insert only.
            IF event_row.source='ws' THEN event_row.event_date:=event_row.event_date-1; END IF;
            INSERT INTO gamification_event_logs SELECT event_row.*;
          END IF;
          UPDATE gamification_event_logs SET event_date=(previous->>'event_date')::date,
            ranking_date=event_row.ranking_date, details=event_row.details WHERE id=event_row.id AND user_id=p_user;
        END IF;
      WHEN 'launch' THEN
        IF previous IS NOT NULL THEN RAISE EXCEPTION 'Нельзя заменить синхронизированный запуск'; END IF;
        DELETE FROM elk_plugin_launches WHERE id=(following->>'id')::uuid AND user_email=following->>'user_email';
      WHEN 'absence' THEN
        DELETE FROM ws_user_absences WHERE id=(following->>'id')::uuid AND user_id=p_user;
        IF previous IS NOT NULL THEN INSERT INTO ws_user_absences SELECT * FROM jsonb_populate_record(NULL::ws_user_absences,previous); END IF;
      WHEN 'day' THEN
        DELETE FROM ws_daily_statuses WHERE user_id=p_user AND date=(following->>'date')::date;
        IF previous IS NOT NULL THEN INSERT INTO ws_daily_statuses SELECT * FROM jsonb_populate_record(NULL::ws_daily_statuses,previous); END IF;
      WHEN 'shield' THEN
        IF previous IS NULL OR NOT (previous->>'is_free')::boolean THEN RAISE EXCEPTION 'Нельзя автоматически восстановить платный щит'; END IF;
        INSERT INTO streak_shield_log SELECT * FROM jsonb_populate_record(NULL::streak_shield_log,previous);
      WHEN 'quota' THEN
        UPDATE streak_shield_quota SET free_used=(previous->>'free_used')::smallint
          WHERE user_id=p_user AND month=(previous->>'month')::date AND shield_type=previous->>'shield_type';
      WHEN 'ws' THEN
        DELETE FROM ws_user_streaks WHERE user_id=p_user;
        IF previous IS NOT NULL THEN INSERT INTO ws_user_streaks SELECT * FROM jsonb_populate_record(NULL::ws_user_streaks,previous); END IF;
      WHEN 'revit' THEN
        DELETE FROM revit_user_streaks WHERE user_id=p_user;
        IF previous IS NOT NULL THEN INSERT INTO revit_user_streaks SELECT * FROM jsonb_populate_record(NULL::revit_user_streaks,previous); END IF;
      ELSE RAISE EXCEPTION 'Неизвестный тип записи в снимке';
    END CASE;
  END LOOP;
  UPDATE gamification_balances SET total_coins=total_coins+balance_delta,updated_at=now() WHERE user_id=p_user;
  RETURN jsonb_build_array(jsonb_build_object('n',1,'key','undo','state','done','message','Отмена корректировки',
    'data',jsonb_build_object('original',p_original,'delta',balance_delta)));
END;
$body$;

-- Both preview and apply go through this one transaction. Preview rolls back on a dedicated SQLSTATE.
CREATE FUNCTION public.fn_run_correction(
  p_admin uuid,p_input jsonb,p_operation uuid,p_preview boolean,p_expected text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $body$
DECLARE
  employee uuid := (p_input->>'targetUserId')::uuid;
  scenario text := p_input->>'correctionType';
  appeal uuid := (p_input->>'appealId')::uuid;
  original uuid := (p_input->>'correctionId')::uuid;
  why text := btrim(p_input->>'reason');
  bal_before integer;
  bal_after integer;
  sum_before bigint;
  sum_after bigint;
  prev_state jsonb;
  next_state jsonb;
  diff jsonb;
  day_result jsonb;
  undo jsonb;
  steps jsonb;
  outcome jsonb;
  revision text;
  previous_run admin_corrections%rowtype;
  review_before jsonb;
  ws_before integer;
  rv_before integer;
  ws_after integer;
  rv_after integer;
  started timestamptz:=clock_timestamp();
BEGIN
  IF p_preview IS NULL OR p_operation IS NULL OR coalesce(length(why),0) NOT BETWEEN 3 AND 1000 OR
    NOT EXISTS (SELECT FROM ws_users WHERE id=p_admin AND is_active AND is_admin) THEN
      RAISE EXCEPTION 'Нет доступа или не указана причина';
  END IF;
  PERFORM 1 FROM ws_users WHERE id=employee FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Сотрудник не найден'; END IF;
  SELECT * INTO previous_run FROM admin_corrections WHERE id=p_operation;
  IF FOUND THEN
    IF previous_run.admin_user_id=p_admin AND previous_run.input_payload=p_input AND previous_run.status='applied' THEN
      RETURN jsonb_build_object('scenario',scenario,'steps',previous_run.executed_steps,'status','ok','replayed',true);
    END IF;
    RAISE EXCEPTION 'Это подтверждение уже использовано. Выполните новый предпросмотр';
  END IF;
  BEGIN
    IF scenario='undo_correction' THEN
      -- Approved decisions belong to the appeal. Preserve them in the journal and reopen
      -- the appeal only if its last effective correction is reversed.
      SELECT appeal_id INTO appeal FROM admin_corrections WHERE id=original AND target_user_id=employee;
      IF appeal IS NOT NULL THEN PERFORM 1 FROM feedback WHERE id=appeal FOR UPDATE; END IF;
    ELSIF appeal IS NOT NULL THEN
      PERFORM 1 FROM feedback WHERE id=appeal AND type='appeal' AND ws_user_id=employee AND status='new' FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Обжалование уже закрыто или принадлежит другому сотруднику'; END IF;
    END IF;
    INSERT INTO gamification_balances(user_id,total_coins,updated_at) VALUES(employee,0,now()) ON CONFLICT DO NOTHING;
    SELECT total_coins INTO STRICT bal_before FROM gamification_balances WHERE user_id=employee FOR UPDATE;
    PERFORM 1 FROM gamification_event_logs WHERE user_id=employee ORDER BY id FOR UPDATE;
    PERFORM 1 FROM gamification_transactions WHERE user_id=employee ORDER BY id FOR UPDATE;
    IF scenario IN ('fix_ws_day','fix_revit_day','undo_correction') THEN
      PERFORM 1 FROM ws_daily_statuses WHERE user_id=employee FOR UPDATE;
      PERFORM 1 FROM ws_user_absences WHERE user_id=employee FOR UPDATE;
      PERFORM 1 FROM ws_user_streaks WHERE user_id=employee FOR UPDATE;
      PERFORM 1 FROM revit_user_streaks WHERE user_id=employee FOR UPDATE;
      PERFORM 1 FROM elk_plugin_launches WHERE user_email=(SELECT lower(email) FROM ws_users WHERE id=employee) FOR UPDATE;
      PERFORM 1 FROM streak_shield_log WHERE user_id=employee FOR UPDATE;
      PERFORM 1 FROM streak_shield_quota WHERE user_id=employee FOR UPDATE;
    END IF;
    prev_state:=fn_correction_state(employee);
    SELECT coalesce(sum(coins),0) INTO sum_before FROM gamification_transactions WHERE user_id=employee;
    SELECT current_streak INTO ws_before FROM ws_user_streaks_effective WHERE user_id=employee;
    SELECT current_streak INTO rv_before FROM revit_user_streaks_effective WHERE user_id=employee;
    IF scenario IN ('fix_ws_day','fix_revit_day') THEN
      day_result:=fn_correction_days(employee,p_input,p_admin);
      steps:=day_result->'steps';
    ELSIF scenario='undo_correction' THEN
      steps:=fn_correction_undo(employee,original,prev_state);
      IF appeal IS NOT NULL AND NOT EXISTS (SELECT FROM admin_corrections WHERE appeal_id=appeal AND id<>original
          AND target_user_id=employee AND status='applied' AND undone_by IS NULL AND correction_type<>'undo_correction'
          AND input_payload->>'mode' IS DISTINCT FROM 'explain') THEN
        SELECT jsonb_build_object('reviewed_at',reviewed_at,'reviewed_by',reviewed_by,'review_comment',review_comment)
          INTO review_before FROM feedback WHERE id=appeal AND type='appeal' AND status='approved' AND ws_user_id=employee;
        IF review_before IS NOT NULL THEN
          steps:=fn_correction_push_step(steps,2,'appeal_reopened','warn',
            'Обжалование вернётся на рассмотрение. Предыдущее решение сохранится в журнале.',review_before);
          UPDATE feedback SET status='new',review_comment=NULL,reviewed_at=NULL,reviewed_by=NULL WHERE id=appeal;
        END IF;
      END IF;
    ELSE
      steps:=fn_correction_money(employee,p_input,p_operation);
    END IF;
    SELECT total_coins INTO STRICT bal_after FROM gamification_balances WHERE user_id=employee;
    SELECT coalesce(sum(coins),0) INTO sum_after FROM gamification_transactions WHERE user_id=employee;
    IF bal_after<0 OR (scenario NOT IN ('reconcile_balance','undo_correction') AND
        bal_after-bal_before<>sum_after-sum_before) THEN RAISE EXCEPTION 'Изменение баланса не совпало с операциями'; END IF;
    SELECT current_streak INTO ws_after FROM ws_user_streaks_effective WHERE user_id=employee;
    SELECT current_streak INTO rv_after FROM revit_user_streaks_effective WHERE user_id=employee;
    steps:=jsonb_build_array(jsonb_build_object('key','snapshot_before','state','done','data',
      jsonb_build_object('balance',bal_before,'tx_sum',sum_before,'balance_mismatch',bal_before<>sum_before,
        'streak',coalesce(ws_before,0),'revit',coalesce(rv_before,0),'reason',why,'dates',p_input->'dates')))
      ||steps||jsonb_build_array(jsonb_build_object('key','snapshot_after','state','done','data',
      jsonb_build_object('balance',bal_after,'tx_sum',sum_after,'balance_mismatch',bal_after<>sum_after,
        'streak',coalesce(ws_after,0),'revit',coalesce(rv_after,0))));
    SELECT jsonb_agg(value||jsonb_build_object('n',n) ORDER BY n) INTO steps
      FROM jsonb_array_elements(steps) WITH ORDINALITY AS s(value,n);
    revision:=md5(jsonb_build_array(prev_state,fn_minsk_today(),steps)::text);
    outcome:=jsonb_build_object('status',CASE WHEN p_preview THEN 'preview' ELSE 'ok' END,
      'scenario',scenario,'steps',steps,'revision',revision);
    IF p_preview THEN RAISE SQLSTATE 'ZC001' USING MESSAGE='correction_preview'; END IF;
    IF revision IS DISTINCT FROM p_expected THEN RAISE EXCEPTION 'Данные изменились. Обновите карточку и повторите предпросмотр'; END IF;
    next_state:=fn_correction_state(employee);
    SELECT coalesce(jsonb_object_agg(coalesce(a.key,b.key),jsonb_build_object('before',a.value,'after',b.value)),'{}')
      INTO diff FROM jsonb_each(prev_state) a FULL JOIN jsonb_each(next_state) b USING(key)
      WHERE a.value IS DISTINCT FROM b.value
        -- A money correction cannot own concurrent calendar or telemetry changes.
        AND (scenario IN ('fix_ws_day','fix_revit_day','undo_correction')
          OR coalesce(a.key,b.key) LIKE 'tx:%' OR coalesce(a.key,b.key) LIKE 'event:%');
    -- Launches are keyed by email, outside the employee row lock. Only our inserts can be undone.
    IF scenario IN ('fix_ws_day','fix_revit_day') AND EXISTS (
      SELECT FROM jsonb_each(diff) WHERE key LIKE 'launch:%'
        AND (value->'before'<>'null'::jsonb OR ((day_result->'launch_ids') ? (value#>>'{after,id}')) IS NOT TRUE)
    ) THEN RAISE EXCEPTION 'Запуски Revit изменились. Повторите предпросмотр'; END IF;
    IF scenario<>'undo_correction' AND p_input->>'mode' IS DISTINCT FROM 'explain'
      AND NOT EXISTS(SELECT FROM jsonb_each(diff) WHERE key LIKE 'shield:%' AND value#>>'{before,is_free}'='false')
    THEN
      undo:=jsonb_build_object('rows',diff,'balance_delta',bal_after-bal_before,
        'gap',CASE WHEN scenario='reconcile_balance' THEN bal_after-sum_after END,
        'day_guard',CASE WHEN scenario IN ('fix_ws_day','fix_revit_day') THEN fn_correction_day_guard(next_state) END);
    END IF;
    INSERT INTO admin_corrections(id,correction_type,admin_user_id,target_user_id,status,reason,input_payload,
      started_at,finished_at,executed_steps,planned_steps,preview_snapshot,created_event_ids,created_transaction_ids,undo_payload,appeal_id)
    VALUES(p_operation,scenario,p_admin,employee,'applied',why,p_input,started,clock_timestamp(),steps,steps,
      jsonb_build_object('revision',revision,'can_undo',undo IS NOT NULL),
      ARRAY(SELECT (value#>>'{after,id}')::uuid FROM jsonb_each(diff) WHERE key LIKE 'event:%' AND value->'before'='null'::jsonb),
      ARRAY(SELECT (value#>>'{after,id}')::uuid FROM jsonb_each(diff) WHERE key LIKE 'tx:%' AND value->'before'='null'::jsonb),undo,appeal);
    IF scenario='undo_correction' THEN
      UPDATE admin_corrections SET undone_by=p_operation,updated_at=now() WHERE id=original;
    END IF;
    RETURN outcome;
  EXCEPTION
    WHEN SQLSTATE 'ZC001' THEN
      IF NOT p_preview OR outcome IS NULL THEN RAISE; END IF;
      RETURN outcome;
    WHEN OTHERS THEN
      IF NOT p_preview THEN
        INSERT INTO admin_corrections(id,correction_type,admin_user_id,target_user_id,status,reason,input_payload,
          started_at,finished_at,error_message)
        VALUES(p_operation,scenario,p_admin,employee,'failed',why,p_input,started,clock_timestamp(),SQLERRM);
      END IF;
      RETURN jsonb_build_object('status','error','scenario',scenario,'steps','[]'::jsonb,'error',SQLERRM);
  END;
END;
$body$;

REVOKE ALL ON FUNCTION public.fn_correction_state(uuid),public.fn_correction_day_guard(jsonb),
  public.fn_correction_money(uuid,jsonb,uuid),public.fn_correction_undo(uuid,uuid,jsonb),
  public.fn_run_correction(uuid,jsonb,uuid,boolean,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_correction_state(uuid),public.fn_correction_day_guard(jsonb),
  public.fn_correction_money(uuid,jsonb,uuid),public.fn_correction_undo(uuid,uuid,jsonb),
  public.fn_run_correction(uuid,jsonb,uuid,boolean,text) TO service_role;

-- An appeal may be approved only after a linked correction has actually committed.
CREATE FUNCTION public.fn_correction_review_appeal(p_id uuid,p_status text,p_comment text,p_reviewer uuid)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $body$
DECLARE
  target uuid;
BEGIN
  IF NOT EXISTS (SELECT FROM ws_users WHERE user_id=p_reviewer AND is_admin AND is_active) THEN
    RAISE EXCEPTION 'Нет доступа';
  END IF;
  SELECT ws_user_id INTO target FROM feedback WHERE id=p_id AND type='appeal' AND status='new' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Обжалование уже рассмотрено или удалено'; END IF;
  IF p_status='approved' THEN
    PERFORM 1 FROM admin_corrections WHERE appeal_id=p_id AND target_user_id=target AND status='applied'
      AND undone_by IS NULL AND correction_type<>'undo_correction' AND input_payload->>'mode' IS DISTINCT FROM 'explain'
      FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Сначала примените корректировку, связанную с этим обжалованием'; END IF;
  ELSIF p_status IS DISTINCT FROM 'rejected' OR length(coalesce(btrim(p_comment),''))<3 THEN
    RAISE EXCEPTION 'Укажите решение и причину отказа';
  END IF;
  UPDATE feedback SET status=p_status,review_comment=p_comment,reviewed_at=now(),reviewed_by=p_reviewer WHERE id=p_id;
END;
$body$;
REVOKE ALL ON FUNCTION public.fn_correction_review_appeal(uuid,text,text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_correction_review_appeal(uuid,text,text,uuid) TO service_role;
