# gamification-db

Схема базы данных системы геймификации. Справочник сотрудников, данные из Worksection, Revit-плагины, благодарности, ядро геймификации (события, транзакции, балансы, стрики).

---

## Логика работы

💎 начисляются всем сотрудникам из `ws_users` по email, независимо от регистрации в приложении. Регистрация (OAuth через Worksection) связывает `auth.users` с `ws_users.user_id`, а триггер `trg_link_ws_user_on_profile_insert` автоматически связывает `profiles` с `ws_users`.

Два параллельных потока начислений:

**Поток 1 — PG-триггеры (только начисление, не стрики):**

1. VPS `sync-plugin-launches` синкает запуски в `elk_plugin_launches`. Триггер `trg_award_revit_points` мгновенно начисляет 5 💎 за первый плагин дня (UPSERT баланса inline). Стрики триггер не трогает — это делает `compute-revit-gamification`.
2. Благодарности записываются через Server Action напрямую в таблицу `gratitudes`. Триггер `trg_award_gratitude_points_v2` начисляет +20 получателю (UPSERT inline).

**Поток 2 — VPS-оркестратор (Worksection + Revit + ачивки):**

1. Оркестратор запускает два независимых блока. **wsSteps**: sync-ws-users → sync-ws-projects → sync-ws-tasks → sync-ws-costs → sync-task-events → snapshot-task-percent → sync-ws-absences → compute-gamification → compute-achievements. **revitSteps**: sync-plugin-launches → compute-revit-gamification.
2. `compute-gamification` и `compute-revit-gamification` создают записи через RPC `process_gamification_event` (атомарно: лог + транзакция + баланс).
3. `compute-achievements` дёргает `fn_ach_snapshot_rankings` + `fn_ach_check_gratitude_achievements`.
4. Скрипты находятся в репозитории **eneca-dev/gamification-vps-scripts** (`src/scripts/`).

---

## Зависимости

- **Supabase Auth** — `auth.users`: регистрация, сессии, `auth.uid()`, `auth.jwt()`
- **Worksection API** — источник `ws_users`, `ws_projects`, `ws_tasks_l2/l3`, `ws_daily_reports`, `ws_daily_report_tasks`, `ws_task_actual_hours`, `ws_task_status_changes`, `ws_user_absences`
- **Elasticsearch / Kibana** — источник `elk_plugin_launches`
- **Приложение** — источник `gratitudes` (благодарности между сотрудниками)

---

## Cron-расписание (pg_cron)

| Расписание                              | Edge Function / RPC               | Что делает                                                       |
| --------------------------------------- | --------------------------------- | ---------------------------------------------------------------- |
| `0 22 1 * *` (1 число месяца, 22:00 UTC) | `fn_award_department_contest()`   | Начисление бонуса отделу-победителю по ревит-💎 за прошлый месяц  |
| `1 22 1 * *` (1 число месяца, 22:01 UTC) | `fn_award_revit_team_contest()`   | Начисление бонуса команде-победителю по ревит-💎 за прошлый месяц |
| `2 22 1 * *` (1 число месяца, 22:02 UTC) | `fn_award_ws_dept_contest()`      | Начисление бонуса отделу-победителю по WS-💎 за прошлый месяц     |
| `3 22 1 * *` (1 число месяца, 22:03 UTC) | `fn_award_ws_team_contest()`      | Начисление бонуса команде-победителю по WS-💎 за прошлый месяц    |

Все синки и расчёты (`sync-ws-*`, `compute-gamification`, `compute-achievements`, `sync-plugin-launches`, `compute-revit-gamification`) запускаются **VPS-оркестратором**, не через pg_cron. Расписание `sync-plugin-launches-daily` через pg_cron снято миграцией 042 после переноса на VPS.

---

## Вспомогательные SQL-функции

| Функция                                 | Что делает                                                                                                                                                                                    |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `my_email()`                            | Email текущего пользователя из JWT, нижний регистр                                                                                                                                            |
| `my_ws_user_id()`                       | UUID из `ws_users` по email из JWT                                                                                                                                                            |
| `get_user_id_by_email(email)`           | UUID из `auth.users` по email                                                                                                                                                                 |
| `increment_balance(p_user_id, p_coins)` | Атомарный UPSERT баланса в `gamification_balances`. Устаревшая — заменена `process_gamification_event`. Триггеры делают inline UPSERT                                                         |
| `process_gamification_event(...)`       | Атомарная функция для VPS-скрипта: INSERT event + INSERT transaction + UPSERT balance в одной транзакции. Дубли по idempotency_key пропускаются. При отрицательном `p_coins` списание ограничено текущим балансом (clamp к 0) — в транзакцию пишется фактическая сумма, остаток долга теряется. SECURITY DEFINER, доступ только service_role |
| `link_ws_user_on_profile_insert()`      | Триггер: при создании `profiles` связывает с `ws_users.user_id`                                                                                                                               |
| `custom_access_token_hook(event)`       | Auth Hook: добавляет `is_admin` и `ws_user_id` из `ws_users` в JWT claims при каждом выпуске/рефреше токена                                                                                   |
| `fn_award_department_contest()`         | Ежемесячное начисление бонуса отделу-победителю по ревит-💎. Метрика: `total_coins × (users_earning / total_employees)`       |
| `fn_award_revit_team_contest()`         | То же для команды по ревит-💎. Та же формула с вовлечённостью                                                                 |
| `fn_award_ws_dept_contest()`            | Ежемесячное начисление бонуса отделу-победителю по WS-💎. Метрика: `total_coins / total_employees`                           |
| `fn_award_ws_team_contest()`            | То же для команды по WS-💎. Та же формула среднего                                                                            |

---

## Таблицы

### Группа A: Справочник сотрудников и авторизация

#### `ws_users` (575 строк)

Мастер-список сотрудников. Синкается скриптом `sync-ws-users` из Worksection API. Центральная таблица — на неё ссылаются все gamification-таблицы через FK.

