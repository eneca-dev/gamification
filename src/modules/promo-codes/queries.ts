import { createSupabaseAdminClient } from '@/config/supabase'

import { PROMO_WINDOW_DAYS } from './types'

import type { PromoCodeAdminRow, PromoCodeAdminState, PromoCodeStatus } from './types'

const DAY_MS = 86_400_000

// Окно считается от ws_users.created_at — момента, когда синхронизация впервые добавила
// сотрудника из Worksection. Не от первого входа и не от synced_at (она меняется при каждом обновлении)
function windowDeadline(createdAt: string): Date {
  return new Date(new Date(createdAt).getTime() + PROMO_WINDOW_DAYS * DAY_MS)
}

function isInWindow(createdAt: unknown): boolean {
  if (typeof createdAt !== 'string') return false
  const deadline = windowDeadline(createdAt).getTime()
  return !Number.isNaN(deadline) && deadline >= Date.now()
}

/** null — баннер не показываем: сотрудник появился больше PROMO_WINDOW_DAYS дней назад или код уже активирован */
export async function getPromoCodeStatus(wsUserId: string): Promise<PromoCodeStatus | null> {
  const supabase = createSupabaseAdminClient()

  const { data: wsUser, error } = await supabase
    .from('ws_users')
    .select('email, created_at')
    .eq('id', wsUserId)
    .maybeSingle()
  if (error || !wsUser?.email || !isInWindow(wsUser.created_at)) return null

  const [redeemedRes, eventTypeRes] = await Promise.all([
    supabase
      .from('promo_codes')
      .select('id')
      .eq('email', (wsUser.email as string).toLowerCase())
      .not('redeemed_at', 'is', null)
      .maybeSingle(),
    supabase
      .from('gamification_event_types')
      .select('coins')
      .eq('key', 'promo_code_onboarding')
      .eq('is_active', true)
      .maybeSingle(),
  ])
  if (redeemedRes.error || redeemedRes.data || !eventTypeRes.data) return null

  return { rewardCoins: eventTypeRes.data.coins as number }
}

/**
 * Дата получения бейджа «Успешный старт» или null.
 * Промокод и онбординг пишут одно событие с общим idempotency key — ищем по нему
 */
export async function getPromoBadgeDate(wsUserId: string): Promise<string | null> {
  const supabase = createSupabaseAdminClient()
  const { data } = await supabase
    .from('gamification_event_logs')
    .select('created_at')
    .eq('idempotency_key', `promo_code_onboarding_${wsUserId}`)
    .maybeSingle()
  return (data?.created_at as string | undefined) ?? null
}

function adminState(redeemedAt: string | null, createdAt: string | null): PromoCodeAdminState {
  if (redeemedAt) return { kind: 'redeemed', redeemedAt }
  if (!createdAt) return { kind: 'waiting' }
  const deadline = windowDeadline(createdAt)
  return deadline.getTime() < Date.now()
    ? { kind: 'expired', deadline: deadline.toISOString() }
    : { kind: 'active', deadline: deadline.toISOString() }
}

export async function getPromoCodesForAdmin(): Promise<PromoCodeAdminRow[]> {
  const supabase = createSupabaseAdminClient()

  const { data: codes, error } = await supabase
    .from('promo_codes')
    .select('id, email, code, issued_at, reissued_at, redeemed_at')
    .order('issued_at', { ascending: false })
  if (error) throw new Error(error.message)
  if (codes.length === 0) return []

  const { data: users, error: usersError } = await supabase
    .from('ws_users')
    .select('email, first_name, last_name, created_at')
    .in('email', codes.map((c) => c.email as string))
  if (usersError) throw new Error(usersError.message)

  const userByEmail = new Map(users.map((u) => [(u.email as string).toLowerCase(), u]))

  return codes.map((c) => {
    const user = userByEmail.get(c.email as string)
    const userName = user ? `${user.last_name ?? ''} ${user.first_name ?? ''}`.trim() || null : null
    const createdAt = (user?.created_at as string | undefined) ?? null
    return {
      id: c.id as string,
      email: c.email as string,
      code: c.code as string,
      userName,
      issuedAt: c.issued_at as string,
      reissuedAt: (c.reissued_at as string | null) ?? null,
      state: adminState((c.redeemed_at as string | null) ?? null, createdAt),
    }
  })
}
