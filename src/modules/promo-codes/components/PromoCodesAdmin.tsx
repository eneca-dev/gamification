'use client'

import { useState, useTransition } from 'react'
import { Check, Copy, RefreshCw, Ticket } from 'lucide-react'

import { issuePromoCode, reissuePromoCode } from '../actions'
import { PROMO_WINDOW_DAYS } from '../types'

import type { FormEvent } from 'react'
import type { PromoCodeAdminRow, PromoCodeAdminState } from '../types'

interface PromoCodesAdminProps {
  rows: PromoCodeAdminRow[]
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk' })
}

function stateBadge(state: PromoCodeAdminState): { className: string; label: string } {
  switch (state.kind) {
    case 'waiting':
      return { className: 'bg-[var(--tag-gray-bg)] text-[var(--tag-gray-text)]', label: 'Ещё нет в Worksection' }
    case 'active':
      return { className: 'bg-[var(--tag-green-bg)] text-[var(--tag-green-text)]', label: `Действует до ${formatDate(state.deadline)}` }
    case 'expired':
      return { className: 'bg-[var(--tag-red-bg)] text-[var(--tag-red-text)]', label: `Срок истёк ${formatDate(state.deadline)}` }
    case 'redeemed':
      return { className: 'bg-[var(--tag-teal-bg)] text-[var(--tag-teal-text)]', label: `Активирован ${formatDate(state.redeemedAt)}` }
  }
}

export function PromoCodesAdmin({ rows }: PromoCodesAdminProps) {
  const [email, setEmail] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [reissuingId, setReissuingId] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()

  function handleIssue(event: FormEvent) {
    event.preventDefault()
    setError(null)
    startTransition(async () => {
      const result = await issuePromoCode({ email })
      if (result.success) setEmail('')
      else setError(result.error)
    })
  }

  function handleReissue(row: PromoCodeAdminRow) {
    if (!window.confirm(`Перевыпустить код для ${row.email}? Старый код ${row.code} перестанет работать.`)) return
    setError(null)
    setReissuingId(row.id)
    startTransition(async () => {
      const result = await reissuePromoCode({ id: row.id })
      if (!result.success) setError(result.error)
      setReissuingId(null)
    })
  }

  async function handleCopy(row: PromoCodeAdminRow) {
    await navigator.clipboard.writeText(row.code)
    setCopiedId(row.id)
    setTimeout(() => setCopiedId((current) => (current === row.id ? null : current)), 1500)
  }

  return (
    <div className="space-y-5">
      <div className="rounded-2xl p-5 bg-[var(--apex-surface)] border border-[var(--apex-border)]">
        <h2 className="text-[14px] font-semibold text-[var(--apex-text)]">Выпустить промокод</h2>
        <p className="text-xs mt-1 text-[var(--apex-text-secondary)]">
          Введите рабочую почту сотрудника — можно заранее, до того как его добавят в Worksection. Код личный:
          активировать его сможет только владелец этой почты в первые {PROMO_WINDOW_DAYS} дней после появления в
          системе (первой синхронизации из Worksection).
        </p>
        <p className="text-xs mt-1 text-[var(--apex-text-muted)]">
          Функция пока заморожена: поле ввода промокода скрыто у сотрудников, 50 начисляются автоматически за
          прохождение онбординга.
        </p>
        <form onSubmit={handleIssue} className="mt-3 flex flex-col sm:flex-row gap-2 sm:max-w-xl">
          <input
            type="email"
            value={email}
            onChange={(event) => {
              setEmail(event.target.value)
              if (error) setError(null)
            }}
            required
            placeholder="name@enecagroup.com"
            aria-label="Почта сотрудника"
            className="flex-1 min-w-0 rounded-lg px-3 py-2 text-sm outline-none border border-[var(--apex-border)] bg-[var(--apex-surface)] text-[var(--apex-text)] hover:border-[var(--apex-primary)] focus:border-[var(--apex-focus)] focus:ring-1 focus:ring-[var(--apex-focus)]"
          />
          <button
            type="submit"
            disabled={isPending || !email.trim()}
            className="rounded-full px-4 py-2 text-xs font-semibold text-white bg-[var(--apex-primary)] hover:bg-[var(--apex-primary-hover)] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors"
          >
            {isPending && !reissuingId ? 'Генерируем…' : 'Сгенерировать'}
          </button>
        </form>
        {error && <p role="alert" className="text-xs mt-2 text-[var(--apex-error-text)]">{error}</p>}
      </div>

      <div className="rounded-2xl p-5 bg-[var(--apex-surface)] border border-[var(--apex-border)]">
        <div className="flex items-center gap-2 mb-4">
          <Ticket size={16} className="text-[var(--apex-primary)]" />
          <h2 className="text-[14px] font-semibold text-[var(--apex-text)]">Выпущенные коды</h2>
          <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[var(--apex-bg)] text-[var(--apex-text-muted)]">
            {rows.length}
          </span>
        </div>

        {rows.length === 0 ? (
          <p className="text-[13px] text-[var(--apex-text-muted)]">Кодов пока нет</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="text-[var(--apex-text-muted)]">
                  <th className="text-left font-medium pb-3 pr-4">Сотрудник</th>
                  <th className="text-left font-medium pb-3 pr-4">Код</th>
                  <th className="text-left font-medium pb-3 pr-4">Выпущен</th>
                  <th className="text-left font-medium pb-3 pr-4">Статус</th>
                  <th className="pb-3" />
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const badge = stateBadge(row.state)
                  const canReissue = row.state.kind !== 'redeemed'
                  return (
                    <tr key={row.id} className="border-t border-[var(--apex-border)]">
                      <td className="py-2.5 pr-4">
                        <div className="font-medium text-[var(--apex-text)]">{row.userName ?? 'Ещё не в системе'}</div>
                        <div className="text-[11px] text-[var(--apex-text-muted)]">{row.email}</div>
                      </td>
                      <td className="py-2.5 pr-4">
                        <button
                          type="button"
                          onClick={() => handleCopy(row)}
                          title="Скопировать"
                          className="inline-flex items-center gap-1.5 font-mono font-semibold tracking-wider text-[var(--apex-text)] hover:text-[var(--apex-primary)] cursor-pointer"
                        >
                          {row.code}
                          {copiedId === row.id ? <Check size={14} /> : <Copy size={14} />}
                        </button>
                      </td>
                      <td className="py-2.5 pr-4 text-[var(--apex-text-secondary)]">
                        {formatDate(row.issuedAt)}
                        {row.reissuedAt && (
                          <div className="text-[11px] text-[var(--apex-text-muted)]">перевыпущен {formatDate(row.reissuedAt)}</div>
                        )}
                      </td>
                      <td className="py-2.5 pr-4">
                        <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold whitespace-nowrap ${badge.className}`}>
                          {badge.label}
                        </span>
                      </td>
                      <td className="py-2.5 text-right">
                        {canReissue && (
                          <button
                            type="button"
                            onClick={() => handleReissue(row)}
                            disabled={isPending}
                            className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--apex-text-secondary)] hover:text-[var(--apex-primary)] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                          >
                            <RefreshCw size={13} className={reissuingId === row.id ? 'animate-spin' : undefined} />
                            Перевыпустить
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
