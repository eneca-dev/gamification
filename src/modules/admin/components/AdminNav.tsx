'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { Users, Package, ShoppingBag, Zap, CalendarDays, Trophy, Shield, Newspaper, /*[LOTTERY HIDDEN] Ticket,*/ FileText, Coins, MessageCircle, Calendar, Bot, TrendingUp, SlidersHorizontal, Scale, Gift } from 'lucide-react'

const navItems = [
  { href: '/admin/events', label: 'События', icon: Zap, exact: false },
  { href: '/admin/users', label: 'Пользователи', icon: Users, exact: false },
  { href: '/admin/products', label: 'Товары', icon: Package, exact: false },
  { href: '/admin/orders', label: 'Заказы', icon: ShoppingBag, exact: false },
  { href: '/admin/calendar', label: 'Календарь', icon: CalendarDays, exact: false },
  { href: '/admin/achievements', label: 'Достижения', icon: Trophy, exact: false },
  { href: '/admin/shields', label: 'Вторая жизнь', icon: Shield, exact: false },
  { href: '/admin/news', label: 'Новости', icon: Newspaper, exact: false },
  { href: '/admin/promo-codes', label: 'Промокоды', icon: Gift, exact: false },
  // [LOTTERY HIDDEN] { href: '/admin/lottery', label: 'eneca-game', icon: Ticket, exact: false },
  { href: '/admin/economy', label: 'Экономика', icon: Coins, exact: false },
  { href: '/admin/adoption', label: 'Внедрение', icon: TrendingUp, exact: false },
  { href: '/admin/corrections', label: 'Корректировки', icon: SlidersHorizontal, exact: false },
  { href: '/admin/help', label: 'Справка', icon: FileText, exact: false },
  { href: '/admin/chatbot', label: 'Чат-бот', icon: Bot, exact: false },
  { href: '/admin/feedback', label: 'Обратная связь', icon: MessageCircle, exact: false },
  { href: '/admin/appeals', label: 'Обжалования', icon: Scale, exact: false },
  { href: '/admin/day-off', label: 'Выходные', icon: Calendar, exact: false },
]

export function AdminNav() {
  const pathname = usePathname()

  return (
    <nav className="flex gap-1.5 flex-wrap" data-onboarding="admin-nav">
      {navItems.map((item) => {
        const isActive = item.exact
          ? pathname === item.href
          : pathname.startsWith(item.href)
        const Icon = item.icon

        return (
          <Link
            key={item.href}
            href={item.href}
            className="flex items-center gap-2 px-4 py-2 rounded-full text-[13px] font-medium transition-all duration-150"
            style={{
              background: isActive ? 'var(--apex-success-bg)' : 'transparent',
              color: isActive ? 'var(--apex-primary)' : 'var(--apex-text-secondary)',
              border: isActive
                ? '1px solid var(--apex-primary)'
                : '1px solid transparent',
              fontWeight: isActive ? 600 : 500,
            }}
          >
            <Icon size={15} />
            {item.label}
          </Link>
        )
      })}
    </nav>
  )
}
