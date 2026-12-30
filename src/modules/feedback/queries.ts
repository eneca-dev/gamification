import { cache } from 'react'
import { fetchAll } from '@/lib/fetch-all'

import { createSupabaseAdminClient } from '@/config/supabase'

import type { AppealCalendarDay, AppealTransaction, FeedbackRecord, UserAppealSummary } from './types'

const APPEAL_WINDOW_DAYS = 90
const APPEAL_TX_WINDOW_DAYS = 30
const APPEAL_TX_LIMIT = 100
/** PostgREST отдаёт максимум 1000 строк за запрос — списки админки читаем страницами. */
const ADMIN_PAGE_SIZE = 500
/** Больше обжалований календарь стрика за полгода всё равно не покажет. */
const USER_APPEALS_LIMIT = 100

const EVENT_ICONS: Record<string, string> = {
  // Положительные
  green_day: '🟢',
  streak_daily_bonus: '🔥',
  revit_using_plugins: '⚡',
  revit_streak_7_bonus: '🔥',
  revit_streak_30_bonus: '🔥',
  ws_streak_7: '🔥',
  ws_streak_30: '🔥',
  ws_streak_90: '🔥',
  gratitude_recipient_points: '🤝',
  gratitude_gift_sent: '🎁',
  budget_ok_l3: '✅',
  budget_ok_l2: '✅',
  budget_ok_l3_lead_bonus: '✅',
  deadline_ok_l3: '⏳',
  master_planner: '🏆',
  master_planner_l2: '🏆',
  team_contest_top1_bonus: '🥇',
  ach_personal: '🏅',
  ach_team: '🏅',
  ach_department: '🏅',
  shop_refund: '🛒',
  // Отрицательные / штрафы / откаты
  red_day: '🔴',
  wrong_status_report: '⚠️',
  task_dynamics_violation: '⏰',
  section_red: '📋',
  streak_reset_timetracking: '💔',
  streak_reset_dynamics: '💔',
  streak_reset_section: '💔',
  streak_reset_wrong_status: '💔',
  budget_exceeded_l2: '⚠️',
  budget_exceeded_l3: '⚠️',
  budget_revoked_l2: '↩️',
  budget_revoked_l3: '↩️',
  budget_revoked_l3_lead: '↩️',
  deadline_revoked_l3: '↩️',
  master_planner_reset: '💔',
  master_planner_l2_reset: '💔',
  master_planner_revoked: '↩️',
  master_planner_l2_revoked: '↩️',
  shop_purchase: '🛒',
}

function iconFor(eventType: string): string {
  return EVENT_ICONS[eventType] ?? '💎'
}

function describeTx(eventType: string, source: string, raw: string | null): string {
  if (raw && raw.trim().length > 0) return raw.trim()
  const labels: Record<string, string> = {
    // Положительные
    green_day: 'Зелёный день',
    streak_daily_bonus: 'Ежедневный бонус стрика',
    revit_using_plugins: 'Использование Revit-плагинов',
    revit_streak_7_bonus: 'Бонус за стрик 7 дней (Revit)',
    revit_streak_30_bonus: 'Бонус за стрик 30 дней (Revit)',
    ws_streak_7: 'Бонус за стрик 7 дней (Worksection)',
    ws_streak_30: 'Бонус за стрик 30 дней (Worksection)',
    ws_streak_90: 'Бонус за стрик 90 дней (Worksection)',
    gratitude_recipient_points: 'Полученная благодарность',
    gratitude_gift_sent: 'Отправленный подарок',
    budget_ok_l3: 'Бонус за бюджет (L3)',
    budget_ok_l2: 'Бонус за бюджет (L2)',
    budget_ok_l3_lead_bonus: 'Лид-бонус за бюджет',
    deadline_ok_l3: 'Бонус за дедлайн',
    master_planner: 'Бонус master planner',
    master_planner_l2: 'Бонус master planner (L2)',
    team_contest_top1_bonus: 'Победа в соревновании команд',
    ach_personal: 'Личное достижение',
    ach_team: 'Командное достижение',
    ach_department: 'Достижение отдела',
    shop_refund: 'Возврат из магазина',
    // Отрицательные
    red_day: 'Красный день',
    wrong_status_report: 'Отчёт без статуса «В работе»',
    task_dynamics_violation: 'Нарушена динамика задачи',
    section_red: 'Не сменена метка готовности',
    streak_reset_timetracking: 'Сброс стрика (учёт времени)',
    streak_reset_dynamics: 'Сброс стрика (динамика)',
    streak_reset_section: 'Сброс стрика (разделы)',
    streak_reset_wrong_status: 'Сброс стрика (неверный статус)',
    budget_exceeded_l2: 'Превышен бюджет (L2)',
    budget_exceeded_l3: 'Превышен бюджет (L3)',
    budget_revoked_l2: 'Отозван бонус за бюджет (L2)',
    budget_revoked_l3: 'Отозван бонус за бюджет (L3)',
    budget_revoked_l3_lead: 'Отозван лид-бонус за бюджет',
    deadline_revoked_l3: 'Отозван бонус за дедлайн',
    master_planner_reset: 'Сброс master planner',
    master_planner_l2_reset: 'Сброс master planner (L2)',
    master_planner_revoked: 'Отозван бонус master planner',
    master_planner_l2_revoked: 'Отозван бонус master planner (L2)',
    shop_purchase: 'Покупка в магазине',
  }
  return labels[eventType] ?? eventType
}