| Колонка           | Тип                    | Описание                                                             |
| ----------------- | ---------------------- | -------------------------------------------------------------------- |
| `id`              | uuid PK                |                                                                      |
| `ws_user_id`      | text UNIQUE            | ID в Worksection                                                     |
| `email`           | text UNIQUE            | Нижний регистр (CHECK). Ключ связи со всеми source-таблицами         |
| `first_name`      | text                   |                                                                      |
| `last_name`       | text                   |                                                                      |
| `department`      | text NULL              | Полное название: "(КР гражд) Конструктивные решения"                 |
| `department_code` | text NULL              | Код отдела: КР, ОВ, ЭС, АР, ТМ...                                    |
| `team`            | text NULL              | Команда внутри отдела                                                |
| `user_id`         | uuid NULL → auth.users | Заполняется при OAuth-входе                                          |
| `is_admin`        | boolean DEFAULT false  | Флаг администратора. Попадает в JWT через `custom_access_token_hook` |
| `is_active`       | boolean                | Деактивация при отсутствии в WS API                                  |
| `synced_at`       | timestamptz            | Время последнего изменения записи синком — не дата появления         |
| `created_at`      | timestamptz NOT NULL DEFAULT now() | Первая синхронизация из WS. Неизменяема (триггер `trg_ws_users_keep_created_at`). У записей до 2026-12-17 восстановлена по самому раннему следу (statuses, events, profile) |
| `decree_returned_at` | timestamptz | Когда синк перевёл сотрудника из команды «Декретный» в другую (`trg_ws_users_mark_decree_return`; следом `trg_ws_users_grant_on_decree_return` пробует начислить за адаптацию). Истории до 2026-12-17 нет |

**Частота обновления:** ежедневно (VPS-оркестратор). Обновляет существующие записи, деактивирует удалённых, реактивирует вернувшихся. Никогда не удаляет строки — только `is_active = false`. Поля `user_id`, `department_code` и `is_admin` не трогаются синком.

#### `profiles` (2 строки)

Профили зарегистрированных пользователей. Создаётся при первом OAuth-входе.

| Колонка      | Тип                  | Описание |
| ------------ | -------------------- | -------- |
| `user_id`    | uuid PK → auth.users |          |
| `first_name` | text                 |          |
| `last_name`  | text                 |          |
| `email`      | text UNIQUE          |          |
| `team`       | text NULL            |          |
| `department` | text NULL            |          |
| `created_at` | timestamptz          |          |
| `updated_at` | timestamptz          |          |

**Частота обновления:** при каждом входе пользователя. Триггер `trg_link_ws_user_on_profile_insert` при создании профиля автоматически проставляет `ws_users.user_id`.

#### `worksection_tokens` (2 строки)

OAuth-токены Worksection для пользователей.

| Колонка         | Тип                  | Описание                 |
| --------------- | -------------------- | ------------------------ |
| `user_id`       | uuid PK → auth.users |                          |
| `access_token`  | text                 |                          |
| `refresh_token` | text                 |                          |
| `account_url`   | text                 | URL аккаунта Worksection |
| `expires_at`    | timestamptz          | Срок действия токена     |
| `updated_at`    | timestamptz          |                          |

**Частота обновления:** при OAuth-авторизации. Токены имеют срок действия и могут быть просрочены.

---

### Группа B: Данные из Worksection

Синкаются VPS-скриптами из Worksection API. Все таблицы — **upsert** при синке (старые данные обновляются, не стираются).

#### `ws_projects` (69 строк)

Активные проекты с тегом "eneca.work sync".

| Колонка         | Тип         | Описание                 |
| --------------- | ----------- | ------------------------ |
| `id`            | uuid PK     |                          |
| `ws_project_id` | text UNIQUE | ID проекта в Worksection |
| `name`          | text        |                          |
| `status`        | text        | `active` / `archived`    |
| `tag`           | text NULL   | Тег проекта              |
| `synced_at`     | timestamptz |                          |

**Частота обновления:** ежедневно. Скрипт `sync-ws-projects` добавляет новые, обновляет имена, архивирует удалённые. Строки не удаляются.

#### `ws_tasks_l2` (4517 строк)

Задачи 2-го уровня (разделы внутри проекта).

| Колонка          | Тип                  | Описание              |
| ---------------- | -------------------- | --------------------- |
| `id`             | uuid PK              |                       |
| `ws_task_id`     | text UNIQUE          |                       |
| `ws_project_id`  | text                 |                       |
| `parent_l1_id`   | text NULL            | ID задачи L1 (группа) |
| `parent_l1_name` | text NULL            | Название группы       |
| `name`           | text                 |                       |
| `assignee_id`    | uuid NULL → ws_users |                       |
| `assignee_email` | text NULL            |                       |
| `max_time`       | numeric NULL         | Бюджет часов          |
| `date_closed`    | timestamptz NULL     |                       |
| `synced_at`      | timestamptz          |                       |

**Частота обновления:** ежедневно. Скрипт `sync-ws-tasks` парсит дерево задач из всех проектов. Upsert по `ws_task_id`.

#### `ws_tasks_l3` (11 083 строки)

Задачи 3-го уровня (конкретные работы внутри разделов).

| Колонка          | Тип                           | Описание                                                                                                       |
| ---------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `id`             | uuid PK                       |                                                                                                                |
| `ws_task_id`     | text UNIQUE                   |                                                                                                                |
| `ws_project_id`  | text                          |                                                                                                                |
| `parent_l2_id`   | text → ws_tasks_l2.ws_task_id |                                                                                                                |
| `name`           | text                          |                                                                                                                |
| `assignee_id`    | uuid NULL → ws_users          |                                                                                                                |
| `assignee_email` | text NULL                     |                                                                                                                |
| `percent`        | smallint NULL                 | Процент выполнения (0-100)                                                                                     |
| `max_time`       | numeric NULL                  | Бюджет часов                                                                                                   |
| `custom_status`  | text NULL                     | Кастомный статус из тегов «Система планирования» (В работе, План, Пауза, Приостановлено, Согласование, Готово) |
| `date_end`       | date NULL                     | Плановая дата завершения из WS API                                                                             |
| `date_closed`    | timestamptz NULL              |                                                                                                                |
| `synced_at`      | timestamptz                   |                                                                                                                |

**Частота обновления:** ежедневно. Upsert по `ws_task_id`. Процент парсится из тегов задач.

#### `ws_task_actual_hours` (5604 строки)

