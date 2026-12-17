# admin

Админ-панель для управления системой геймификации: события, пользователи, товары, заказы, календарь.

## Логика работы

Все actions проверяют `is_admin` через `checkIsAdmin()` — декодирование JWT access_token. Админские actions используют `supabaseAdmin` (service role, обходит RLS) — защита на уровне кода через `checkIsAdmin()`. Пользовательские actions (покупка и т.д.) используют обычный клиент + RLS.

Админ может менять стоимость событий (coins) в `gamification_event_types`. Добавление/удаление event types запрещено — они создаются в миграциях и привязаны к триггерам/скриптам.

Управление заказами: смена статуса (pending/processing/fulfilled) через дропдаун на статус-бейдже, отмена с возвратом 💎 через модал подтверждения. Нефизические товары — статус не меняется (только отмена).

Управление товарами: inline-редактирование категории, себестоимости в BYN, коэффициента и остатка в таблице. Цена в кристаллах — read-only, вычисляется по формуле `max(1, round(cost_byn × coefficient × current_crystal_rate()) + price_adjustment_crystals)`. Массовое действие изменяет целочисленную поправку на указанное количество кристаллов; знак + выбран изначально, знак − уменьшает цену. Полное редактирование через модалку (ProductFormModal — два инпута + live-превью цены). Удаление товара с проверкой наличия заказов. Загрузка изображений через drag-and-drop (API route, не Server Action).

Управление курсом кристаллов: на странице `/admin/products` сверху таблицы — карточка `CrystalRateHistory` в режиме редактирования. Три колонки в ряд (равной высоты): слева текущий курс + история изменений, в центре установка нового курса (инпут + тоггл «Предпросмотр», локально пересчитывающий цены в таблице товаров без записи в БД, + кнопка «Применить»), справа статистика (`CrystalRateStats`): сколько дней держится курс + счётчики товаров по статусам. При применении — INSERT в `crystal_rates`, инвалидация тегов `crystal-rate` и `shop-products`. На `/admin/economy` тот же компонент рендерится без `editing` и `extra` — одна карточка на всю ширину, только просмотр.

Управление категориями: inline-редактирование всех полей (name, slug, description, is*physical, is_countable). Slug валидируется: только строчные латинские, цифры, *, начинается с буквы, уникальный. Деактивация категории блокирует тоггл статуса у товаров этой категории. `is_countable` — отдельный тоггл, определяет учёт остатков (stock); заблокирован для нефизических категорий. Переключение `is_physical → false` автоматически сбрасывает `is_countable`. При отключении `is_countable` — stock сбрасывается в NULL у всех товаров категории (optimistic на клиенте + серверный сброс).

Управление календарём: визуальный календарь на год + 1 месяц. Клик по дню переключает его состояние. Будний → выходной (INSERT calendar_holidays), выходной (Сб/Вс) → рабочий (INSERT calendar_workdays), уже переключённый → откат (DELETE). Названия записей автоматические ("Выходной" / "Рабочий перенос"). Множественные клики не блокируются — optimistic updates работают параллельно. Данные учитываются в стриках (VPS-скрипт пропускает праздники, обрабатывает рабочие переносы) и в гриде дней (streak-panel: праздник → gray, перенос → рабочий).

## Зависимости

- `gamification_event_types` — справочник событий (SELECT для authenticated, UPDATE для админов)
- `ws_users` — справочник сотрудников (is_admin)
- `shop_orders` — заказы (JOIN с ws_users, shop_products, shop_categories, gamification_transactions)
- `calendar_holidays` — праздники/нерабочие дни (date UNIQUE, name, created_by)
- `calendar_workdays` — рабочие переносы (date UNIQUE, name, created_by)
- `custom_access_token_hook` — pg-функция, добавляет `is_admin` и `ws_user_id` в JWT
- Модули: `auth` (getCurrentUser), `shop` (actions, queries, types)

## Типы

