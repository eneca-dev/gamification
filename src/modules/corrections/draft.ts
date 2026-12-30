import type { AdminCorrectionRow, CorrectionTransaction, CorrectionType, CorrectionUserAppeal, CorrectionUserDetail } from './types'
import { correctionInputSchema } from './types'

export interface Draft {
  kind: CorrectionType
  dates: string[]
  mode: string
  absence: string
  plugin: string
  eventType: string
  eventDate: string
  amount: string
  description: string
  reason: string
  tx?: CorrectionTransaction
  original?: AdminCorrectionRow
  appealId?: string
  relatedId?: string
}

export function newDraft(detail: CorrectionUserDetail, kind: CorrectionType = 'fix_ws_day'): Draft {
  return {
    kind, dates: [], mode: kind === 'fix_ws_day' ? 'green' : kind === 'fix_revit_day' ? 'add' : '',
    absence: 'day_off', plugin: '', eventType: 'balance_correction', eventDate: detail.today,
    amount: '', description: '', reason: '',
  }
}

export function editDraft(detail: CorrectionUserDetail, tx: CorrectionTransaction, cancel: boolean): Draft {
  return {
    ...newDraft(detail, cancel ? 'delete_transaction' : 'edit_transaction'), tx,
    eventDate: tx.work_date, amount: String(tx.coins),
    description: typeof tx.details?.description === 'string' ? tx.details.description : '',
  }
}

export function fromAppeal(detail: CorrectionUserDetail, appeal?: CorrectionUserAppeal): Draft {
  if (!appeal || appeal.status !== 'new') return newDraft(detail)
  const tx = detail.transactions.find(t => t.transaction_id === appeal.transactions[0]?.id)
  const draft = appeal.dates?.length
    ? { ...newDraft(detail), mode: '', dates: appeal.dates.filter(date => date >= detail.firstDay && date < detail.today) }
    : tx?.editable ? editDraft(detail, tx, false) : { ...newDraft(detail, 'add_transaction'), relatedId: tx?.transaction_id }
  return { ...draft, appealId: appeal.id, reason: `Обжалование #${appeal.id.slice(0, 8)} · ${appeal.description?.slice(0, 300) ?? ''}` }
}

export function parseDraft(draft: Draft, detail: CorrectionUserDetail) {
  const { kind, mode, amount, dates, tx } = draft
  const base = { correctionType: kind, reason: draft.reason, targetUserId: detail.user.id, appealId: draft.appealId }
  const coinsOverride = amount.trim() ? Number(amount) : null
  return correctionInputSchema.safeParse({
    ...base, mode, dates: [...dates].sort(),
    absenceType: mode === 'absent' ? draft.absence : null,
    pluginName: mode === 'add' ? draft.plugin.trim() || null : null,
    eventType: draft.eventType, eventDate: draft.eventDate, coinsOverride,
    description: draft.description.trim() || null,
    transactionId: tx?.transaction_id, expectedCoins: tx?.coins, correctionId: draft.original?.id,
    relatedId: draft.relatedId,
  })
}
