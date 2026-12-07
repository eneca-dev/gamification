import { createSupabaseAdminClient } from '@/config/supabase'
import { cached, CACHE_5M } from '@/lib/server-cache'
import { getHolidays, getWorkdays } from '@/modules/streak-panel'

import type { Alarm } from './types'

const minskDateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Minsk' })

async function getPreviousWorkday(today: string): Promise<string> {
  const date = new Date(`${today}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() - 1)

  // Read a week at a time to handle long holidays while sharing the calendar cache.
  for (;;) {
    const weekStart = new Date(date)
    weekStart.setUTCDate(weekStart.getUTCDate() - 6)
    const start = weekStart.toISOString().slice(0, 10)
    const end = date.toISOString().slice(0, 10)
    const [holidays, workdays] = await Promise.all([getHolidays(start, end), getWorkdays(start, end)])

    for (; date >= weekStart; date.setUTCDate(date.getUTCDate() - 1)) {
      const day = date.toISOString().slice(0, 10)
      const dow = date.getUTCDay()
      const isWeekend = dow === 0 || dow === 6
      // Match the nightly WS calculation, including both types of calendar override.
      if (isWeekend ? workdays.has(day) : !holidays.has(day)) return day
    }
  }
}

async function _getActiveAlarms(userId: string, alarmDate: string): Promise<Alarm[]> {
  const supabase = createSupabaseAdminClient()

  const { data, error } = await supabase
    .from('alarms')
    .select('*')
    .eq('user_id', userId)
    .eq('alarm_date', alarmDate)
    .order('is_resolved', { ascending: true })
    .order('severity', { ascending: true })
    .order('created_at', { ascending: false })

  if (error) throw new Error(error.message)
  return (data ?? []) as Alarm[]
}

export async function getActiveAlarms(userId: string): Promise<Alarm[]> {
  const alarmDate = await getPreviousWorkday(minskDateFormat.format(new Date()))
  return cached(_getActiveAlarms, ['alarms', userId, alarmDate], {
    tags: [`alarms:${userId}`], revalidate: CACHE_5M,
  })(userId, alarmDate)
}

export async function getAllAlarms(userId: string): Promise<Alarm[]> {
  const supabase = createSupabaseAdminClient()

  const { data, error } = await supabase
    .from('alarms')
    .select('*')
    .eq('user_id', userId)
    .order('alarm_date', { ascending: false })
    .order('is_resolved', { ascending: true })
    .order('severity', { ascending: true })
    .limit(100)

  if (error) throw new Error(error.message)

  return (data ?? []) as Alarm[]
}
