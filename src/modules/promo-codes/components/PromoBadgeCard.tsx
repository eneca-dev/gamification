import { Award } from 'lucide-react'

import { PROMO_BADGE_LABEL } from '../types'

interface PromoBadgeCardProps {
  redeemedAt: string
}

export function PromoBadgeCard({ redeemedAt }: PromoBadgeCardProps) {
  const date = new Date(redeemedAt).toLocaleDateString('ru-RU', { timeZone: 'Europe/Minsk' })

  return (
    <div className="rounded-2xl p-5 flex items-center gap-3 bg-[var(--apex-surface)] border border-[var(--apex-border)]">
      <div className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0 bg-[var(--apex-success-bg)] text-[var(--apex-success-text)]">
        <Award size={22} />
      </div>
      <div className="min-w-0">
        <div className="text-sm font-extrabold text-[var(--apex-text)]">Бейдж «{PROMO_BADGE_LABEL}»</div>
        <div className="text-xs mt-0.5 text-[var(--apex-text-secondary)]">
          За завершение программы адаптации · получен {date}
        </div>
      </div>
    </div>
  )
}