- `EventTypeRow` — строка из `gamification_event_types`: key, name, coins, description, is_active
- `UpdateEventTypeInput` — Zod-схема: key (string, обязателен), name/coins/description/is_active (опционально)
- `AdminUserRow` — пользователь с балансом: id, email, first_name, last_name, department, team, is_admin, is_active, total_coins
- `UserDetail` — `{ user: AdminUserRow, transactions: UserTransaction[] }`
- `UserTransaction` — строка из `view_user_transactions`: event_date, event_type, source, coins, description, details (jsonb), created_at
- `AdminOrderRow` — заказ с user_name, user_email, product_name, product_emoji, product_image_url, is_physical, coins_spent, status, note, status_changed_by, status_changed_at
- `UpdateOrderStatusInput` — Zod-схема: orderId (uuid), status (pending/processing/fulfilled), note (optional)
- `CancelOrderInput` — Zod-схема: orderId (uuid), note (optional, max 500)
- `CalendarHolidayRow` — строка из calendar_holidays: id, date, name, created_at
- `CalendarWorkdayRow` — строка из calendar_workdays: id, date, name, created_at
- `AddCalendarDateInput` — Zod-схема: date (YYYY-MM-DD), name (1-100 символов)
- `DeleteCalendarDateInput` — Zod-схема: id (positive int)
- `ProductFormData` — данные формы товара: name, description, price, category_id, image_url, emoji, stock, sort_order

## Actions

- `updateEventType({ key, name?, coins?, description?, is_active? })` — обновляет поля события. Revalidate: `/admin/events`
- `toggleAdmin(userId)` — переключает is_admin у пользователя. Revalidate: `/admin/users`
- `updateOrderStatus({ orderId, status, note? })` — смена статуса заказа (кроме cancelled). Revalidate: `/admin/orders`, `/store/orders`
- `cancelOrder({ orderId, note? })` — отмена заказа с возвратом 💎 через RPC `cancel_order`. Revalidate: `/admin/orders`, `/store/orders`, `/store`, `/profile`
- `addCalendarHoliday({ date, name })` — добавляет праздник. Проверяет конфликт с calendar_workdays. Revalidate: `/admin/calendar`
- `deleteCalendarHoliday({ id })` — удаляет праздник. Revalidate: `/admin/calendar`
- `addCalendarWorkday({ date, name })` — добавляет рабочий перенос. Проверяет конфликт с calendar_holidays. Revalidate: `/admin/calendar`
- `deleteCalendarWorkday({ id })` — удаляет рабочий перенос. Revalidate: `/admin/calendar`

## Queries

- `getEventTypes()` — все event types, сортировка по coins DESC
- `getUsers()` — все активные сотрудники с балансом (ws_users LEFT JOIN gamification_balances)
- `getUserDetail(userId)` — пользователь + последние 50 транзакций из view_user_transactions
- `getOrders()` — все заказы с данными покупателя, товара (name, emoji, image_url, is_physical через category) и суммой. supabaseAdmin
- `getCalendarHolidays()` — все записи из calendar_holidays, сортировка по date ASC
- `getCalendarWorkdays()` — все записи из calendar_workdays, сортировка по date ASC
- `getEconomyOverview(filters)` — RPC `get_economy_overview`. Возвращает KPI экономики (заработано, отозвано фактически, фактически заработано = earned − revoked, подарено компанией = Σ |expected| − |actual| по revoked-транзакциям, clamped/total counts) + 5 каналов трат (shop, lottery, second_life, paid_gratitudes, quota_gratitudes), каждый с `{ coins, users }`. Revoke-транзакции по задачам, закрытым до `2026-03-25`, не учитываются — дата закрытия резолвится через `LEFT JOIN ws_tasks_l3/l2` по `ws_task_id` из `details` с фоллбеком на `details.original_details.date_closed` и `event_date`
- `getEconomyTop(filters, source, level)` — RPC `get_economy_top`. Топ-список по одному из 6 источников (`'earned' | 'shop' | 'lottery' | 'second_life' | 'paid_gratitude' | 'revoked'`) на одном из 3 уровней (`'user' | 'team' | 'department'`). Возвращает все строки (slice до 10 на UI). Без `team`/`department` группируются как «Без команды» / «Без отдела». Источник `'revoked'` использует тот же cutoff по дате закрытия задачи (≥ 2026-03-25), что и `getEconomyOverview`
- `getEconomyCategoryBreakdown(filters)` — RPC `get_economy_category_breakdown`. Категории магазина с агрегатом 💎/orders + JSON-массив товаров категории (для детализации по клику). Возвращает только категории с покупками за период (coins > 0)
- `resolveEconomyPeriod(preset, customFrom?, customTo?)` — утилита: преобразует пресет периода (`7d/30d/90d/year/all/custom`) в ISO-границы `{from, to}`. `'all'` → `{null, null}`
- `queries.adoption.ts` — метрики дашборда внедрения `/admin/adoption`: `getAdoptionCoverage`, `getAdoptionOverview` (входы + линии улучшений + Revit по дням), `getAdoptionWorksection` (дисциплина WS ДО/ПОСЛЕ, эффект вовлечения, нарушения, чекпойнты), `getAdoptionPlugins` (карточки Revit ДО/ПОСЛЕ), `getAdoptionSideEffects`. Все — по когорте проектировщиков через RPC-функции `get_adoption_*` и `adoption_designer_ids/emails`. Полная методика: `src/docs-features/admin/adoption-metrics-report.md`

  `get_adoption_period_core_v2` — самая тяжёлая из четырёх RPC страницы. До миграций `20261118180222` и `20261118181413` давала от 3,8 до 8,6 с и падала по `statement_timeout = 8 с` у роли PostgREST; сейчас 0,7–1,4 с. Инстанс маленький (shared_buffers 224 МБ), запас по времени небольшой — новые секции выносить в отдельные RPC, а не наращивать эту.

  Что держит скорость и что нельзя ломать:
  - `work_mem = 32MB` задан на функции: при инстансовых 2 МБ сортировки сеток «день × сотрудник» уходили во временные файлы.
  - Джойн с `gamification_event_logs` ограничен `source = 'roulette'` и идёт по `idx_gamification_event_logs_source`. Он нужен только чтобы исключить события рулетки из заработанного; полный джойн сканировал все 94 тыс. строк журнала.
  - Показатели покрытия считаются одним проходом в `coverage_tx`. Раньше материализованный набор транзакций (61 тыс. строк) перечитывался четырьмя подзапросами.
  - Сетка WS строится без `GROUP BY` — это опирается на уникальность `(user_id, date)` в `ws_daily_statuses` (PK) и `ws_daily_statuses_baseline` (unique key) и на то, что диапазоны таблиц не пересекаются (baseline по 30.06.2026, рабочая с 01.07.2026). Если это перестанет быть верным, агрегат надо вернуть.

  Следующая по тяжести — `get_adoption_monthly_summary_v3` (1,5–2,3 с), она вызывается дважды: за выбранный и за предыдущий месяц.

