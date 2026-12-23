import { createSupabaseAdminClient } from '@/config/supabase'
import { nextMonthStart } from '@/lib/month'

import type { PracticeActivity } from './types'

/**
 * Публикации и одобрения карточек сотрудника за месяц.
 * null — начисления за практики ещё не включены (тип practice_created выключен), блок не показывается.
 */
export async function getPracticeActivity(wsUserId: string, month: string): Promise<PracticeActivity | null> {
  const supabase = createSupabaseAdminClient()

  const { data: eventType, error: typeError } = await supabase
    .from('gamification_event_types')
    .select('is_active')
    .eq('key', 'practice_created')
    .maybeSingle()
  if (typeError) throw new Error(`Не удалось проверить тип practice_created: ${typeError.message}`)
  if (!eventType?.is_active) return null

  const { data, error } = await supabase
    .from('practice_events')
    .select('type, event_date')
    .eq('user_id', wsUserId)
    .gte('event_date', `${month}-01`)
    .lt('event_date', nextMonthStart(month))
  if (error) throw new Error(`Не удалось загрузить публикации практик: ${error.message}`)

  const rows = data ?? []
  return {
    created: rows.filter((row) => row.type === 'practice_created').length,
    approved: rows.filter((row) => row.type === 'practice_approved').length,
    dates: [...new Set(rows.map((row) => row.event_date as string))].sort((a, b) => b.localeCompare(a)),
  }
}
