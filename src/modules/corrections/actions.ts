'use server'

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { updateTag } from 'next/cache'
import { refreshBalanceAfterCommit } from '@/modules/shop/balance-cache'
import { z } from 'zod'

import { createSupabaseAdminClient } from '@/config/supabase'
import { checkIsAdmin } from '@/modules/admin/checkIsAdmin'
import { getCurrentUser } from '@/modules/auth'
import type { ActionResult } from '@/modules/cache'

import { correctionInputSchema } from './types'
import { getCorrectionUserDetail } from './queries'
import type { CorrectionInput, CorrectionLog, CorrectionUserDetail, PreviewTicket } from './types'

const ticketSchema = z.object({
  id: z.string().uuid(),
  expires: z.number().int(),
  revision: z.string().regex(/^[a-f0-9]{32}$/),
  signature: z.string().regex(/^[a-f0-9]{64}$/),
})

function sign(admin: string, input: CorrectionInput, ticket: Omit<PreviewTicket, 'signature'>): string {
  return createHmac('sha256', process.env.SUPABASE_SECRET_KEY!)
    .update(JSON.stringify(['correction-preview-v1', admin, input, ticket.id, ticket.expires, ticket.revision]))
    .digest('hex')
}

async function run(raw: unknown, preview: boolean, confirmation?: unknown): Promise<ActionResult<CorrectionLog>> {
  if (!await checkIsAdmin()) return { success: false, error: 'Доступ запрещён' }
  const user = await getCurrentUser()
  if (!user?.wsUserId || !user.isAdmin || user.isImpersonating) {
    return { success: false, error: 'Войдите под своей учётной записью администратора' }
  }
  const parsed = correctionInputSchema.safeParse(raw)
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? 'Проверьте форму' }
  const input = parsed.data
  const admin = user.wsUserId
  let id: string = randomUUID()
  let expected: string | null = null
  if (!preview) {
    const parsedTicket = ticketSchema.safeParse(confirmation)
    if (!parsedTicket.success || parsedTicket.data.expires <= Date.now() ||
        !timingSafeEqual(Buffer.from(parsedTicket.data.signature), Buffer.from(sign(admin, input, parsedTicket.data)))) {
      return { success: false, error: 'Обновите предпросмотр перед применением' }
    }
    id = parsedTicket.data.id
    expected = parsedTicket.data.revision
  }

  const db = createSupabaseAdminClient()
  const { data, error } = await db.rpc('fn_run_correction', {
    p_admin: admin, p_input: input, p_operation: id, p_preview: preview, p_expected: expected,
  })
  if (error || !data) return { success: false, error: error?.message ?? 'Не получен результат корректировки' }
  const log = data as CorrectionLog & { revision?: string }
  if (log.status !== (preview ? 'preview' : 'ok') || !Array.isArray(log.steps)) {
    return { success: false, error: log.error || 'База не подтвердила выполнение' }
  }
  if (preview) {
    if (!log.revision) return { success: false, error: 'Не удалось подтвердить предпросмотр' }
    const ticket = { id, revision: log.revision, expires: Date.now() + 10 * 60_000 }
    return { success: true, data: { ...log, ticket: { ...ticket, signature: sign(admin, input, ticket) } } }
  }

  // The ledger has committed. A failed refresh must never invite a second charge.
  try {
    const result = await db.rpc('fn_refresh_ranking_views')
    if (result.error) throw result.error
  } catch {
    log.warning = 'Операция сохранена. Рейтинги не обновились, повторять операцию не нужно.'
  }
  refreshBalanceAfterCommit(input.targetUserId, [
    '/admin/corrections', `/admin/corrections/${input.targetUserId}`, `/admin/users/${input.targetUserId}`,
    '/admin/appeals', '/admin/feedback', '/transactions', '/',
  ])
  try {
    updateTag('rankings')
    updateTag(`streak-ws:${input.targetUserId}`)
    updateTag(`streak-revit:${input.targetUserId}`)
    const { data: employee, error: readError } = await db.from('ws_users')
      .select('email').eq('id', input.targetUserId).single()
    if (readError) throw readError
    updateTag(`transactions:${employee.email}`)
    if (employee.email !== employee.email.toLowerCase()) updateTag(`transactions:${employee.email.toLowerCase()}`)
  } catch {
    log.warning = [log.warning, 'Операция сохранена. Часть данных в приложении может обновиться с задержкой.'].filter(Boolean).join(' ')
  }
  return { success: true, data: log }
}

export async function previewCorrection(input: unknown) {
  return run(input, true)
}

export async function applyCorrection(input: unknown, ticket: unknown) {
  return run(input, false, ticket)
}

export async function getCorrectionUserDetailAction(userId: string): Promise<ActionResult<CorrectionUserDetail>> {
  if (!await checkIsAdmin()) return { success: false, error: 'Доступ запрещён' }
  if (!z.string().uuid().safeParse(userId).success) return { success: false, error: 'Пользователь не найден' }
  try {
    const detail = await getCorrectionUserDetail(userId)
    if (!detail) return { success: false, error: 'Пользователь не найден' }
    return { success: true, data: detail }
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Ошибка чтения' }
  }
}