## Компоненты

- `AdminNav` — навигация по разделам админки (табы: Overview, Events, Users, Products, Orders, Calendar, Achievements, Shields, Lottery, Economy, Help)
- `economy/EconomyDashboard` — серверный контейнер дашборда экономики. Принимает `period`/`customFrom`/`customTo`/`topLevel`/`overview`/`categories`/`tops` и рендерит `EconomyFilters` → `KpiSummary` → `SpendingBreakdown` → `CategoryBreakdownChart` → grid из 6 `TopList`
- `economy/EconomyFilters` — клиентский компонент фильтров: пресеты периода (7д/30д/90д/Год/Всё время/Период), `DateRangePicker` для кастомного диапазона, переключатель уровня топов (Сотрудники/Команды/Отделы). Все изменения через `router.replace` в URL searchParams (`useTransition` для индикации загрузки). Чипсы вынесены в локальный helper `ChipButton`
- `economy/KpiSummary` — серверный блок «Сводка»: 4 KPI-карточки (заработано / фактически заработано / отозвано фактически / подарено компанией) + строка «Не хватило баланса на полный штраф в N из M отзывов (X%)». Принимает `rate`. BYN-сумма — основное число (24px bold), под ней `CoinStatic` size="sm" в muted-цвете
- `economy/SpendingBreakdown` — серверный блок «Куда уходят деньги»: 5 карточек по каналам (магазин, лотерея, вторая жизнь, платные благодарности, квотные благодарности), каждая с BYN-суммой как основным числом (20px bold), `CoinStatic` size="sm" вторичным и количеством участников. Принимает `rate`. Для plurals — локальный helper `pluralize`
- `economy/TopList` — клиентский переиспользуемый топ: заголовок с иконкой, превью первых 10 позиций (BYN-сумма основная, `CoinStatic` size="xs" вторичная), кнопка «Показать всех» открывает модалку (через портал) с полным списком. Принимает `rate`. Опциональный `secondaryLabel` для счётчика транзакций (покупок / отправок / билетов)
- `economy/CategoryBreakdownChart` — клиентский блок «Категории магазина»: Recharts donut + легенда-список. BYN — основное число в строке категории, товара и tooltip; `CoinStatic` size="xs" — вторичная подпись. Принимает `rate`
- `EventTypesTable` — таблица событий с inline-редактированием (name, coins, description), table-layout: fixed
- `AdminUsersClient` — обёртка над UsersTable, принимает `AdminUserRow[]`
- `UsersTable` — таблица пользователей с поиском, фильтрацией по отделу, тогглом «только админы», группировкой по отделам/командам, inline-переключением ролей
- `RoleToggle` — контекст-компонент для управления ролями: `RoleProvider` (state + optimistic), `RoleBadge` (отображение), `RoleSwitch` (интерактивный тоггл)
- `UserDetailModal` — боковая панель с деталями пользователя и последними 50 транзакциями. Загружает данные через API route `/api/admin/user-detail`
- `ProductsClient` — управление товарами и категориями: inline-редактирование (cost_byn, coefficient, category, stock), поиск, фильтрация по категориям (динамический overflow пиллов), удаление товаров, создание/редактирование через модалку. Две кнопки создания: «Добавить товар» (primary) и «Добавить в Бимо шоп» (stroke) — вторая открывает `BimoAccessoryModal`. Принимает `currentRate` и `crystalRates`, держит локальный `previewRate` state. Цена в кристаллах в таблице — вычисляется через `effectiveRate = previewRate ?? currentRate`. Рендерит `CrystalRateHistory` сверху в режиме редактирования (передаёт `editing` и `extra` с `CrystalRateStats`; счётчики статусов товаров считает через `useMemo` из products)
- `CrystalRateHistory` (`components/economy/`) — карточка курса кристаллов: текущий курс, история изменений. Опциональный проп `editing` (previewRate, onPreviewRateChange, onError, onApplied) включает вторую колонку — управление курсом: инпут «Новый курс», тоггл «Предпросмотр», кнопка «Применить» (вызывает `setCrystalRate` через useTransition, disabled при равенстве draft и currentRate). Опциональный проп `extra` (ReactNode) — третья колонка, занимает оставшееся место. При наличии `editing`/`extra` колонки выстраиваются в ряд (lg), блок курса сжимается до фикс. ширины; иначе одна карточка на всю ширину. Без `editing` — read-only (используется на `/admin/economy`). currentRate берётся из `rates[0].rate`
- `CrystalRateStats` — статистика для блока курса (передаётся в `CrystalRateHistory.extra` на `/admin/products`): сколько дней держится текущий курс (по `ratedAt`) + сетка показателей (всего товаров, категорий, со скидкой, активно/скоро/неактивно, нет в наличии, средняя и макс. цена). Чистый презентационный компонент; `stats` считается в `ProductsClient` через `useMemo` из products/categories. Цены берутся по `effectiveRate`, поэтому реагируют на предпросмотр курса
- `BimoAccessoryModal` — форма «Добавить в Бимо шоп» на `/admin/products`: одежда, аксессуар головы/шеи или фон. `BimoImportEditor` загружает подготовленные PNG/WebP одной кнопкой (у одежды обязательна только основная часть, правый рукав добавляется по желанию и узнаётся по имени файла, порядок меняется ссылкой «поменять местами»; выбранные файлы показываются одной строкой, подсказка — одной фразой), позволяет перетаскивать и пропорционально масштабировать рисунок. Содержимое рисунка не проверяется. Тип вещи выбирается общим `Select` из `src/components`. Итоговый PNG используется и живым `BimoStage`, и запросом сохранения. Есть пауза, скорость 0.25×, повторный выбор файла и сброс посадки. Название/ключ/описание/эмодзи/себестоимость/коэффициент сохранены; цена рассчитывается прежним способом. Создаётся черновик, товар не выпускается автоматически. Для фона есть поле «Эмодзи вокруг Бимо» — до шести символов через пробел, они покачиваются в боковом меню и на витрине у того, кто надел этот фон. При создании набор уходит вместе с товаром, у существующего фона сохраняется отдельной кнопкой через `updateBimoDecor`: перезагружать рисунок для правки набора не нужно, несохранённый набор подсвечивается. Набранные символы сразу видны вокруг фона на примерке справа. Пустое поле — декор собирается из эмодзи товара.
- `ProductFormModal` — модалка создания/редактирования товара: два инпута (Себестоимость BYN + Коэффициент) с live-превью цены в кристаллах, кастомный дропдаун категории, эмодзи-инпут (Win+.), drag-and-drop загрузка изображений, блокировка скролла. Принимает `rate`. Рендерится через портал
- `AdminOrdersClient` — управление заказами: дропдаун статуса на бейдже (через портал, вложенный `StatusDropdown` с позиционированием через useRef), кнопка отмены, раскрываемые комментарии, модал подтверждения отмены (через портал)
- `CalendarClient` — визуальный календарь на год + 1 месяц (январь текущего года → январь следующего). Подкомпоненты: `MonthCard` (сетка дней одного месяца), `LegendItem` (элемент легенды). Четыре состояния дня: workday (белый фон), weekend (серый), holiday (красный, из calendar_holidays), workday_transfer (зелёный, из calendar_workdays). Клик по дню переключает состояние. Optimistic updates без блокировки — параллельные клики работают, каждый startTransition независим. Подсветка текущего дня через inset box-shadow
- `adoption/AdoptionDashboard` — контейнер дашборда внедрения: `OverviewSection` (карточки охвата + 3 графика), `WorksectionSection` (KPI ДО→ПОСЛЕ, дневной график трёх измерений, эффект вовлечения, нарушения, чекпойнты), `PluginsSection` (карточки Revit), `SideEffectsSection` (активность в системе)
- `AdminPlaceholder` — заглушка для неактивных разделов
- `AdminTableSkeleton` — скелетон загрузки таблиц