Фактические трудозатраты по задачам L3.

| Колонка       | Тип                       | Описание       |
| ------------- | ------------------------- | -------------- |
| `id`          | uuid PK                   |                |
| `ws_task_id`  | text UNIQUE → ws_tasks_l3 |                |
| `total_hours` | numeric                   | Суммарные часы |
| `synced_at`   | timestamptz               |                |

**Частота обновления:** ежедневно. Скрипт `sync-ws-costs` суммирует таймтрекинг. Upsert — перезаписывает total_hours.

#### `ws_task_actual_hours_l2` (0 строк)

Фактические трудозатраты по задачам L2. Структура идентична `ws_task_actual_hours`, FK → `ws_tasks_l2`.

**Частота обновления:** ежедневно. Пока пустая — заполняется `sync-ws-costs`.

#### `ws_daily_reports` (173 строки)

Ежедневные отчёты о трудозатратах по сотрудникам.

| Колонка       | Тип                  | Описание               |
| ------------- | -------------------- | ---------------------- |
| `id`          | uuid PK              |                        |
| `user_id`     | uuid NULL → ws_users |                        |
| `user_email`  | text                 |                        |
| `report_date` | date                 |                        |
| `total_hours` | numeric              | Суммарные часы за день |
| `synced_at`   | timestamptz          |                        |

**Частота обновления:** ежедневно. Скрипт `sync-ws-costs` агрегирует часы по сотрудникам за каждый рабочий день. Upsert по (user_email, report_date). Наличие записи = сотрудник вёл таймтрекинг в этот день (зелёный день WS).

#### `ws_task_percent_snapshots` (11 083 строки)

Ежедневные снапшоты процента выполнения задач L3.

| Колонка         | Тип                | Описание |
| --------------- | ------------------ | -------- |
| `id`            | uuid PK            |          |
| `ws_task_id`    | text → ws_tasks_l3 |          |
| `percent`       | smallint NULL      |          |
| `snapshot_date` | date               |          |

**Частота обновления:** ежедневно. Скрипт `snapshot-task-percent` копирует текущий `percent` из `ws_tasks_l3`. UNIQUE по (ws_task_id, snapshot_date). Используется для определения task dynamics violations (бюджет расходуется, но процент не меняется).

#### `ws_task_budget_checkpoints` (0 строк)

Чекпоинты бюджета задач L3 (кратные 20%, без верхней границы: 20/40/60/80/100/120/140/…).

| Колонка                     | Тип                       | Описание                                                                                   |
| --------------------------- | ------------------------- | ------------------------------------------------------------------------------------------ |
| `id`                        | uuid PK                   |                                                                                            |
| `ws_task_id`                | text UNIQUE → ws_tasks_l3 |                                                                                            |
| `last_checkpoint`           | smallint DEFAULT 0        | Последний пройденный чекпоинт (кратный 20, без верхней каппы — фиксирует и перерасход)     |
| `percent_at_checkpoint`     | smallint NULL             | Процент задачи на момент чекпоинта                                                         |
| `assignee_id_at_checkpoint` | uuid NULL                 | Ассайни на момент чекпоинта. Используется для детекта смены исполнителя и тихого сброса    |
| `updated_at`                | timestamptz               |                                                                                            |

**Частота обновления:** по мере прохождения чекпоинтов в `compute-gamification`. Пока пустая.

