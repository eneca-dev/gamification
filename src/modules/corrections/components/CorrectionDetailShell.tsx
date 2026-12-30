'use client'

import { useRef, useState } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { ArrowLeft, RefreshCw } from 'lucide-react'

import { Button } from '@/components/Button'
import { applyCorrection, getCorrectionUserDetailAction, previewCorrection } from '../actions'
import { editDraft, fromAppeal, newDraft, parseDraft } from '../draft'
import { correctionStatusLabels, correctionTypeLabels } from '../types'
import type { Draft } from '../draft'
import type { CorrectionLog, CorrectionType, CorrectionUserDetail } from '../types'

import { UserStateCard } from './UserStateCard'
import { RedDayCalendar } from './RedDayCalendar'
import { CorrectionForm } from './CorrectionForm'
import { CorrectionTerminal } from './CorrectionTerminal'
import { UserAppealsCard } from './UserAppealsCard'
import { TransactionHistory } from './TransactionHistory'

interface Props { initialDetail: CorrectionUserDetail }

export function CorrectionDetailShell({ initialDetail }: Props) {
  const params = useSearchParams()
  const appeal = params.get('from') === 'appeal' ? params.get('appealId') : null
  return <Editor key={initialDetail.user.id + (appeal ?? '')} initialDetail={initialDetail} highlight={appeal} />
}

