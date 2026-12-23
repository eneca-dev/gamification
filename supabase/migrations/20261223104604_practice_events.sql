-- События первой публикации карточек ЭНЭКА.Практик. Заполняет VPS-скрипт sync-practices из API Практик.
-- Строка с user_id IS NULL ждёт появления сотрудника в ws_users; awarded_at IS NULL — ещё не начислена.

CREATE TABLE IF NOT EXISTS practice_events (
  id           uuid PRIMARY KEY,
  type         text NOT NULL CHECK (type IN ('practice_created', 'practice_approved')),
  email        text NOT NULL,
  practice_id  uuid NOT NULL,
  published_at timestamptz NOT NULL,
  event_date   date NOT NULL,
  user_id      uuid REFERENCES ws_users(id),
  awarded_at   timestamptz,
  synced_at    timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE practice_events IS
  'Факты первой публикации карточек из API ЭНЭКА.Практик. id — id события в Практиках, ключ начисления practices:<id>';
COMMENT ON COLUMN practice_events.event_date IS 'Дата публикации по Europe/Minsk';

-- Доступ только service_role (VPS-скрипт)
ALTER TABLE practice_events ENABLE ROW LEVEL SECURITY;

-- Суммы — заглушки до согласования с HR. Выключены до релиза v2: скрипт копит события, но не начисляет
INSERT INTO gamification_event_types (key, name, description, coins, is_active, create_transaction)
VALUES
  ('practice_created', 'Публикация карточки практики',
   'Автор карточки ЭНЭКА.Практик при её первой публикации', 50, false, true),
  ('practice_approved', 'Одобрение карточки практики',
   'Эксперт, одобривший чужую карточку ЭНЭКА.Практик при её первой публикации', 30, false, true)
ON CONFLICT (key) DO NOTHING;