**Поведение (тихие upsert'ы без нарушения):**
- Первое появление задачи в отслеживании — строка создаётся с текущим `assignee_id`.
- Смена ассайни (`assignee_id_at_checkpoint` != текущий `ws_tasks_l3.assignee_id`) — чекпоинт пересобирается на нового исполнителя.
- Падение `budget_percent` ниже `last_checkpoint` (переоткрытие с увеличением `max_time`) — чекпоинт откатывается к текущему уровню.

#### `ws_user_absences` (32 строки)

Дни отсутствия сотрудников.

| Колонка        | Тип                  | Описание                                                                        |
| -------------- | -------------------- | ------------------------------------------------------------------------------- |
| `id`           | uuid PK              |                                                                                 |
| `user_id`      | uuid NULL → ws_users |                                                                                 |
| `user_email`   | text                 |                                                                                 |
| `absence_type` | text CHECK           | `vacation` / `sick_leave` / `sick_day`                                          |
| `absence_date` | date                 |                                                                                 |
| `synced_at`    | timestamptz          |                                                                                 |
| `ws_task_id`   | text NULL            | ID подзадачи WS под `4905680` (только для `sick_day`); для расписания — NULL    |

UNIQUE `(user_email, absence_date, absence_type)`. Частичный индекс `idx_ws_user_absences_ws_task_id` на `ws_task_id WHERE NOT NULL` — используется для быстрого DELETE при изменении/удалении подзадачи сикдея.

**Частота обновления:** ежедневно в 00:00 Минска. Скрипт `sync-ws-absences` живёт в VPS-репозитории `gamification-vps-scripts/src/scripts/sync-ws-absences.ts` и запускается там Docker cron'ом как часть пайплайна orchestrator'а (Edge Function для этого синка не используется — была удалена как мёртвый код). Синкает из двух независимых источников:

- **`vacation` / `sick_leave`** — расписание отпусков/больничных, WS API `get_users_schedule` за `targetDate` (вчера). Upsert с `ignoreDuplicates`.
- **`sick_day`** — события за последние **8 дней** в HR-проекте (WS API `get_events&period=8d&id_project=130340`), фильтр по `object.page` содержит `/4905680/`. На каждый уникальный `task_id` берётся последнее событие. Для `post`/`update` — догрузка `get_task` ради актуальных `user_to`/`date_start`/`date_end` и запись всего диапазона дат подзадачи. Для `delete` — удаление по `ws_task_id`. Перед вставкой все строки текущих затронутых задач предварительно удаляются по `ws_task_id`, чтобы корректно обработать сужение/смещение диапазона. Окно 8d покрывает согласованную с HR границу «не раньше 7 дней до сикдея, не позже даты сикдея» с суточным буфером.

Используется для заморозки стриков и пропуска нарушений.

#### `ws_task_status_changes`

История смен статусов планирования из WS API get_events. Синкается скриптом `sync-task-events` (period=1d1h). Используется `compute-gamification` для определения, была ли задача «В работе» в течение дня.

| Колонка            | Тип                  | Описание |
| ------------------ | -------------------- | -------- |
| `id`               | uuid PK              |          |
| `ws_task_id`       | text NOT NULL        |          |
| `old_status`       | text NULL            |          |
| `new_status`       | text NULL            |          |
| `changed_at`       | timestamptz NOT NULL |          |
| `changed_by_email` | text NULL            |          |
| `event_date`       | date NOT NULL        |          |
| `synced_at`        | timestamptz          |          |

UNIQUE по `(ws_task_id, changed_at)` — защита от дублей при повторном запуске.

**Частота обновления:** ежедневно. Скрипт `sync-task-events` парсит теги «Система планирования» из WS API `get_events`. Upsert с `ignoreDuplicates` — повторный запуск безопасен.

#### `ws_daily_report_tasks`

Детализированные записи трудозатрат по задачам за день. Синкается скриптом `sync-ws-costs` вместе с `ws_daily_reports`. Используется `compute-gamification` (шаг 1d) для проверки неверного статуса.

| Колонка      | Тип                  | Описание |
| ------------ | -------------------- | -------- |
| `id`         | uuid PK              |          |
| `user_email` | text NOT NULL        |          |
| `user_id`    | uuid NULL → ws_users |          |
| `ws_task_id` | text NOT NULL        |          |
| `cost_date`  | date NOT NULL        |          |
| `hours`      | numeric NOT NULL     |          |
| `synced_at`  | timestamptz          |          |

UNIQUE(user_email, ws_task_id, cost_date).

**Частота обновления:** ежедневно. Скрипт `sync-ws-costs` синкает вместе с `ws_daily_reports`. Upsert по (user_email, ws_task_id, cost_date).

---

### Группа B2: Производственный календарь

#### `calendar_holidays` (0 строк)

Праздники и нерабочие дни. Управляется админами (`ws_users.is_admin`).

| Колонка      | Тип                    | Описание                              |
| ------------ | ---------------------- | ------------------------------------- |
| `id`         | bigint PK (identity)   |                                       |
| `date`       | date UNIQUE            | Дата праздника                        |
| `name`       | text                   | Название ("День Победы", "Новый год") |
| `created_by` | uuid NULL → auth.users | Кто добавил                           |
| `created_at` | timestamptz            |                                       |

**Эффект:** VPS-скрипт `compute-gamification` пропускает этот день (не обрабатывает). Фронтенд показывает как серый (выходной).

**RLS:** чтение — все authenticated, управление — только админы.

#### `calendar_workdays` (0 строк)

Рабочие переносы (когда выходной становится рабочим). Управляется админами.

| Колонка      | Тип                    | Описание                            |
| ------------ | ---------------------- | ----------------------------------- |
| `id`         | bigint PK (identity)   |                                     |
| `date`       | date UNIQUE            | Дата переноса (суббота/воскресенье) |
| `name`       | text                   | Причина ("Перенос с 31 декабря")    |
| `created_by` | uuid NULL → auth.users | Кто добавил                         |
| `created_at` | timestamptz            |                                     |

**Эффект:** VPS-скрипт обрабатывает этот день как рабочий (несмотря на Сб/Вс). Фронтенд показывает как рабочий день (не серый).

**RLS:** чтение — все authenticated, управление — только админы.

---

### Группа C: Source-таблицы из внешних систем

#### `elk_plugin_launches` (4103 строки)

Запуски Revit-плагинов. Синкается из Elasticsearch/Kibana. Одна строка на (user_email, work_date, plugin_name).

| Колонка        | Тип               | Описание                                                     |
| -------------- | ----------------- | ------------------------------------------------------------ |
| `id`           | uuid PK           |                                                              |
| `user_email`   | text              | Нижний регистр                                               |
| `work_date`    | date              | Всегда вчерашний день при вставке синком                     |
| `plugin_name`  | text              | Название плагина (ShareModel, LookupTables, LinksManager...) |
| `launch_count` | integer CHECK > 0 | Количество запусков за день                                  |
| `synced_at`    | timestamptz       |                                                              |

**Частота обновления:** ежедневно VPS-скриптом `sync-plugin-launches` (часть `revitSteps` оркестратора). Одна строка = один пользователь + один плагин + один день. Upsert по (user_email, work_date, plugin_name). Старые данные не стираются.

**Триггер:** `trg_award_revit_points` → `fn_award_revit_points()` — начисляет `revit_using_plugins` (+10) за первый плагин дня (идемпотентно через `details.plugins[]`). Стрики и milestones — отдельным VPS-скриптом `compute-revit-gamification` (миграция 040).

#### `practice_events`

Факты первой публикации карточек ЭНЭКА.Практик из API Практик. PK `id` — id события в Практиках. RLS включён без политик: доступ только `service_role`.

| Колонка        | Тип         | Описание                                                       |
| -------------- | ----------- | -------------------------------------------------------------- |
| `type`         | text CHECK  | `practice_created` / `practice_approved`                       |
| `email`        | text        | Нижний регистр, на момент публикации                           |
| `practice_id`  | uuid        | Карточка; общая у создания и одобрения                         |
| `published_at` | timestamptz | Время публикации                                               |
| `event_date`   | date        | Дата публикации по Минску                                      |
| `user_id`      | uuid FK NULL| `ws_users.id`; NULL — сотрудник не найден, повтор каждую ночь  |
| `awarded_at`   | timestamptz NULL | Когда начислено; NULL — не начислено (в т.ч. тип выключен) |
| `synced_at`    | timestamptz |                                                                |

**Частота обновления:** ежедневно VPS-скриптом `sync-practices`, окно 7 дней. Upsert по `id` без перезаписи. Миграция `20261223104604_practice_events`.

#### `at_gratitudes` — устаревшая таблица (не используется)

Устаревшая таблица благодарностей из старой системы. Отключена, будет удалена. Благодарности теперь хранятся в таблице `gratitudes` (см. модуль `gratitudes`).

---

### Группа D: Ядро геймификации

Единая система начисления 💎. Данные пишутся двумя путями: PG-триггерами (Revit, благодарности) и VPS-скриптом `compute-gamification` (WS-события).

#### `gamification_event_types`

Справочник типов событий и их стоимость в 💎. Колонка `name` — человекочитаемое название для отображения в UI. Редактируется админами через `/admin/events`.

ИИ-проекты: `ai_norm_check_monthly`, `ai_tender_advisor_monthly`, `ai_tender_digest_monthly` настроены на 200 💎, но остаются выключенными (`is_active=false`, `create_transaction=false`). Данные хранятся в `ai_norm_checks` (проверки) и `ai_tender_usage_daily` (дневные счётчики Tender, соответствия сотрудникам в `tender_email_aliases`); это не транзакции.

**С начислением/списанием 💎:**

| key                          | coins | description                                              |
| ---------------------------- | ----- | -------------------------------------------------------- |
| `master_planner`             | +450  | Мастер планирования: 10 задач L3 подряд в бюджете        |
| `ws_streak_90`               | +300  | Бонус за стрик 90 зелёных дней (WS)                      |
| `budget_ok_l2`               | +200  | Раздел L2 закрыт в рамках бюджета (30 дней)              |
| `team_contest_top1_bonus`    | +200  | Бонус каждому сотруднику отдела-победителя               |
| `revit_streak_30_bonus`      | +100  | Бонус за стрик 30 дней (Revit)                           |
| `ws_streak_30`               | +100  | Бонус за стрик 30 зелёных дней (WS)                      |
| `budget_ok_l3`               | +50   | Задача L3 закрыта в рамках бюджета (30 дней)             |
| `revit_streak_7_bonus`       | +25   | Бонус за стрик 7 дней (Revit)                            |
| `ws_streak_7`                | +25   | Бонус за стрик 7 зелёных дней (WS)                       |
| `gratitude_recipient_points` | +20   | 💎 получателю благодарности                              |
| `revit_using_plugins`        | +10   | 💎 за использование плагина                              |
| `promo_code_onboarding`      | +50   | Промокод адаптации (см. `promo-codes.md`)                |
| `budget_ok_l3_lead_bonus`    | +5    | Бонус тимлиду L2 за закрытие дочерней L3 в бюджете       |
| `green_day`                  | +3    | Зелёный день (все проверки пройдены)                     |
| `budget_revoked_l3_lead`     | -5    | Отзыв бонуса тимлиду: бюджет L3 превышен                 |
| `budget_revoked_l3`          | -50   | Отзыв 💎: бюджет L3 превышен после approval              |
| `budget_revoked_l2`          | -200  | Отзыв 💎: бюджет L2 превышен после approval              |
| `wrong_status_report`        | -3    | Время внесено в задачу L3 не в статусе «В работе»        |
| `deadline_ok_l3`             | +3    | Задача закрыта до плановой даты (проверка через 30 дней) |
| `deadline_revoked_l3`        | -3    | Бонус за срок отозван: задача переоткрыта после approval |

**Информационные (0 💎, фиксируют факт события):**

| key                         | description                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------- |
| `red_day`                   | Красный день (есть нарушения)                                                               |
| `task_dynamics_violation`   | Нарушение динамики: метка % не обновлена                                                    |
| `section_red`               | Дисциплина раздела: нарушение у исполнителя L3                                              |
| `budget_exceeded_l3`        | Бюджет L3 превышен при проверке                                                             |
| `budget_exceeded_l2`        | Бюджет L2 превышен при проверке                                                             |
| `streak_reset_timetracking` | Стрик сброшен: не внёс время                                                                |
| `streak_reset_dynamics`     | Стрик сброшен: нарушение динамики задачи                                                    |
| `streak_reset_section`      | Стрик сброшен: нарушение в разделе                                                          |
| `master_planner_reset`      | Серия мастера планирования сброшена                                                         |
| `balance_correction`        | Разовая техническая коррекция баланса (миграция 028, clamp отрицательных к 0). `is_active = false` |

**Частота обновления:** вручную администратором. Таблица-справочник.

#### `gamification_event_logs` (2890 строк)

Журнал всех событий геймификации.

| Колонка           | Тип                                 | Описание                                            |
| ----------------- | ----------------------------------- | --------------------------------------------------- |
| `id`              | uuid PK                             |                                                     |
| `user_id`         | uuid → ws_users                     |                                                     |
| `user_email`      | text                                | Денормализовано для удобства                        |
| `event_type`      | text → gamification_event_types.key |                                                     |
| `source`          | text                                | Источник: `revit`, `gratitudes`, `ws`, `shop`, `contest`, `achievements`, `promo_code` |
| `event_date`      | date                                | Дата события                                        |
| `details`         | jsonb NULL                          | Детали (plugin_name, launch_count, gratitude_id...) |
| `idempotency_key` | text UNIQUE NULL                    | Защита от дублей                                    |
| `created_at`      | timestamptz                         |                                                     |

**Формат `details` по source:**

| source     | Поля details                                       |
| ---------- | -------------------------------------------------- |
| `revit`    | `plugin_name`, `launch_count`                      |
| `gratitudes` | `gratitude_id`, `sender_email`                   |
| `ws`       | `ws_task_id`, `ws_task_name`, `ws_project_id`, ... |

**Частота обновления:** при каждом синке. Append-only — строки не удаляются и не обновляются. Idempotency key гарантирует отсутствие дублей.

#### `gamification_transactions` (2890 строк)

Финансовый журнал начислений/списаний 💎.

| Колонка      | Тип                                   | Описание                                             |
| ------------ | ------------------------------------- | ---------------------------------------------------- |
| `id`         | uuid PK                               |                                                      |
| `user_id`    | uuid → ws_users                       |                                                      |
| `user_email` | text                                  |                                                      |
| `event_id`   | uuid UNIQUE → gamification_event_logs | 1:1 связь с событием                                 |
| `coins`      | integer                               | Положительный = начисление, отрицательный = списание |
| `byn_amount` | numeric(12,2)                         | Эквивалент в BYN на момент создания. Заполняется триггером `trg_set_byn_amount` (BEFORE INSERT) автоматически как `coins / current_crystal_rate()`, если не задано явно |
| `created_at` | timestamptz                           |                                                      |

**Частота обновления:** при каждом синке вместе с `gamification_event_logs`. Append-only. Одна транзакция = одно событие (UNIQUE на `event_id`).

#### `gamification_balances` (271 строка)

Текущий баланс 💎 каждого сотрудника.

| Колонка       | Тип                | Описание |
| ------------- | ------------------ | -------- |
| `user_id`     | uuid PK → ws_users |          |
| `total_coins` | integer DEFAULT 0  |          |
| `updated_at`  | timestamptz        |          |

**Частота обновления:** атомарно при каждом начислении через inline UPSERT в триггерах. Upsert — создаётся при первом начислении, далее инкрементируется.

Баланс не уходит ниже 0. `process_gamification_event` при отрицательном `p_coins` ограничивает списание доступным балансом и пишет в `gamification_transactions` фактическую сумму — инвариант `SUM(transactions) = balance` сохраняется. Остаток «долга» теряется (см. event_type `balance_correction` для исторических данных).

Если баланс рассинхронизировался — пересчитать:

```sql
UPDATE gamification_balances b
SET total_coins = COALESCE((SELECT SUM(coins) FROM gamification_transactions t WHERE t.user_id = b.user_id), 0),
    updated_at = now();
```

После запуска `process_gamification_event` clamp'ит штрафы по факту, поэтому `SUM(transactions)` уже не может быть отрицательной для новых транзакций.

#### `promo_codes`

Личные промокоды адаптации: одна строка на почту (`UNIQUE(email)`), активация отмечается в той же строке (`redeemed_at`, `redeemed_by`, `event_id`). RLS без политик, доступ только через service_role, активация — `redeem_promo_code`. Подробнее — `promo-codes.md`.

#### `revit_user_streaks` (267 строк)

Снапшот стриков по Revit-плагинам. Обновляется VPS-скриптом `compute-revit-gamification`. UI читает не из этой таблицы, а из view `revit_user_streaks_effective` (актуальный walk-расчёт).

| Колонка                    | Тип                                  | Описание                                         |
| -------------------------- | ------------------------------------ | ------------------------------------------------ |
| `user_id`                  | uuid PK → ws_users ON DELETE CASCADE |                                                  |
| `current_streak`           | integer DEFAULT 0                    | Снапшот для milestone-сравнения «было/стало»     |
| `best_streak`              | integer DEFAULT 0                    | Максимальная серия за всё время                  |
| `streak_start_date`        | date NULL                            | Якорь walk'а — день первого green в текущей серии |
| `completed_cycles`         | integer DEFAULT 0                    | Сколько раз пройден 30-дневный цикл              |
| `pending_reset_date`       | date NULL                            | Дата red, грейс на покупку щита 24h              |
| `pending_reset_expires_at` | timestamptz NULL                     | Когда грейс истечёт                              |
| `pending_gap_days`         | integer NULL                         | Legacy от старой модели, не используется         |
| `last_green_date`          | date NULL                            | Legacy от старого триггера, не используется      |
| `is_frozen`                | boolean DEFAULT false                | Legacy, не используется                          |
| `updated_at`               | timestamptz                          |                                                  |

**Частота обновления:** ежедневно VPS-скриптом `compute-revit-gamification` (миграция 040). Phase 1 финализирует просроченные pending. Phase 2 в рабочий день: green → читает `current_streak` из view, выдаёт milestones 7/30 по пересечению порога. Red → ставит pending на 24h, если стрик > 0.

#### `revit_user_streaks_effective` (view)

Актуальный walk-расчёт Revit-стрика на чтение. Зеркало `ws_user_streaks_effective`. Walk идёт от `streak_start_date` до `fn_minsk_today() - 1` прямо по `elk_plugin_launches`, `ws_user_absences`, `calendar_holidays`, `calendar_workdays`. Дельты: green=+1, weekend/holiday=+1, absent=0, red=0. Pending grace: пока `pending_reset_expires_at > now()` — возвращает замороженный `current_streak` из таблицы. После — пересчитанный walk'ом.

#### `ws_user_streaks` (558 строк)

Стрики по таймтрекингу в Worksection.

| Колонка             | Тип                | Описание                                                       |
| ------------------- | ------------------ | -------------------------------------------------------------- |
| `user_id`           | uuid PK → ws_users |                                                                |
| `current_streak`    | integer DEFAULT 0  | Снапшот стрика на момент vps-прогона (используется для milestone-сравнения «было/стало»). Источник истины для UI — view `ws_user_streaks_effective` |
| `longest_streak`    | integer DEFAULT 0  |                                                                |
| `streak_start_date` | date NULL          | Якорь walk'а: первый день текущего стрика. После Phase 1 finalize устанавливается на `pending_reset_date + 1` (день после red), чтобы выходные между red и следующим зелёным учитывались по +1 |
| `completed_cycles`  | integer DEFAULT 0  | Счётчик завершённых 90-дневных стриков                         |
| `pending_reset_date` | date NULL         | Дата red, поставившего стрик в pending (24ч grace)             |
| `pending_reset_expires_at` | timestamptz NULL | Истечение грейса. Пока активен — view возвращает замороженное `current_streak` |
| `updated_at`        | timestamptz        |                                                                |

**Источник истины для числа стрика:** view `ws_user_streaks_effective` (read-time расчёт). См. `streak-panel.md` и `gamification-events.md` (раздел «Стрик WS»). Таблица обновляется vps-скриптом раз в сутки как снапшот.

#### `budget_pending` (0 строк)

Очередь отложенных выплат за соблюдение бюджета задач (проверка через 30 дней после закрытия).

| Колонка          | Тип                     | Описание                                          |
| ---------------- | ----------------------- | ------------------------------------------------- |
| `id`             | uuid PK                 |                                                   |
| `ws_task_l2_id`  | text NULL → ws_tasks_l2 |                                                   |
| `ws_task_l3_id`  | text NULL → ws_tasks_l3 |                                                   |
| `assignee_id`    | uuid → ws_users         |                                                   |
| `assignee_email` | text                    |                                                   |
| `closed_at`      | timestamptz             | Дата закрытия задачи                              |
| `eligible_date`  | date                    | Дата, когда можно проверить (closed_at + 30 дней) |
| `status`         | text CHECK              | `pending` / `approved` / `revoked`                |
| `checked_at`     | timestamptz NULL        |                                                   |

**Частота обновления:** заполняется `compute-gamification` при закрытии задач. Проверяется ежедневно — если `eligible_date` наступила и задача всё ещё в бюджете → `approved` и начисление. Пока пустая.

#### `deadline_pending` (0 строк)

Очередь отложенных проверок сроков задач L3 (аналогично `budget_pending`). Создаётся при закрытии задачи L3 с `date_end`. Проверяется через 30 дней.

| Колонка          | Тип                           | Описание                                          |
| ---------------- | ----------------------------- | ------------------------------------------------- |
| `id`             | uuid PK                       |                                                   |
| `ws_task_l3_id`  | text → ws_tasks_l3.ws_task_id |                                                   |
| `assignee_id`    | uuid NOT NULL → ws_users      |                                                   |
| `assignee_email` | text NOT NULL                 |                                                   |
| `closed_at`      | timestamptz NOT NULL          | Дата закрытия задачи                              |
| `planned_end`    | date NOT NULL                 | Плановая дата завершения                          |
| `eligible_date`  | date NOT NULL                 | Дата, когда можно проверить (closed_at + 30 дней) |
| `status`         | text CHECK                    | `pending` / `approved` / `revoked`                |
| `checked_at`     | timestamptz NULL              |                                                   |

**Частота обновления:** заполняется `compute-gamification` при закрытии задач L3 с `date_end`. Проверяется ежедневно — если `eligible_date` наступила и задача закрыта до `planned_end` → `approved` и начисление `deadline_ok_l3`. Если задача переоткрыта после approval → `revoked` и списание `deadline_revoked_l3`. Пока пустая.

---

### Views

#### `ws_daily_statuses` (таблица)

Статус дня сотрудника: `green` / `red` / `absent`. Заполняется VPS-скриптом `compute-gamification` (upsert по user_id + date). PK: `(user_id, date)`. Колонки: `status`, `absence_type`, `red_reasons` (jsonb). Нет записи = скрипт ещё не обработал день.

`red_reasons` — массив объектов с причинами красного дня. Каждый объект содержит `type` и опциональные поля задачи:

- `{ type: 'red_day' }` — не внесён отчёт
- `{ type: 'task_dynamics_violation', ws_task_id, ws_task_name, ws_project_id, ws_l2_id }` — не сменён процент готовности
- `{ type: 'section_red', ws_task_id, ws_task_name, ws_project_id, ws_l2_id }` — нарушение в подчинённой задаче (для ТЛ)

#### `view_daily_statuses` (deprecated)

Устаревший view. Заменён таблицей `ws_daily_statuses`. Оставлен для обратной совместимости, будет удалён.

#### `view_user_transactions`

JOIN `gamification_transactions` + `gamification_event_logs` + `gamification_event_types` — полная история транзакций с описаниями.

#### `view_budget_pending_status`

Статус отложенных бюджетных выплат с данными задач, проектов и оставшимися днями до проверки.

#### `v_gratitudes_feed` — устаревшая вьюха (не используется)

Устаревшая лента благодарностей на базе `at_gratitudes`. Отключена, будет удалена.

#### `view_department_revit_contest`

Сумма ревит-💎 по отделам за текущий месяц. Используется в `getDepartmentAutomationStats()` для рейтинга соревнования. Колонки: `department_code`, `users_earning`, `total_employees`, `total_coins`. Отделы без 💎 показываются с `total_coins = 0`.

---

## Триггеры

| Триггер                              | Таблица               | Функция                            | Что делает                                                                          |
| ------------------------------------ | --------------------- | ---------------------------------- | ----------------------------------------------------------------------------------- |
| `trg_award_revit_points`             | `elk_plugin_launches` | `fn_award_revit_points()`          | +5 за первый плагин дня (идемпотентно через `details.plugins[]`), inline UPSERT баланса. Стрики и milestones — не трогает (см. `compute-revit-gamification`) |
| `trg_award_gratitude_points`         | `at_gratitudes`       | `fn_award_gratitude_points()`      | +20 получателю благодарности, лимит 1/отправитель/неделю, inline UPSERT баланса     |
| `trg_link_ws_user_on_profile_insert` | `profiles`            | `link_ws_user_on_profile_insert()` | При создании профиля связывает `ws_users.user_id`                                   |

Идемпотентность: триггеры используют `idempotency_key` с `ON CONFLICT DO NOTHING`.

Процесс записи в триггерах (атомарно):

1. `INSERT gamification_event_logs` с `idempotency_key` → ON CONFLICT DO NOTHING
2. `INSERT gamification_transactions` (event_id, coins)
3. `UPSERT gamification_balances` (total_coins += coins) — inline, без вызова `increment_balance()`

---

## Edge Functions (Supabase)

WS-функции удалены — их полностью заменили VPS-скрипты. После миграции 040+ Revit-синк и расчёт стрика тоже на VPS; Edge Function `sync-plugin-launches` оставлена «холодной» для экстренного ручного вызова.

| Функция                | Что делает                                                                | Расписание                         |
| ---------------------- | ------------------------------------------------------------------------- | ---------------------------------- |
| `sync-plugin-launches` | Holdover: синк Kibana → `elk_plugin_launches`. Без побочных эффектов     | cron снят (миграция 042)           |
| `sync-gratitudes`      | Устаревшая. Синк из старой системы. Отключена                             | —                                  |
| `sync-plugin`          | Legacy. Не используется                                                   | —                                  |

VPS-скрипты, заменившие Edge Function `sync-plugin-launches`:
- `sync-plugin-launches` (`src/scripts/sync-plugin-launches.ts`) — Kibana → DB.
- `compute-revit-gamification` (`src/scripts/compute-revit-gamification.ts`) — финализация pending + milestones.
- `compute-achievements` (`src/scripts/compute-achievements.ts`) — `fn_ach_snapshot_rankings` + `fn_ach_check_gratitude_achievements`.

---

## VPS-скрипты (eneca-dev/gamification-vps-scripts)

Репозиторий: **eneca-dev/gamification-vps-scripts**, директория `src/`.

### Оркестратор (`orchestrator.ts`)

Запускает 8 скриптов последовательно, собирает статистику, отправляет уведомление в Telegram.

### Скрипты (`scripts/`)

| Скрипт                     | Целевые таблицы                                                                                                                                                                                                      | Что делает                                                                                                                                                                      |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sync-ws-users.ts`         | `ws_users`                                                                                                                                                                                                           | Синк сотрудников из WS API. Insert/update/deactivate/reactivate                                                                                                                 |
| `sync-ws-projects.ts`      | `ws_projects`                                                                                                                                                                                                        | Синк проектов с тегом "eneca.work sync". Insert/update/archive                                                                                                                  |
| `sync-ws-tasks.ts`         | `ws_tasks_l2`, `ws_tasks_l3`                                                                                                                                                                                         | Парсинг дерева задач L1→L2→L3 из всех проектов                                                                                                                                  |
| `sync-ws-costs.ts`         | `ws_daily_reports`, `ws_daily_report_tasks`, `ws_task_actual_hours`, `ws_task_actual_hours_l2`                                                                                                                       | Синк таймтрекинга: дневные отчёты + детализация по задачам + фактические часы                                                                                                   |
| `snapshot-task-percent.ts` | `ws_task_percent_snapshots`                                                                                                                                                                                          | Снапшот текущего % задач L3                                                                                                                                                     |
| `sync-ws-absences.ts`      | `ws_user_absences`                                                                                                                                                                                                   | Синк отсутствий: vacation/sick_leave из `get_users_schedule` за вчера; sick_day — из `get_events&period=8d&id_project=130340` + `get_task` на каждую затронутую подзадачу под `4905680` |
| `sync-task-events.ts`      | `ws_task_status_changes`                                                                                                                                                                                             | Синк смен статусов из WS API get_events (period=1d1h). Парсит теги «Система планирования»                                                                                       |
| `compute-gamification.ts`  | `gamification_event_logs`, `gamification_transactions`, `gamification_balances`, `ws_user_streaks`, `ws_daily_statuses`, `budget_pending`, `deadline_pending`, `ws_task_budget_checkpoints`, `ws_daily_report_tasks` | Основной движок WS-геймификации: нарушения, статусы дней, стрики, бюджеты, дедлайны, транзакции. Пропускает Сб/Вс (кроме `calendar_workdays`) и праздники (`calendar_holidays`) |
| `sync-practices.ts`       | `practice_events`; при включённых типах — `gamification_event_logs`, `gamification_transactions`, `gamification_balances` | API ЭНЭКА.Практик за 7 дней → сопоставление по email → `process_gamification_event` (`practices:<id>`). Отдельный блок `practicesSteps` до достижений |

Ночной `catch-up-streak-milestones.ts` вызывает `fn_catch_up_streak_milestones()` после расчёта WS и Revit. Функция один раз читает каждый effective-стрик, идемпотентно выдаёт пропущенные бонусы 7/30/90 и закрывает циклы WS 90 / Revit 30. Для этой RPC установлен `statement_timeout = 30s`; запуск разрешён `service_role`. Для восстановления конкретной даты служебная роль может вызвать `fn_catch_up_streak_milestones_for_date(date)`. Она использует текущее состояние стриков, поэтому подходит для немедленного повтора пропущенного запуска; восстановление более старых дат требует отдельной сверки истории. Повторный вызов за ту же дату не должен создавать событий или транзакций. После восстановления прошлого дня необходимо обновить материализованные рейтинги и сверить сохранённый снимок рейтинга за `ranking_date`.

`compute-achievements` вызывает `fn_ach_snapshot_rankings()` после обоих расчётов. Функция обновляет шесть материализованных рейтингов, записывает снимок за предыдущий день и выдаёт достижения; для неё отдельно установлен `statement_timeout = 30s`. VPS-скрипт один раз повторяет вызов при SQLSTATE `57014` (тайм-аут), а затем сообщает об ошибке. Проверка достижений за благодарности выполняется отдельно. Если снимок всё же пропущен, повторять RPC можно только в тот же минский день и после проверки, что в рейтинги ещё не попали данные за более поздний день (`ranking_date` для WS, `event_date` для Revit, `work_date` для запусков). Иначе снимок и награды восстанавливают по исходным данным на пропущенную дату.

### Библиотеки (`lib/`)

| Файл          | Назначение                                                                          |
| ------------- | ----------------------------------------------------------------------------------- |
| `env.ts`      | Переменные окружения (SUPABASE_URL, SUPABASE_SECRET_KEY, WORKSECTION_ADMIN_API_KEY) |
| `logger.ts`   | Логгер с таймстампами и префиксом скрипта                                           |
| `supabase.ts` | Клиент Supabase (service_role)                                                      |
| `telegram.ts` | Уведомления в Telegram (сплит сообщений > 4096 символов)                            |
| `types.ts`    | Типы: WsUser, WsProject, WsTaskRaw, WsCostEntry, DbUser, DbProject, ScriptResult    |
| `ws-api.ts`   | WorkSection API: аутентификация (MD5), конвертация дат, парсинг времени             |

### Health-check (`health.ts`)

Express-сервер на порту 3000, endpoint `GET /health` → "Working 2.0".

---

## Ограничения

- `gamification_transactions` — append-only, строки не удаляются и не обновляются
- Email в `ws_users` — всегда нижний регистр (CHECK constraint). Source-таблицы хранят email как есть — сравнение в триггерах через `lower()`
- Баланс не уходит ниже 0. Штраф через `process_gamification_event` списывается в пределах доступного (clamp) — в `gamification_transactions` пишется фактическая сумма. Покупки и подарки за свой счёт отдельно проверяют баланс и отклоняются при нехватке. Разовая коррекция существующих минусов выполнена миграцией 028 (event_type `balance_correction`)
- WS-скрипты запускаются VPS-оркестратором, не pg_cron — из-за ограничений Edge Functions на время выполнения
- `ws_users` — строки не удаляются физически, только деактивация
- Все source-таблицы работают через upsert — данные обновляются, не стираются
- `ws_task_percent_snapshots` — append-only (UNIQUE по ws_task_id + snapshot_date), не обновляет существующие
