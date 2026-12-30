import { z } from 'zod'

// ============================================================
// Типы корректировок и статусов журнала
// ============================================================

export const correctionTypeValues = ['fix_ws_day', 'fix_revit_day', 'delete_transaction', 'add_transaction', 'edit_transaction', 'reconcile_balance', 'undo_correction'] as const

export type CorrectionType = (typeof correctionTypeValues)[number]

export const correctionTypeLabels: Record<CorrectionType, string> = {
  fix_ws_day: 'Исправить WS-день',
  fix_revit_day: 'Исправить Revit-день',
  delete_transaction: 'Отменить транзакцию',
  edit_transaction: 'Изменить транзакцию',
  reconcile_balance: 'Сверить баланс',
  undo_correction: 'Отменить корректировку',
  add_transaction: 'Добавить транзакцию',
}

export type CorrectionStatus = 'draft' | 'previewed' | 'running' | 'applied' | 'failed' | 'cancelled'

export const correctionStatusLabels: Record<CorrectionStatus, string> = {
  draft: 'Черновик',
  previewed: 'Preview',
  running: 'В работе',
  applied: 'Применено',
  failed: 'Ошибка',
  cancelled: 'Отменено',
}

// ============================================================
// Лог шагов от SQL-функций fn_correction_*
// ============================================================

export type CorrectionStepState = 'planned' | 'done' | 'skip' | 'warn' | 'error'

export interface CorrectionStep {
  n: number
  key: string
  state: CorrectionStepState
  message: string
  data: Record<string, unknown>
}

export type CorrectionLogStatus = 'ok' | 'preview' | 'error'

export interface CorrectionLog {
  status: CorrectionLogStatus
  scenario: CorrectionType
  steps: CorrectionStep[]
  error?: string
  ticket?: PreviewTicket
  warning?: string
}

// ============================================================
// Zod-схемы входных параметров (discriminatedUnion)
// ============================================================

const dateSchema = z.string().date('Укажите корректную дату').min(10)
const daysSchema = z.array(dateSchema).min(1).refine(
  days => new Set(days).size === days.length, 'Даты не должны повторяться',
)
const amountSchema = z.number().int('Введите целое число').min(-2147483647).max(2147483647)
const base = z.object({
  targetUserId: z.string().uuid(),
  reason: z.string().trim().min(3, 'Укажите причину (минимум 3 символа)').max(1000),
  appealId: z.string().uuid().optional(),
})

export const fixWsDaySchema = base.extend({
  correctionType: z.literal('fix_ws_day'),
  dates: daysSchema,
  mode: z.enum(['green', 'absent', 'red']),
  absenceType: z.enum(['vacation', 'sick_leave', 'sick_day', 'day_off']).nullable(),
})

export const fixRevitDaySchema = base.extend({
  correctionType: z.literal('fix_revit_day'),
  dates: daysSchema,
  mode: z.enum(['add', 'remove']),
  pluginName: z.string().trim().min(1).max(100).nullable(),
})

export const deleteTransactionSchema = base.extend({
  correctionType: z.literal('delete_transaction'),
  transactionId: z.string().uuid(),
  expectedCoins: amountSchema,
})

export const addTransactionSchema = base.extend({
  correctionType: z.literal('add_transaction'),
  eventType: z.string().min(1).max(100),
  relatedId: z.string().uuid().optional(),
  eventDate: dateSchema,
  coinsOverride: amountSchema.nullable(),
  description: z.string().trim().max(500).nullable(),
})

export const editTransactionSchema = deleteTransactionSchema.extend({
  correctionType: z.literal('edit_transaction'),
  eventDate: dateSchema,
  coinsOverride: amountSchema,
  description: z.string().trim().max(500).nullable(),
})

