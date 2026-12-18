import { z } from 'zod'

// Дублирует интервал в SQL-функции redeem_promo_code: здесь только видимость баннера
// и статусы в админке, решение об активации принимает БД
export const PROMO_WINDOW_DAYS = 30

export const PROMO_BADGE_LABEL = 'Успешный старт'

export const redeemPromoCodeSchema = z.object({
  code: z.string().trim().min(1).max(32),
})

export type RedeemPromoCodeInput = z.infer<typeof redeemPromoCodeSchema>

export const promoCodeRedemptionSchema = z.object({
  coins: z.number(),
  redeemed_at: z.string(),
})

export type PromoCodeRedemption = z.infer<typeof promoCodeRedemptionSchema>

export const issuePromoCodeSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
})

export type IssuePromoCodeInput = z.infer<typeof issuePromoCodeSchema>

export const reissuePromoCodeSchema = z.object({
  id: z.string().uuid(),
})

export type ReissuePromoCodeInput = z.infer<typeof reissuePromoCodeSchema>

export interface PromoCodeStatus {
  rewardCoins: number
}

/**
 * waiting — почты ещё нет в ws_users, 30 дней начнутся с первой синхронизации из Worksection
 * active — окно открыто до deadline
 */
export type PromoCodeAdminState =
  | { kind: 'waiting' }
  | { kind: 'active'; deadline: string }
  | { kind: 'expired'; deadline: string }
  | { kind: 'redeemed'; redeemedAt: string }

export interface PromoCodeAdminRow {
  id: string
  email: string
  code: string
  userName: string | null
  issuedAt: string
  reissuedAt: string | null
  state: PromoCodeAdminState
}