function Editor({ initialDetail, highlight }: Props & { highlight: string | null }) {
  const [detail, setDetail] = useState(initialDetail)
  const [draft, setDraft] = useState(() => fromAppeal(initialDetail, initialDetail.appeals.find(a => a.id === highlight)))
  const [log, setLog] = useState<CorrectionLog | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const locked = useRef(false)
  const form = useRef<HTMLDivElement>(null)
  const parsed = parseDraft(draft, detail)

  function update(next: Draft, focus = false) {
    if (locked.current) return
    setLog(null)
    setError('')
    setDraft(next)
    if (focus) {
      form.current?.focus({ preventScroll: true })
      form.current?.scrollIntoView({ block: 'nearest' })
    }
  }

  function linked(next: Draft): Draft {
    return draft.appealId ? { ...next, appealId: draft.appealId, reason: draft.reason } : next
  }

  function select(kind: CorrectionType) {
    const next = newDraft(detail, kind)
    if (draft.kind.startsWith('fix_') && kind.startsWith('fix_')) next.dates = draft.dates
    update(linked(next))
  }

  async function refresh(preserveResult = false) {
    if (!preserveResult) {
      if (locked.current) return
      setBusy(true)
      locked.current = true
      setLog(null)
      setError('')
    }
    try {
      const result = await getCorrectionUserDetailAction(detail.user.id)
      if (!result.success) throw new Error(result.error)
      setDetail(result.data)
      setDraft(newDraft(result.data))
    } catch {
      setError('Не удалось перечитать карточку. Обновите её перед следующей операцией.')
    } finally {
      if (!preserveResult) {
        setBusy(false)
        locked.current = false
      }
    }
  }

  async function submit(apply: boolean) {
    if (locked.current || !parsed.success || (apply && !log?.ticket)) return
    locked.current = true
    setBusy(true)
    setLog(null)
    setError('')
    try {
      const result = apply
        ? await applyCorrection(parsed.data, log?.ticket)
        : await previewCorrection(parsed.data)
      if (!result.success) {
        setError(result.error)
        return
      }
      setLog(result.data)
      if (apply) {
        setDraft(newDraft(detail))
        await refresh(true)
      }
    } catch {
      setError(apply ? 'Нет подтверждения от сервера. Сначала обновите карточку и проверьте журнал.' : 'Не удалось получить предпросмотр.')
    } finally {
      locked.current = false
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <Link href="/admin/corrections" className="inline-flex items-center gap-2 text-xs font-semibold text-[var(--apex-text-secondary)]">
          <ArrowLeft size={14} /> К списку пользователей
        </Link>
        <Button size="sm" disabled={busy} onClick={() => void refresh()}><RefreshCw size={13} /> Обновить</Button>
      </div>
      <UserStateCard detail={detail} />
      <div className="grid items-start gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(0,420px)]">
        <fieldset disabled={busy} className="min-w-0 space-y-3">
          <UserAppealsCard appeals={detail.appeals} highlightAppealId={highlight}
            onReviewed={() => void refresh()}
            onPrefillFromAppeal={appeal => update(fromAppeal(detail, appeal), true)}
            onTransaction={(appeal, id) => {
              const tx = detail.transactions.find(row => row.transaction_id === id)
              if (!tx) {
                update(fromAppeal(detail, appeal), true)
                setError('Исходная операция недоступна. Сумма на момент обращения сохранена в карточке.')
                return
              }
              const next = tx.editable ? editDraft(detail, tx, false) : { ...newDraft(detail, 'add_transaction'), relatedId: id }
              update({ ...next, appealId: appeal.id, reason: fromAppeal(detail, appeal).reason }, true)
            }}
          />
          <RedDayCalendar days={detail.calendar} selected={new Set(draft.dates)} onToggle={date => {
            const next = draft.kind.startsWith('fix_') ? draft : linked(newDraft(detail))
            const dates = next.dates.includes(date) ? next.dates.filter(d => d !== date) : [...next.dates, date]
            update({ ...next, dates })
          }} />
          <TransactionHistory transactions={detail.transactions} selected={draft.tx?.transaction_id}
            onPick={(tx, cancel) => update(linked(editDraft(detail, tx, cancel)), true)}
            onDay={(date, revit) => update(linked({ ...newDraft(detail, revit ? 'fix_revit_day' : 'fix_ws_day'), dates: [date], mode: '' }), true)}
            onCompensate={tx => update(linked({ ...newDraft(detail, 'add_transaction'), relatedId: tx.transaction_id }), true)} />
          <section className="rounded-2xl border border-[var(--apex-border)] bg-[var(--apex-surface)] p-4 text-xs text-[var(--apex-text)]">
            <h3 className="mb-2 text-sm font-bold">Журнал корректировок · {detail.corrections.length}</h3>
            {!detail.corrections.length && <p>Пока нет записей</p>}
            {detail.corrections.map(c => (
              <details key={c.id} className="border-t border-[var(--apex-border)] py-3">
                <summary className="cursor-pointer leading-5">
                  <strong>{correctionTypeLabels[c.correction_type]} · {c.undone_by ? 'Отменено' : correctionStatusLabels[c.status]}</strong>
                  <span className="block text-[var(--apex-text-secondary)]">
                    {new Date(c.created_at).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk' })} · {c.admin_name}
                  </span>
                </summary>
                <div className="mt-2 space-y-2 break-words">
                  <p>{c.reason}</p>
                  <p className="break-all text-[11px]">ID {c.id}</p>
                  {c.appeal_id && <p>Обжалование #{c.appeal_id.slice(0, 8)}</p>}
                  {typeof c.input_payload.transactionId === 'string' && <p className="break-all">Операция {c.input_payload.transactionId}</p>}
                  {typeof c.input_payload.relatedId === 'string' && <p className="break-all">Компенсация за {c.input_payload.relatedId}</p>}
                  {c.undone_by && <p className="break-all">Отменено корректировкой {c.undone_by}</p>}
                  {c.created_transaction_ids.map(id => <p key={id} className="break-all">Создана операция {id}</p>)}
                  {c.error_message && <p className="text-[var(--apex-danger)]">{c.error_message}</p>}
                  {c.preview_snapshot.can_undo === true && !c.undone_by &&
                    <Button size="sm" variant="danger" onClick={() => update({ ...newDraft(detail, 'undo_correction'), original: c }, true)}>
                      Отменить корректировку
                    </Button>}
                  {c.executed_steps.length > 0 && <CorrectionTerminal pending={false} title="Сохранённые шаги"
                    log={{ status: c.status === 'applied' ? 'ok' : 'error', steps: c.executed_steps, scenario: c.correction_type }} />}
                </div>
              </details>
            ))}
          </section>
        </fieldset>
        <div ref={form} tabIndex={-1} aria-label="Корректировка" className="min-w-0 space-y-3 outline-none xl:sticky xl:top-3 xl:max-h-[calc(100dvh-2rem)] xl:overflow-y-auto">
          <CorrectionForm draft={draft} detail={detail} busy={busy} valid={parsed.success} confirmed={!!log?.ticket && parsed.success}
            change={data => update({ ...draft, ...data })} select={select} reset={() => update(newDraft(detail))}
            preview={() => void submit(false)} apply={() => void submit(true)} />
          {error && <p role="alert" className="rounded-xl bg-[var(--apex-error-bg)] p-3 text-xs text-[var(--apex-danger)]">{error}</p>}
          {log?.warning && <p role="alert" className="rounded-xl bg-[var(--apex-warning-bg)] p-3 text-xs">{log.warning}</p>}
          <div aria-live="polite">
            <CorrectionTerminal log={log} pending={busy} title={log?.status === 'ok' ? 'Результат' : 'Последствия'} />
          </div>
        </div>
      </div>
    </div>
  )
}