export const correctionInputSchema = z.discriminatedUnion('correctionType', [
  fixWsDaySchema, fixRevitDaySchema, deleteTransactionSchema, addTransactionSchema, editTransactionSchema,
  base.extend({ correctionType: z.literal('reconcile_balance'), mode: z.enum(['history', 'balance', 'explain']) }),
  base.extend({ correctionType: z.literal('undo_correction'), correctionId: z.string().uuid() }),
]).superRefine((input, ctx) => {
  if (input.correctionType === 'fix_ws_day' && (input.mode === 'absent') !== Boolean(input.absenceType)) {
    ctx.addIssue({ code: 'custom', message: 'Укажите тип отсутствия только для отсутствующего дня' })
  }
})

export type CorrectionInput = z.infer<typeof correctionInputSchema>
export interface PreviewTicket {
  id: string
  expires: number
  revision: string
  signature: string
}

// ============================================================
// Доменные типы для UI (чтение)
// ============================================================

export interface CorrectionUserRow {
  id: string
  email: string
  first_name: string | null
  last_name: string | null
  name: string
  department: string | null
  team: string | null
  is_admin: boolean
  is_active: boolean
  total_coins: number
  ws_streak: number | null
  revit_streak: number | null
  rank_ws: number | null
  rank_revit: number | null
  balance_mismatch: boolean
}

export type CorrectionCalendarStatus = 'green' | 'red' | 'absent' | 'revit' | 'neutral'

export interface CorrectionCalendarDay {
  date: string
  status: CorrectionCalendarStatus
  label: string
  coins: number
  absence_type: string | null
  revit_launches: number
  has_shield: boolean
}

export interface CorrectionTransaction {
  event_name: string
  work_date: string
  ranking_date: string
  byn_amount: number | null
  is_manual: boolean
  editable: boolean
  cancelled: boolean
  order_id: string | null
  transaction_id: string
  event_date: string
  event_type: string
  source: string
  coins: number
  description: string | null
  details: Record<string, unknown> | null
  created_at: string
}

export interface AdminCorrectionRow {
  admin_name: string
  undone_by: string | null
  appeal_id: string | null
  id: string
  correction_type: CorrectionType
  status: CorrectionStatus
  admin_user_id: string | null
  target_user_id: string
  reason: string
  input_payload: Record<string, unknown>
  preview_snapshot: Record<string, unknown>
  planned_steps: CorrectionStep[]
  executed_steps: CorrectionStep[]
  created_event_ids: string[]
  created_transaction_ids: string[]
  error_message: string | null
  created_at: string
  started_at: string | null
  finished_at: string | null
  updated_at: string
}

export interface AvailableEventType {
  key: string
  name: string
  coins: number
  source: 'ws' | 'revit' | 'contest' | 'admin'
}

export interface CorrectionUserAppealTx {
  id: string
  event_date: string
  coins: number
  description: string
}

export interface CorrectionUserAppeal {
  id: string
  created_at: string
  status: 'new' | 'approved' | 'rejected'
  description: string | null
  task_url: string | null
  dates: string[] | null
  transactions: CorrectionUserAppealTx[]
  total_coins: number | null
  image_urls: string[]
  review_comment: string | null
  reviewed_at: string | null
}

export interface CorrectionUserDetail {
  today: string
  firstDay: string
  user: CorrectionUserRow
  balance: {
    current: number
    transaction_sum: number
    delta: number
  }
  ws_streak: {
    current: number | null
    longest: number | null
    start_date: string | null
    completed_cycles: number
    pending_reset_date: string | null
    pending_reset_expires_at: string | null
  }
  revit_streak: {
    current: number | null
    best: number | null
    start_date: string | null
    completed_cycles: number
    pending_reset_date: string | null
    pending_reset_expires_at: string | null
  }
  calendar: CorrectionCalendarDay[]
  transactions: CorrectionTransaction[]
  leaderboard: {
    rank_ws: number | null
    rank_revit: number | null
    total_in_ws: number
    total_in_revit: number
  }
  corrections: AdminCorrectionRow[]
  appeals: CorrectionUserAppeal[]
  availableEventTypes: AvailableEventType[]
}
