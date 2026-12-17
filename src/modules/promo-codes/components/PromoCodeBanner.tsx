'use client'

import { useState } from 'react'
import { Award, Gift, X } from 'lucide-react'

import { CoinBalance } from '@/components/CoinBalance'

import { useRedeemPromoCode } from '../hooks/useRedeemPromoCode'
import { PROMO_BADGE_LABEL } from '../types'

import type { FormEvent } from 'react'
import type { PromoCodeStatus } from '../types'

interface PromoCodeBannerProps {
  // null — баннер не нужен. Компонент всё равно монтируется, чтобы сообщение об успехе
  // пережило перерисовку страницы после активации (тогда сервер уже вернёт null)
  status: PromoCodeStatus | null
}

const CARD_CLASS =
  'animate-fade-in-up rounded-2xl p-5 flex flex-col md:flex-row md:items-center gap-4 bg-[var(--apex-surface)] border border-[var(--apex-border)]'
const ICON_CLASS =
  'w-11 h-11 rounded-xl flex items-center justify-center shrink-0 bg-[var(--apex-success-bg)] text-[var(--apex-success-text)]'

export function PromoCodeBanner({ status }: PromoCodeBannerProps) {
  const [code, setCode] = useState('')
  const [dismissed, setDismissed] = useState(false)
  const { mutate, data: redemption, error, isPending, reset } = useRedeemPromoCode()

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    mutate({ code })
  }

  if (dismissed) return null

  if (redemption) {
    return (
      <div className={CARD_CLASS} aria-live="polite">
        <div className="flex items-center gap-3 flex-1 min-w-0">
          <div className={ICON_CLASS}><Award size={22} /></div>
          <div className="min-w-0">
            <div className="text-sm font-extrabold text-[var(--apex-text)]">
              Промокод активирован — бейдж «{PROMO_BADGE_LABEL}» ваш
            </div>
            <div className="text-xs mt-0.5 text-[var(--apex-text-secondary)]">
              Бейдж появится на странице «Достижения»
            </div>
          </div>
          <CoinBalance amount={redemption.coins} />
        </div>
        <button
          type="button"
          onClick={() => setDismissed(true)}
          aria-label="Закрыть"
          className="self-end md:self-center p-1.5 rounded-lg text-[var(--apex-text-muted)] hover:text-[var(--apex-text)] hover:bg-[var(--apex-bg)] cursor-pointer transition-colors"
        >
          <X size={16} />
        </button>
      </div>
    )
  }

  if (!status) return null

  return (
    <div className={CARD_CLASS}>
      <div className="flex items-center gap-3 flex-1 min-w-0">
        <div className={ICON_CLASS}><Gift size={22} /></div>
        <div className="min-w-0">
          <div className="text-sm font-extrabold text-[var(--apex-text)]">Завершили программу адаптации?</div>
          <div className="text-xs mt-0.5 text-[var(--apex-text-secondary)]">
            Введите личный промокод из финального блока и получите бейдж «{PROMO_BADGE_LABEL}»
          </div>
        </div>
        <CoinBalance amount={status.rewardCoins} />
      </div>

      <form onSubmit={handleSubmit} className="md:w-80 shrink-0">
        <div className="flex gap-2">
          <input
            value={code}
            onChange={(event) => {
              setCode(event.target.value)
              if (error) reset()
            }}
            maxLength={32}
            required
            autoComplete="off"
            placeholder="Промокод"
            aria-label="Промокод"
            aria-invalid={Boolean(error)}
            className={`flex-1 min-w-0 rounded-lg px-3 py-2 text-sm uppercase placeholder:normal-case outline-none border bg-[var(--apex-surface)] text-[var(--apex-text)] focus:border-[var(--apex-focus)] focus:ring-1 focus:ring-[var(--apex-focus)] ${
              error ? 'border-[var(--apex-danger)]' : 'border-[var(--apex-border)] hover:border-[var(--apex-primary)]'
            }`}
          />
          <button
            type="submit"
            disabled={isPending || !code.trim()}
            className="rounded-full px-4 py-1.5 text-xs font-semibold text-white bg-[var(--apex-primary)] hover:bg-[var(--apex-primary-hover)] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors"
          >
            {isPending ? 'Проверяем…' : 'Активировать'}
          </button>
        </div>
        {error && (
          <p role="alert" className="text-xs mt-1.5 text-[var(--apex-error-text)]">
            {error.message}
          </p>
        )}
      </form>
    </div>
  )
}
