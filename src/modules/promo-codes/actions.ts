'use server'

import { randomInt } from 'node:crypto'
import { revalidatePath, revalidateTag } from 'next/cache'

import { createSupabaseAdminClient } from '@/config/supabase'
import { checkIsAdmin } from '@/modules/admin/checkIsAdmin'
import { getCurrentUser } from '@/modules/auth'
import { balanceTag } from '@/modules/shop/queries'

import { PROMO_WINDOW_DAYS, issuePromoCodeSchema, promoCodeRedemptionSchema, redeemPromoCodeSchema, reissuePromoCodeSchema } from './types'

import type { ActionResult } from '@/modules/cache'
import type { IssuePromoCodeInput, PromoCodeRedemption, RedeemPromoCodeInput, ReissuePromoCodeInput } from './types'

const ADMIN_PATH = '/admin/promo-codes'

// Без 0/O и 1/I/L, чтобы код не путали при вводе
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const CODE_LENGTH = 8
const CODE_ATTEMPTS = 5

// Тексты RAISE EXCEPTION из redeem_promo_code, которые можно показать пользователю
const USER_FACING_ERRORS = new Set([
  'Неверный промокод',
  'Этот промокод выдан другому сотруднику',
  'Срок активации кода истёк',
  'Промокод уже был активирован',
  'Пользователь не найден в системе',
  'Начисление за промокод отключено',
])

function generateCode(): string {
  return Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('')
}

function isCodeCollision(error: { code?: string; message: string }): boolean {
  return error.code === '23505' && error.message.includes('promo_codes_code_key')
}

export async function redeemPromoCode(
  input: RedeemPromoCodeInput,
): Promise<ActionResult<PromoCodeRedemption>> {
  const parsed = redeemPromoCodeSchema.safeParse(input)
  if (!parsed.success) return { success: false, error: 'Неверный промокод' }

  const user = await getCurrentUser()
  if (!user?.wsUserId) return { success: false, error: 'Пользователь не найден в системе' }
  if (user.isImpersonating) return { success: false, error: 'Активация при подмене пользователя запрещена' }

  const supabase = createSupabaseAdminClient()
  const { data, error } = await supabase.rpc('redeem_promo_code', {
    p_user_id: user.wsUserId,
    p_code: parsed.data.code,
  })

  if (error) {
    return {
      success: false,
      error: USER_FACING_ERRORS.has(error.message) ? error.message : 'Не удалось активировать промокод',
    }
  }

  revalidateTag(balanceTag(user.wsUserId), 'max')
  revalidateTag(`transactions:${user.email}`, 'max')
  revalidatePath(ADMIN_PATH)

  const redemption = promoCodeRedemptionSchema.safeParse(data)
  if (!redemption.success) return { success: false, error: 'Код активирован, обновите страницу' }
  return { success: true, data: redemption.data }
}

export async function issuePromoCode(input: IssuePromoCodeInput): Promise<ActionResult<{ code: string }>> {
  if (!await checkIsAdmin()) return { success: false, error: 'Доступ запрещён' }

  const parsed = issuePromoCodeSchema.safeParse(input)
  if (!parsed.success) return { success: false, error: 'Введите корректную почту' }
  const { email } = parsed.data

  const supabase = createSupabaseAdminClient()

  // Код бесполезен, если сотрудник появился в системе больше PROMO_WINDOW_DAYS дней назад
  const { data: wsUser, error: userError } = await supabase
    .from('ws_users')
    .select('created_at')
    .eq('email', email)
    .maybeSingle()
  if (userError) return { success: false, error: 'Не удалось выпустить код' }
  if (wsUser && Date.now() - new Date(wsUser.created_at as string).getTime() > PROMO_WINDOW_DAYS * 86_400_000) {
    return { success: false, error: `Сотрудник появился в системе больше ${PROMO_WINDOW_DAYS} дней назад — код не сработает` }
  }

  const admin = await getCurrentUser()

  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
    const code = generateCode()
    const { error } = await supabase
      .from('promo_codes')
      .insert({ email, code, issued_by: admin?.wsUserId ?? null })

    if (!error) {
      revalidatePath(ADMIN_PATH)
      return { success: true, data: { code } }
    }
    if (error.code === '23505' && error.message.includes('promo_codes_email_key')) {
      return { success: false, error: 'Для этой почты код уже выпущен' }
    }
    if (!isCodeCollision(error)) return { success: false, error: 'Не удалось выпустить код' }
  }
  return { success: false, error: 'Не удалось выпустить код, попробуйте ещё раз' }
}

export async function reissuePromoCode(input: ReissuePromoCodeInput): Promise<ActionResult<{ code: string }>> {
  if (!await checkIsAdmin()) return { success: false, error: 'Доступ запрещён' }

  const parsed = reissuePromoCodeSchema.safeParse(input)
  if (!parsed.success) return { success: false, error: 'Код не найден' }

  const supabase = createSupabaseAdminClient()

  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
    const code = generateCode()
    const { data, error } = await supabase
      .from('promo_codes')
      .update({ code, reissued_at: new Date().toISOString() })
      .eq('id', parsed.data.id)
      .is('redeemed_at', null)
      .select('id')

    if (!error) {
      if (data.length === 0) return { success: false, error: 'Код уже активирован или удалён' }
      revalidatePath(ADMIN_PATH)
      return { success: true, data: { code } }
    }
    if (!isCodeCollision(error)) return { success: false, error: 'Не удалось перевыпустить код' }
  }
  return { success: false, error: 'Не удалось перевыпустить код, попробуйте ещё раз' }
}
