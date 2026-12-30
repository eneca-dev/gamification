'use client'

import Link from 'next/link'
import { useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight, Search } from 'lucide-react'

import { Button } from '@/components/Button'
import type { CorrectionTransaction } from '../types'

const PAGE = 15
const sources: Record<string, string> = {
  ws: 'Worksection', revit: 'Revit', shop: 'Магазин', admin: 'Вручную',
  achievements: 'Достижения', gratitudes: 'Благодарности', contest: 'Конкурсы',
  roulette: 'Рулетка', onboarding: 'Адаптация', promo_code: 'Промокоды', practices: 'Практики',
}
const field = 'w-full min-w-0 rounded-lg border border-[var(--apex-border)] bg-[var(--apex-bg)] px-2 py-2 text-xs'
const empty = { query: '', source: '', from: '', to: '', type: '', amount: '', direction: '' }

interface Props {
  transactions: CorrectionTransaction[]
  selected?: string
  onPick: (tx: CorrectionTransaction, cancel: boolean) => void
  onDay: (date: string, revit: boolean) => void
  onCompensate: (tx: CorrectionTransaction) => void
}

export function TransactionHistory({ transactions, selected, onPick, onDay, onCompensate }: Props) {
  const [filters, setFilters] = useState(empty)
  const [page, setPage] = useState(0)
  function change(key: keyof typeof empty, value: string) {
    setFilters(prev => ({ ...prev, [key]: value }))
    setPage(0)
  }
  const types = useMemo(() => new Map(transactions.map(t => [t.event_type, t.event_name])), [transactions])
  const filtered = useMemo(() => {
    const term = filters.query.trim().toLowerCase()
    return transactions.filter(t => {
      if (filters.source && t.source !== filters.source) return false
      if (filters.type && t.event_type !== filters.type) return false
      if (filters.from && t.work_date < filters.from || filters.to && t.work_date > filters.to) return false
      if (filters.amount && t.coins !== Number(filters.amount)) return false
      if (filters.direction === 'plus' && t.coins <= 0 || filters.direction === 'minus' && t.coins >= 0) return false
      return !term || [t.transaction_id, t.description, t.event_type, t.event_name, t.order_id, JSON.stringify(t.details)]
        .join(' ').toLowerCase().includes(term)
    })
  }, [filters, transactions])
  const last = Math.max(0, Math.ceil(filtered.length / PAGE) - 1)
  const current = Math.min(page, last)
  const sum = filtered.reduce((acc, t) => acc + t.coins, 0)
  return (
    <section className="min-w-0 rounded-2xl border border-[var(--apex-border)] bg-[var(--apex-surface)] p-4 text-[var(--apex-text)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-bold">Все операции · {filtered.length}</h3>
        <span className="text-xs tabular-nums">Итого {sum.toLocaleString('ru-RU')} 💎</span>
      </div>
      <div className="my-3 grid grid-cols-2 items-end gap-2 text-[11px] sm:grid-cols-4">
        <label className="col-span-2 relative">
          <Search size={14} className="absolute left-2 top-2.5 text-[var(--apex-text-muted)]" />
          <input type="search" className={field + ' pl-7'} value={filters.query} aria-label="Поиск операций"
            placeholder="Название, ID, задача или заказ" onChange={e => change('query', e.target.value)} />
        </label>
        <select className={field} aria-label="Источник" value={filters.source} onChange={e => change('source', e.target.value)}>
          <option value="">Все источники</option>
          {[...new Set(transactions.map(t => t.source))].map(s => <option value={s} key={s}>{sources[s] ?? s}</option>)}
        </select>
        <select className={field} aria-label="Тип операции" value={filters.type} onChange={e => change('type', e.target.value)}>
          <option value="">Все события</option>
          {[...types].map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select>
        <label>С даты<input className={field} type="date" value={filters.from} max={filters.to} onChange={e => change('from', e.target.value)} /></label>
        <label>По дату<input className={field} type="date" value={filters.to} min={filters.from} onChange={e => change('to', e.target.value)} /></label>
        <label>Сумма со знаком<input className={field} type="number" placeholder="Все" value={filters.amount} onChange={e => change('amount', e.target.value)} /></label>
        <select className={field} aria-label="Направление" value={filters.direction} onChange={e => change('direction', e.target.value)}>
          <option value="">Все суммы</option><option value="plus">Начисления</option><option value="minus">Списания</option>
        </select>
      </div>
      {Object.values(filters).some(Boolean) && <Button size="sm" onClick={() => { setFilters(empty); setPage(0) }}>Сбросить фильтры</Button>}
      {!filtered.length && <p className="py-5 text-center text-xs">Операций не найдено</p>}
      <ul className="divide-y divide-[var(--apex-border)]">
        {filtered.slice(current * PAGE, (current + 1) * PAGE).map(tx => {
          const day = ['red_day', 'green_day', 'revit_using_plugins', 'streak_shield_used'].includes(tx.event_type)
          return (
            <li key={tx.transaction_id} className={'py-3 text-xs ' + (selected === tx.transaction_id ? 'bg-[var(--apex-info-bg)]' : '')}>
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-36 flex-1">
                  <div className="font-semibold">{tx.event_name}{tx.cancelled && ' · Отменено'}</div>
                  <span className="text-[var(--apex-text-secondary)]">{tx.work_date.split('-').reverse().join('.')} · {sources[tx.source] ?? tx.source}</span>
                </div>
                <span className={'font-bold tabular-nums ' + (tx.coins < 0 ? 'text-[var(--apex-danger)]' : 'text-[var(--apex-success-text)]')}>
                  {tx.coins > 0 && '+'}{tx.coins.toLocaleString('ru-RU')} 💎
                </span>
                {tx.editable && <Button size="sm" onClick={() => onPick(tx, false)}>Изменить</Button>}
                {tx.editable && !day && !tx.event_type.includes('streak') && <Button size="sm" variant="danger" onClick={() => onPick(tx, true)}>Отменить</Button>}
                {day && <Button size="sm" onClick={() => onDay(tx.work_date, tx.source === 'revit')}>К дню</Button>}
              </div>
              <details className="mt-1 break-words text-[11px] text-[var(--apex-text-secondary)]">
                <summary className="cursor-pointer">Подробнее</summary>
                <p className="mt-1 break-all">ID {tx.transaction_id}</p>
                <p>{tx.description}</p>
                <p>Дата события {tx.event_date} · В рейтинге за {tx.ranking_date} · {tx.byn_amount ?? '—'} BYN</p>
                <p>Создано {new Date(tx.created_at).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk' })} по Минску</p>
                {tx.details?.ws_task_id != null && <p>Задача {String(tx.details.ws_task_id)}</p>}
                {tx.order_id && <Link className="underline" href="/admin/orders">Заказы магазина · {tx.order_id}</Link>}
                {!tx.editable && <p>Прямое изменение недоступно. Связанные события обрабатываются в исходном модуле.</p>}
                {!tx.editable && !tx.cancelled && !tx.order_id && <Button size="sm" onClick={() => onCompensate(tx)}>Отдельная компенсация</Button>}
              </details>
            </li>
          )
        })}
      </ul>
      {last > 0 && <div className="mt-2 flex items-center justify-between text-xs">
        <Button size="sm" disabled={!current} onClick={() => setPage(current - 1)}><ChevronLeft size={14} />Назад</Button>
        {current + 1} из {last + 1}
        <Button size="sm" disabled={current === last} onClick={() => setPage(current + 1)}>Далее<ChevronRight size={14} /></Button>
      </div>}
    </section>
  )
}
