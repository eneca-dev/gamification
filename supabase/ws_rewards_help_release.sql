-- Apply through Supabase MCP after the nightly WS process is released.
-- Keep the original article intact if any of the expected passages changed in the meantime.
DO $help$
DECLARE
  article record;
  updated_count integer;
BEGIN
  FOR article IN
    SELECT * FROM (VALUES
      ('ws-budget',
       'Через 30 дней после закрытия, если фактические часы не превысили бюджет.',
       E'Через 30 дней после последнего закрытия, если фактические часы не превысили бюджет.\n\n### Задачу вернули в работу до проверки. Что будет?\n\nСтарая проверка отменяется. После нового закрытия начинается новый 30-дневный отсчёт для бонусов за бюджет и срок.'),
      ('ws-budget',
       'Если после начисления бонуса задача была переоткрыта или фактические часы превысили бюджет:',
       'Если после начисления бонуса фактические часы превысили бюджет, ранее выданный бонус за бюджет отзывается:'),
      ('ws-master-planner',
       'Если **10 задач подряд** закрыты в бюджете — вы получаете крупный бонус.',
       E'Если **10 задач подряд** закрыты в бюджете — вы получаете крупный бонус.\n\nЗадача попадает в серию после проверки бюджета. Если её вернули в работу до проверки, отсчёт 30 дней начнётся после нового закрытия.'),
      ('coins-reference',
       'Фактические часы не превысили плановые (начисление через 30 дней после закрытия задачи)',
       'Фактические часы не превысили плановые (проверка через 30 дней после последнего закрытия задачи)')
    ) AS changes(slug, old_text, new_text)
  LOOP
    UPDATE public.help_articles
    SET content = replace(content, article.old_text, article.new_text), updated_at = now()
    WHERE slug = article.slug AND is_published AND show_in_help
      AND strpos(content, article.old_text) > 0 AND strpos(content, article.new_text) = 0;
    GET DIAGNOSTICS updated_count = ROW_COUNT;
    IF updated_count <> 1 AND NOT EXISTS (
      SELECT 1 FROM public.help_articles
      WHERE slug = article.slug AND is_published AND show_in_help AND strpos(content, article.new_text) > 0
    ) THEN
      RAISE EXCEPTION 'Could not find the expected published help text for %', article.slug;
    END IF;
  END LOOP;
END;
$help$;
