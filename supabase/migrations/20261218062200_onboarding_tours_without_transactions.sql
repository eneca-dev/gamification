-- Награда за адаптацию: тур «Операции» больше не обязателен.
-- Страница /transactions не в меню, её онбординг сотрудники не находят. Остаётся 5 туров.
CREATE OR REPLACE FUNCTION fn_onboarding_required_tours()
RETURNS text[]
LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['dashboard','achievements','store','activity','help'] $$;