## Утилиты

- `checkIsAdmin()` — декодирует JWT, возвращает boolean. Используется во всех админских actions
- `formatTransactionReason(tx)` — формирует человеко-читаемое описание причины красного дня из `tx.details`. Поддерживает типы: `red_day`, `task_dynamics_violation`, `section_red`, `wrong_status_report`. Возвращает строку с текстом и ссылкой на задачу WS или `null`. Ссылка берётся приоритетно из `ws_task_url`, иначе строится по project/task ID. Используется в `/admin/users/[id]` и `UserDetailModal`

## UI-паттерны

- Все toast-уведомления рендерятся через `createPortal(…, document.body)` — обход transform containing block от анимаций
- Модалки рендерятся через портал (backdrop на весь экран)
- Дропдауны (статус заказа, тип категории) рендерятся через портал с `position: fixed` — не обрезаются overflow: hidden
- Inline-редакторы закрываются при клике вне поля (onBlur с проверкой relatedTarget)
- Таблицы используют `table-layout: fixed` с `<colgroup>` для стабильных колонок при inline-редактировании
- Тоггл статуса товара блокируется (disabled + opacity 0.4) при неактивной категории

## API Routes

- `GET /api/admin/user-detail?id={userId}` — детали пользователя для `UserDetailModal`. Guard: `checkIsAdmin()` → 403. Возвращает `UserDetail` JSON или 404
- `POST /api/admin/upload-product-image` — загрузка изображения товара. Guard: `checkIsAdmin()` → 403. FormData с полем `file`. Валидация: JPEG/PNG/WebP, max 2 МБ. Storage path: `products/{timestamp}_{uuid}.{ext}`. Возвращает публичный URL
- Фильтр «Бимо» в списке товаров имеет динамический счётчик и работает вместе с поиском, списком, карточками и меню переполнения. У фонов Бимо кнопка «Обновить фон Бимо» открывает существующий импортер для замены графики выбранного товара.
- `POST /api/admin/bimo-item` создаёт черновик формата 4. Для одежды обязательна `outfit`, `sleeve` — по желанию, для аксессуара один `head`/`neck`, для фона `image`. Проверяет администратора, поток до 4 МБ + 64 КБ, поля и слои не больше одного раза, формат и вес файла, квоту и уникальность ключа. Содержимое рисунка не проверяется: зоны шаблона, прозрачность, защита кистей, связность ткани и перекрытие плеча сняты — за вид вещи отвечает администратор. Сохраняет lossless WebP в уникальной папке `v4`, `fit` identity. При сбое удаляет каталог, затем товар и файлы своей попытки. При неопределённом удалении ссылки сохраняет связанные ресурсы. Ответ передаёт `effect` для строки таблицы.
- `GET /api/admin/bimo-item?productId=...` читает черновик фона и возвращает revision. `PATCH` принимает один `image` и `fields={productId,revision}`, проверяет права, принадлежность товара и состояние каталога, сохраняет уникальный файл и условно обновляет `art`, `art_version`, `fit`. Условие `is_released=false` блокирует замену опубликованной графики. При неопределённом результате записи новый файл сохраняется до подтверждения состояния. `GET` отдаёт и сохранённый набор эмодзи фона. Формы используют общую mutation-фабрику с инвалидацией `queryKeys.bimo.all`.
- `updateBimoDecor({ productId, decor })` — серверное действие для набора эмодзи фона: проверяет администратора и Zod-схему, пишет `bimo_catalog.decor` только у строки со слотом `background`, отказывает если такой фон не найден, ревалидирует `/store` и `/admin/products`. Выпуск фона правку набора не блокирует: декор — оформление, не графика.

