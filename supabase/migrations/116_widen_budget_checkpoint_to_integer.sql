-- Чекпоинты без верхней каппы: при крошечном max_time процент уходит за 32767 (smallint)
ALTER TABLE public.ws_task_budget_checkpoints
  ALTER COLUMN last_checkpoint TYPE integer;