/**
 * Читает список обращений страницами: без этого PostgREST молча обрезал бы выдачу
 * на 1000 строк, и админка начала бы недопоказывать записи без всякой ошибки.
 * Колонки берутся все — `FeedbackRecord` использует их целиком.
 */
async function fetchFeedbackPages(onlyAppeals: boolean): Promise<FeedbackRecord[]> {
  const supabase = createSupabaseAdminClient()
  const items: FeedbackRecord[] = []

  for (let offset = 0; ; offset += ADMIN_PAGE_SIZE) {
    let query = supabase
      .from('feedback')
      .select('*')
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(offset, offset + ADMIN_PAGE_SIZE - 1)
    if (onlyAppeals) query = query.eq('type', 'appeal')

    const { data, error } = await query
    if (error) {
      console.error('[feedback] fetchFeedbackPages:', error.message)
      break
    }
    items.push(...((data ?? []) as FeedbackRecord[]))
    if (!data || data.length < ADMIN_PAGE_SIZE) break
  }

  return items
}

export const getFeedbackList = cache(() => fetchFeedbackPages(false))

export const getAppealsList = cache(() => fetchFeedbackPages(true))

function addDaysIso(iso: string, delta: number): string {
  const d = new Date(iso + 'T00:00:00Z')
  d.setUTCDate(d.getUTCDate() + delta)
  return d.toISOString().slice(0, 10)
}

export const getAppealCalendar = cache(async function getAppealCalendar(
  wsUserId: string
): Promise<AppealCalendarDay[]> {
  const supabase = createSupabaseAdminClient()
  const { data: todayRow } = await supabase.rpc('fn_minsk_today')
  const today = (todayRow as string | null) ?? new Date().toISOString().slice(0, 10)
  // Расширяем окно до 1-го числа месяца, которому принадлежит (today - APPEAL_WINDOW_DAYS):
  // так грид всегда показывает полные месяцы, как StreakPanel на главной.
  const rawFrom = addDaysIso(today, -APPEAL_WINDOW_DAYS)
  const fromDay = rawFrom.slice(0, 8) + '01'

  const [statusesRes, txsRes] = await Promise.all([
    supabase
      .from('ws_daily_statuses')
      .select('date, status, absence_type')
      .eq('user_id', wsUserId)
      .gte('date', fromDay)
      .lte('date', today)
      .order('date', { ascending: true }),
    fetchAll(() => supabase.from('view_correction_transactions')
      .select('transaction_id, work_date, coins')
      .eq('user_id', wsUserId)
      .gte('work_date', fromDay)
      .lte('work_date', today)
      .lt('coins', 0).order('transaction_id')),
  ])

  if (statusesRes.error) throw new Error(statusesRes.error.message)
  const negByWorkDay = new Map<string, number>()
  for (const tx of txsRes) {
    const workDay = tx.work_date as string
    negByWorkDay.set(workDay, (negByWorkDay.get(workDay) ?? 0) + (tx.coins as number))
  }

  const byDate = new Map<string, AppealCalendarDay>()
  for (const row of statusesRes.data ?? []) {
    const date = row.date as string
    const status = row.status as 'green' | 'red' | 'absent'
    byDate.set(date, {
      date,
      status,
      absence_type: (row.absence_type as string | null) ?? null,
      negative_coins: negByWorkDay.get(date) ?? 0,
    })
  }

  // Все дни окна (включая те, где статуса нет — например, выходные)
  const result: AppealCalendarDay[] = []
  let cursor = fromDay
  while (cursor <= today) {
    const existing = byDate.get(cursor)
    if (existing) {
      result.push(existing)
    } else {
      result.push({
        date: cursor,
        status: 'none',
        absence_type: null,
        negative_coins: negByWorkDay.get(cursor) ?? 0,
      })
    }
    cursor = addDaysIso(cursor, 1)
  }

  return result
})

