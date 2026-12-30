'use client'

import { Eye, Check, X } from 'lucide-react'
import { Button } from '@/components/Button'

import { correctionTypeLabels } from '../types'
import type { Draft } from '../draft'
import type { CorrectionUserDetail, CorrectionType } from '../types'

const field = 'mt-1 block w-full min-w-0 rounded-xl border border-[var(--apex-border)] bg-[var(--apex-bg)] px-3 py-2 text-[13px] text-[var(--apex-text)]'
const sections: [CorrectionType, string][] = [
  ['fix_ws_day', 'WS-день'], ['fix_revit_day', 'Revit'], ['add_transaction', 'Начислить / списать'], ['reconcile_balance', 'Сверка'],
]

interface Props {
  draft: Draft
  detail: CorrectionUserDetail
  change: (data: Partial<Draft>) => void
  select: (kind: CorrectionType) => void
  reset: () => void
  preview: () => void
  apply: () => void
  confirmed: boolean
  valid: boolean
  busy: boolean
}

export function CorrectionForm({ draft, detail, change, select, reset, preview, apply, confirmed, valid, busy }: Props) {
  const { kind, mode, tx } = draft
  const day = kind === 'fix_ws_day' || kind === 'fix_revit_day'
  const edit = kind === 'edit_transaction'
  const add = kind === 'add_transaction'
  const amount = detail.availableEventTypes.find(t => t.key === draft.eventType)?.coins
  const balance = detail.balance
  const modes = kind === 'fix_ws_day'
    ? [['green', 'Зелёный день'], ['absent', 'Отсутствие'], ['red', 'Красный день']]
    : [['add', 'Засчитать запуск'], ['remove', 'Отозвать начисление']]
  const cancel = kind === 'delete_transaction'
  const undo = kind === 'undo_correction'
  return (
    <fieldset disabled={busy} className="min-w-0 space-y-3 rounded-2xl border border-[var(--apex-border)] bg-[var(--apex-surface)] p-4 text-xs text-[var(--apex-text)]">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-bold">{correctionTypeLabels[kind]}</h3>
        <Button size="sm" variant="ghost" onClick={reset} aria-label="Сбросить форму"><X size={15} /> Сбросить</Button>
      </div>
      <div className="flex flex-wrap gap-1">
        {sections.map(([key, title]) => <Button key={key} size="sm" aria-pressed={kind === key}
          variant={kind === key ? 'primary' : 'secondary'} onClick={() => select(key)}>{title}</Button>)}
      </div>
      {draft.appealId && <div className="flex items-center justify-between rounded-lg bg-[var(--apex-info-bg)] p-2">
        Обжалование #{draft.appealId.slice(0, 8)}
        <Button variant="ghost" size="sm" onClick={() => change({ appealId: undefined, reason: '' })}>Отвязать</Button>
      </div>}
      {day && <>
        <div className="flex flex-wrap items-center gap-1">
          {draft.dates.length ? [...draft.dates].sort().map(date =>
            <Button key={date} size="sm" onClick={() => change({ dates: draft.dates.filter(d => d !== date) })}>
              {date.split('-').reverse().join('.')} <X size={11} />
            </Button>) : 'Выберите прошедшие дни в календаре'}
        </div>
        <div className="flex flex-wrap gap-1">
          {modes.map(([value, name]) => <Button key={value} size="sm" aria-pressed={value === mode}
            variant={value === mode ? 'primary' : 'secondary'} onClick={() => change({ mode: value })}>{name}</Button>)}
        </div>
        {mode === 'absent' && <label className="block">Тип отсутствия
          <select className={field} value={draft.absence} onChange={e => change({ absence: e.target.value })}>
            <option value="day_off">Выходной</option><option value="vacation">Отпуск</option>
            <option value="sick_leave">Больничный</option><option value="sick_day">По болезни</option>
          </select>
        </label>}
        {mode === 'add' && <label className="block">Плагин, если запуск отсутствует
          <input value={draft.plugin} maxLength={100} onChange={e => change({ plugin: e.target.value })} className={field} placeholder="ManualCorrection" />
        </label>}
        {mode === 'remove' && <p>Запуски Revit сохранятся. Серия зависит от запусков.</p>}
      </>}
      {add && <>
        <label className="block">Тип события
          <select className={field} disabled={Boolean(draft.relatedId)} value={draft.eventType} onChange={e => change({ eventType: e.target.value, amount: '' })}>
            {detail.availableEventTypes.map(type => <option key={type.key} value={type.key}>
              {type.key === 'balance_correction' ? 'Ручная операция по балансу' : type.name}
            </option>)}
          </select>
        </label>
        {draft.relatedId && <p className="break-all">Компенсация по операции {draft.relatedId}. Исходная запись сохранится.</p>}
        {draft.eventType !== 'balance_correction' && <p>Отдельное начисление. Связь с задачей и автоматический отзыв не создаются.</p>}
      </>}
      {tx && <div className="space-y-1 rounded-xl bg-[var(--apex-bg)] p-3">
        <strong>{tx.event_name} · {tx.coins} 💎</strong>
        <p>{tx.work_date.split('-').reverse().join('.')} · {tx.byn_amount ?? '—'} BYN</p>
        <p className="break-all text-[11px]">{tx.transaction_id}</p>
        {cancel && <p>Сумма станет нулевой. Исходная операция останется в истории с пометкой об отмене.</p>}
        {edit && !tx.is_manual && <p>Дата привязана к событию. Для переноса рабочего дня используйте календарь.</p>}
      </div>}
      {(edit || add) && <>
        <div className="grid grid-cols-2 gap-2">
          <label className="min-w-0">Дата операции
            <input type="date" className={field} value={draft.eventDate} max={detail.today} min="2026-07-01"
              disabled={edit && (!tx?.is_manual || ['green_day', 'revit_using_plugins'].includes(tx.event_type))}
              onChange={e => change({ eventDate: e.target.value })} />
          </label>
          <label className="min-w-0">{edit ? 'Новая сумма' : 'Сумма'} (💎)
            <input type="number" step={1} className={field} value={draft.amount}
              placeholder={add && amount ? String(amount) : 'Со знаком'} onChange={e => change({ amount: e.target.value })} />
          </label>
        </div>
        <p className="text-[var(--apex-text-secondary)]">
          {edit ? 'Введите итоговую сумму операции. Баланс изменится на разницу.' : 'Для списания укажите отрицательное число.'}
          {add && amount ? ` По умолчанию ${amount} 💎.` : ''}
        </p>
        <label className="block">Описание для сотрудника
          <input className={field} maxLength={500} placeholder="По умолчанию — описание события"
            value={draft.description} onChange={e => change({ description: e.target.value })} />
        </label>
      </>}
      {kind === 'reconcile_balance' && <div className="space-y-2">
        <p>Баланс {balance.current} · Сумма операций {balance.transaction_sum} · Разница {balance.delta} 💎</p>
        {balance.delta === 0 ? <p>Расхождения нет.</p> : [
          ['history', `Записать в историю ${balance.delta} 💎 и сохранить баланс`],
          ['balance', `Установить баланс ${balance.transaction_sum} 💎 по истории`],
          ['explain', 'Зафиксировать причину без изменения сумм'],
        ].map(([value, text]) => <label key={value} className="flex items-start gap-2 rounded-xl border border-[var(--apex-border)] p-3">
          <input type="radio" name="reconciliation" checked={mode === value} onChange={() => change({ mode: value })} />{text}
        </label>)}
      </div>}
      {undo && draft.original && <p className="break-words">
        {correctionTypeLabels[draft.original.correction_type]} · {draft.original.reason}.
        Возможность отмены будет проверена по текущему состоянию.
      </p>}
      <label className="block">Причина для журнала
        <textarea className={field} rows={3} minLength={3} maxLength={1000} value={draft.reason}
          placeholder="Почему нужна корректировка" onChange={e => change({ reason: e.target.value })} />
      </label>
      <div className="flex flex-wrap gap-2">
        <Button onClick={preview} disabled={!valid || busy}><Eye size={14} />Предпросмотр</Button>
        <Button onClick={apply} variant={undo || cancel ? 'danger' : 'primary'} disabled={!confirmed || busy}>
          <Check size={14} />Применить
        </Button>
      </div>
      <p className="text-[11px] text-[var(--apex-text-secondary)]">
        {confirmed ? 'Проверьте последствия ниже. Подтверждение действует 10 минут.' : 'Для применения нужен предпросмотр текущих значений.'}
      </p>
    </fieldset>
  )
}
