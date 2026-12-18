import { beforeEach, describe, expect, it, vi } from 'vitest'

type DbResult = { data?: unknown; error?: { message: string } | null }

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  rpc: vi.fn(),
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}))

// Фейк PostgREST: ответы по очереди на таблицу, update записывается
const db = { queue: new Map<string, DbResult[]>(), updates: [] as unknown[], eqs: [] as unknown[][] }

function respond(table: string, ...results: DbResult[]) {
  db.queue.set(table, [...(db.queue.get(table) ?? []), ...results])
}

function next(table: string) {
  const result = db.queue.get(table)?.shift()
  if (!result) throw new Error(`Нет заготовленного ответа для ${table}`)
  return Promise.resolve({ data: result.data ?? null, error: result.error ?? null })
}

function builder(table: string) {
  const chain: Record<string, unknown> = {}
  chain.select = () => chain
  chain.eq = (...args: unknown[]) => { db.eqs.push(args); return chain }
  chain.update = (value: unknown) => { db.updates.push(value); return chain }
  chain.single = () => next(table)
  chain.maybeSingle = () => next(table)
  chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => next(table).then(resolve, reject)
  return chain
}

vi.mock('@/config/supabase', () => ({
  createSupabaseAdminClient: () => ({ from: (table: string) => builder(table), rpc: mocks.rpc }),
  createSupabaseServerClient: async () => ({ from: (table: string) => builder(table) }),
}))
vi.mock('@/modules/auth', () => ({ getCurrentUser: mocks.user }))
vi.mock('@/modules/shop/queries', () => ({ balanceTag: (id: string) => `balance:${id}` }))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath, revalidateTag: mocks.revalidateTag }))

import { markTourSeenInDb } from '@/modules/onboarding/actions'
import { getPromoBadgeDate } from '@/modules/promo-codes/queries'

const USER = { id: 'auth-1', wsUserId: 'ws-1', email: 'new.hire@enecagroup.com' }

beforeEach(() => {
  db.queue.clear()
  db.updates = []
  db.eqs = []
  vi.resetAllMocks()
  mocks.user.mockResolvedValue(USER)
})

describe('markTourSeenInDb — начисление после онбординга', () => {
  it('записывает тур и пробует начислить по wsUserId', async () => {
    respond('profiles', { data: { onboarding_seen: ['dashboard'] } }, {})
    mocks.rpc.mockResolvedValue({ data: false, error: null })

    await markTourSeenInDb('store')

    expect(db.updates).toEqual([{ onboarding_seen: ['dashboard', 'store'] }])
    expect(mocks.rpc).toHaveBeenCalledWith('fn_grant_onboarding_reward', { p_user_id: 'ws-1' })
    expect(mocks.revalidateTag).not.toHaveBeenCalled()
  })

  it('при начислении обновляет баланс, операции и главную', async () => {
    respond('profiles', { data: { onboarding_seen: [] } }, {})
    mocks.rpc.mockResolvedValue({ data: true, error: null })

    await markTourSeenInDb('help')

    expect(mocks.revalidateTag).toHaveBeenCalledWith('balance:ws-1', 'max')
    expect(mocks.revalidateTag).toHaveBeenCalledWith('transactions:new.hire@enecagroup.com', 'max')
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/')
  })

  it('тур уже записан — не пишет повторно, но пробует начислить', async () => {
    respond('profiles', { data: { onboarding_seen: ['help'] } })
    mocks.rpc.mockResolvedValue({ data: false, error: null })

    await markTourSeenInDb('help')

    expect(db.updates).toEqual([])
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
  })

  it('при подмене пользователя не начисляет', async () => {
    mocks.user.mockResolvedValue({ ...USER, isImpersonating: true })
    respond('profiles', { data: { onboarding_seen: [] } }, {})

    await markTourSeenInDb('help')

    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('ошибка записи тура — не начисляет', async () => {
    respond('profiles', { data: { onboarding_seen: [] } }, { error: { message: 'boom' } })

    await markTourSeenInDb('help')

    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('без сотрудника Worksection не начисляет', async () => {
    mocks.user.mockResolvedValue({ ...USER, wsUserId: null })
    respond('profiles', { data: { onboarding_seen: [] } }, {})

    await markTourSeenInDb('help')

    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('без сессии ничего не делает', async () => {
    mocks.user.mockResolvedValue(null)

    await markTourSeenInDb('help')

    expect(db.updates).toEqual([])
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
})

describe('getPromoBadgeDate — бейдж за промокод или онбординг', () => {
  it('ищет событие по общему ключу', async () => {
    respond('gamification_event_logs', { data: { created_at: '2026-12-17T09:47:35Z' } })

    await expect(getPromoBadgeDate('ws-1')).resolves.toBe('2026-12-17T09:47:35Z')
    expect(db.eqs).toContainEqual(['idempotency_key', 'promo_code_onboarding_ws-1'])
  })

  it('нет события — нет бейджа', async () => {
    respond('gamification_event_logs', { data: null })
    await expect(getPromoBadgeDate('ws-1')).resolves.toBeNull()
  })
})