## Миниатюры товаров Бимо

После проверки администратора страница товаров читает `getBimoProductPreviews()`.
Функция преобразует сохранённую графику каталога текущего формата в `BimoLook`
через общий парсер и `bimoLook`. Карта по идентификатору товара передаётся
в `ProductsClient`. При ошибке этого дополнительного чтения используется пустая карта.

Таблица и карточки показывают статический `BimoStill` для подготовленных вещей.
Фильтр наличия изображения учитывает эти миниатюры. Товары с неподготовленной
графикой используют обычное медиа или эмодзи. После создания вещи и обновления
фона `router.refresh()` перечитывает карту превью с сервера.

## Страницы

- `/admin` — layout с заголовком и `AdminNav`. Главная — placeholder
- `/admin/events` — `getEventTypes()` → `EventTypesTable`
- `/admin/users` — `getUsers()` → `AdminUsersClient`
- `/admin/users/[id]` — `getUserDetail(id)` → детальная страница пользователя с `RoleProvider`, информационными карточками, списком транзакций. Транзакции red_day/task_dynamics_violation/section_red/wrong_status_report показывают причину красным + кликабельную ссылку на задачу WS. 404 если не найден
- `/admin/products` — `getAllProducts()` + `getAllCategories()` параллельно → `ProductsClient`
- `/admin/orders` — `getOrders()` → `AdminOrdersClient`
- `/admin/calendar` — `getCalendarHolidays()` + `getCalendarWorkdays()` параллельно → `CalendarClient`
- `/admin/promo-codes` — `getPromoCodesForAdmin()` → `PromoCodesAdmin` (модуль `promo-codes`): выпуск личного кода на почту, список со статусами, перевыпуск
- `/admin/adoption` — `checkIsAdmin()` → `Promise.all` из 5 adoption-queries → `AdoptionDashboard`. Аналитика внедрения геймификации по когорте проектировщиков (ДО = 29–30.06.2026, ПОСЛЕ = с 01.07)
- `/admin/economy` — Server Component с `checkIsAdmin()` (редирект на `/` для не-админов). Парсит searchParams (`period`, `from`, `to`, `topLevel`), резолвит ISO-границы периода через `resolveEconomyPeriod` (для `'custom'` конвертирует YYYY-MM-DD → ISO начала/конца дня). Параллельно (`Promise.all`) вызывает `getEconomyOverview` + 6× `getEconomyTop` (по одному на каждый источник топа). Передаёт URL-state и данные в `EconomyDashboard`. Дефолты: `period='all'`, `topLevel='user'`