export const getAppealTransactions = cache(async function getAppealTransactions(
  wsUserId: string
): Promise<AppealTransaction[]> {
  const supabase = createSupabaseAdminClient()
  const { data: todayRow } = await supabase.rpc('fn_minsk_today')
  const today = (todayRow as string | null) ?? new Date().toISOString().slice(0, 10)
  const from = addDaysIso(today, -APPEAL_TX_WINDOW_DAYS)

  const { data, error } = await supabase
    .from('view_correction_transactions')
    .select('transaction_id, event_date:work_date, event_type, source, coins, description')
    .eq('user_id', wsUserId)
    .gte('work_date', from)
    .order('work_date', { ascending: false })
    .order('transaction_id', { ascending: false })
    .limit(APPEAL_TX_LIMIT)

  if (error) throw new Error(error.message)

  return data.map((row): AppealTransaction => {
    const eventType = row.event_type as string
    const source = row.source as string
    return {
      id: row.transaction_id as string,
      event_date: row.event_date as string,
      event_type: eventType,
      source,
      coins: row.coins as number,
      description: describeTx(eventType, source, (row.description as string | null) ?? null),
      icon: iconFor(eventType),
    }
  })
})

// Снимок сохраняет дату обращения даже после переноса или удаления операции.
export const getUserAppeals = cache(async function getUserAppeals(
  wsUserId: string
): Promise<UserAppealSummary[]> {
  const supabase = createSupabaseAdminClient()
  const { data, error } = await supabase
    .from('feedback')
    .select('status, description, review_comment, created_at, appeal_dates, appeal_transaction_ids, appeal_snapshot')
    .eq('type', 'appeal')
    .eq('ws_user_id', wsUserId)
    .order('created_at', { ascending: false })
    .limit(USER_APPEALS_LIMIT)

  if (error || !data) return []
  const ids = new Set<string>()
  for (const appeal of data) {
    if (!Array.isArray(appeal.appeal_snapshot)) {
      for (const id of appeal.appeal_transaction_ids ?? []) ids.add(id)
    }
  }
  const dates = new Map<string, string>()
  const legacyIds = [...ids]
  for (let i = 0; i < legacyIds.length; i += 100) {
    const { data: rows, error: txError } = await supabase.from('view_correction_transactions')
      .select('transaction_id,work_date').eq('user_id', wsUserId).in('transaction_id', legacyIds.slice(i, i + 100))
    if (txError) throw new Error(txError.message)
    for (const t of rows) dates.set(t.transaction_id, t.work_date)
  }
  return data.map(({ appeal_snapshot: snapshot, ...appeal }) => {
    const workDays = new Set<string>(appeal.appeal_dates ?? [])
    if (Array.isArray(snapshot)) {
      for (const t of snapshot) if (typeof t?.event_date === 'string') workDays.add(t.event_date)
    } else {
      for (const id of appeal.appeal_transaction_ids ?? []) {
        const date = dates.get(id)
        if (date) workDays.add(date)
      }
    }
    return { ...appeal, appeal_dates: [...workDays] } as UserAppealSummary
  })
})