Все страницы с данными имеют `loading.tsx` со скелетонами.

## Ограничения

- Админ не может добавлять/удалять event types — только менять coins
- Отмена заказа: любой статус кроме `cancelled`. 💎 возвращаются через RPC `cancel_order`
- Смена статуса на `cancelled` только через `cancelOrder` (не через `updateOrderStatus`)
- Нефизические товары: статус заказа не меняется через дропдаун, только отмена
- Удаление товара запрещено при наличии заказов
- Slug категории: `^[a-z][a-z0-9_]*$`, уникальный среди категорий
- Одна дата не может быть одновременно в calendar_holidays и calendar_workdays — actions проверяют конфликт
- Данные календаря учитываются в стриках (VPS-скрипт compute-gamification) и в гриде дней (streak-panel)

## v2.0: рулетка в экономике

Новый блок отдельно показывает сумму ставок, сумму балансов после ходов, изменение кристаллов, уникальных игроков и долю обнулений. Выключатель авторизуется сервером, запрещён при impersonation и читает актуальное состояние через query; ошибка статистики не блокирует аварийное выключение.

В review SQL только четыре согласованные RPC исключают source='roulette' из earned. Общая агрегация Excel использует тот же predicate, сохраняет NULL/прочие источники и считает spent отдельной отрицательной веткой. Полный баланс и история не фильтруются; корректные рейтинги не изменены.

SQL ещё требует отдельного применения. План/доказательства: src/docs-features/roulette/. Риск памяти накопительного Excel-экспорта остаётся вне текущего изменения.

## UI-состояние после lint A2

UserDetailModal создаёт состояние отдельно для каждого userId. При смене/закрытии запрос отменяется; поздний ответ или JSON не подменяет выбранного пользователя. CrystalRateStats получает возраст курса из общего UI-clock раз в минуту; при SSR возраст не угадывается. UsersTable сбрасывает только раскрытие отдела при новой команде expand/collapse.
