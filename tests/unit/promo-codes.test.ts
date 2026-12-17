import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type DbResult = { data?: unknown; error?: { code?: string; message: string } | null }
type Call = { table: string; op: string; args: unknown[] }

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  admin: vi.fn(),
  rpc: vi.fn(),
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}))

// Фейк PostgREST: на каждую таблицу — очередь ответов, все вызовы цепочки записываются
const db = { queue: new Map<string, DbResult[]>(), calls: [] as Call[] }

function respond(table: string, ...results: DbResult[]) {
  db.queue.set(table, [...(db.queue.get(table) ?? []), ...results])
}

function next(table: string): Promise<{ data: unknown; error: unknown }> {
  const result = db.queue.get(table)?.shift()
  if (!result) throw new Error(`Нет заготовленного ответа для ${table}`)
  return Promise.resolve({ data: result.data ?? null, error: result.error ?? null })
}

function builder(table: string) {
  const chain: Record<string, unknown> = {}
  for (const op of ['select', 'eq', 'is', 'not', 'in', 'order', 'insert', 'update']) {
    chain[op] = (...args: unknown[]) => {
      db.calls.push({ table, op, args })
      return chain
    }
  }
  chain.maybeSingle = () => next(table)
  chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => next(table).then(resolve, reject)
  return chain
}

function callsOf(table: string, op: string): unknown[][] {
  return db.calls.filter((c) => c.table === table && c.op === op).map((c) => c.args)
}

vi.mock('@/config/supabase', () => ({
  createSupabaseAdminClient: () => ({ from: (table: string) => builder(table), rpc: mocks.rpc }),
}))
vi.mock('@/modules/auth', () => ({ getCurrentUser: mocks.user }))
vi.mock('@/modules/admin/checkIsAdmin', () => ({ checkIsAdmin: mocks.admin }))
vi.mock('@/modules/shop/queries', () => ({ balanceTag: (id: string) => `balance:${id}` }))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath, revalidateTag: mocks.revalidateTag }))

import { issuePromoCode, redeemPromoCode, reissuePromoCode } from '@/modules/promo-codes/actions'
import { getPromoCodesForAdmin, getPromoCodeStatus } from '@/modules/promo-codes/queries'

const NOW = new Date('2026-12-17T12:00:00Z')
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString()
const CODE_FORMAT = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/
const DUPLICATE_EMAIL = { code: '23505', message: 'duplicate key value violates unique constraint "promo_codes_email_key"' }
const DUPLICATE_CODE = { code: '23505', message: 'duplicate key value violates unique constraint "promo_codes_code_key"' }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  db.queue.clear()
  db.calls = []
  vi.resetAllMocks()
  mocks.user.mockResolvedValue({ wsUserId: 'ws-1', email: 'new.hire@enecagroup.com' })
  mocks.admin.mockResolvedValue(true)
})

afterEach(() => {
  vi.useRealTimers()
  expect(db.queue.size === 0 || [...db.queue.values()].every((q) => q.length === 0)).toBe(true)
})

describe('redeemPromoCode — активация сотрудником', () => {
  it('отклоняет пустой ввод, не обращаясь к базе', async () => {
    expect(await redeemPromoCode({ code: '   ' })).toEqual({ success: false, error: 'Неверный промокод' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('отклоняет пользователя без связи с Worksection', async () => {
    mocks.user.mockResolvedValue({ wsUserId: null })
    expect(await redeemPromoCode({ code: 'ABCD2345' })).toMatchObject({ success: false })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('запрещает активацию при подмене пользователя', async () => {
    mocks.user.mockResolvedValue({ wsUserId: 'ws-1', email: 'new.hire@enecagroup.com', isImpersonating: true })
    expect(await redeemPromoCode({ code: 'ABCD2345' })).toMatchObject({ success: false })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it.each([
    'Неверный промокод',
    'Этот промокод выдан другому сотруднику',
    'Срок активации кода истёк',
    'Промокод уже был активирован',
  ])('показывает пользователю ошибку базы «%s» как есть и ничего не ревалидирует', async (message) => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message } })
    expect(await redeemPromoCode({ code: 'ABCD2345' })).toEqual({ success: false, error: message })
    expect(mocks.revalidateTag).not.toHaveBeenCalled()
  })

  it('прячет технические ошибки базы за общим текстом', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'connection reset by peer' } })
    expect(await redeemPromoCode({ code: 'ABCD2345' })).toEqual({ success: false, error: 'Не удалось активировать промокод' })
  })

  it('передаёт в базу id текущего пользователя, а не что-то из ввода, и обновляет баланс и операции', async () => {
    mocks.rpc.mockResolvedValue({ data: { coins: 50, redeemed_at: NOW.toISOString() }, error: null })
    const result = await redeemPromoCode({ code: ' abcd-2345 ' })

    expect(result).toEqual({ success: true, data: { coins: 50, redeemed_at: NOW.toISOString() } })
    expect(mocks.rpc).toHaveBeenCalledWith('redeem_promo_code', { p_user_id: 'ws-1', p_code: 'abcd-2345' })
    expect(mocks.revalidateTag).toHaveBeenCalledWith('balance:ws-1', 'max')
    expect(mocks.revalidateTag).toHaveBeenCalledWith('transactions:new.hire@enecagroup.com', 'max')
  })
})

describe('issuePromoCode — выпуск кода в админке', () => {
  it('запрещён не-админам, база не трогается', async () => {
    mocks.admin.mockResolvedValue(false)
    expect(await issuePromoCode({ email: 'a@enecagroup.com' })).toEqual({ success: false, error: 'Доступ запрещён' })
    expect(db.calls).toHaveLength(0)
  })

  it('отклоняет некорректную почту', async () => {
    expect(await issuePromoCode({ email: 'не почта' })).toEqual({ success: false, error: 'Введите корректную почту' })
    expect(db.calls).toHaveLength(0)
  })

  it('выпускает код на будущего сотрудника, которого ещё нет в системе, и нормализует почту', async () => {
    respond('ws_users', { data: null })
    respond('promo_codes', { error: null })

    const result = await issuePromoCode({ email: '  New.Hire@EnecaGroup.com ' })

    expect(result.success).toBe(true)
    const [[row]] = callsOf('promo_codes', 'insert') as [[{ email: string; code: string; issued_by: string }]]
    expect(row.email).toBe('new.hire@enecagroup.com')
    expect(row.code).toMatch(CODE_FORMAT)
    expect(row.issued_by).toBe('ws-1')
    expect(result).toEqual({ success: true, data: { code: row.code } })
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/admin/promo-codes')
  })

  it('выпускает код сотруднику, которого синхронизация добавила 13 дней назад', async () => {
    respond('ws_users', { data: { created_at: daysAgo(13) } })
    respond('promo_codes', { error: null })
    expect((await issuePromoCode({ email: 'a@enecagroup.com' })).success).toBe(true)
    expect(callsOf('ws_users', 'select')).toEqual([['created_at']])
  })

  it('не выпускает код, если сотрудник появился в системе больше 14 дней назад', async () => {
    respond('ws_users', { data: { created_at: daysAgo(15) } })

    const result = await issuePromoCode({ email: 'a@enecagroup.com' })

    expect(result).toMatchObject({ success: false })
    expect(result.success === false && result.error).toContain('больше 14 дней')
    expect(callsOf('promo_codes', 'insert')).toHaveLength(0)
  })

  it('не выпускает код, если не удалось проверить сотрудника', async () => {
    respond('ws_users', { error: { message: 'timeout' } })
    expect(await issuePromoCode({ email: 'a@enecagroup.com' })).toMatchObject({ success: false })
    expect(callsOf('promo_codes', 'insert')).toHaveLength(0)
  })

  it('не выпускает второй код на ту же почту', async () => {
    respond('ws_users', { data: null })
    respond('promo_codes', { error: DUPLICATE_EMAIL })
    expect(await issuePromoCode({ email: 'a@enecagroup.com' })).toEqual({ success: false, error: 'Для этой почты код уже выпущен' })
    expect(callsOf('promo_codes', 'insert')).toHaveLength(1)
  })

  it('при совпадении сгенерированного кода с существующим генерирует новый', async () => {
    respond('ws_users', { data: null })
    respond('promo_codes', { error: DUPLICATE_CODE }, { error: null })

    const result = await issuePromoCode({ email: 'a@enecagroup.com' })

    const inserts = callsOf('promo_codes', 'insert') as [{ code: string }][]
    expect(inserts).toHaveLength(2)
    expect(result).toEqual({ success: true, data: { code: inserts[1][0].code } })
  })

  it('сдаётся после пяти совпадений подряд, а не крутится бесконечно', async () => {
    respond('ws_users', { data: null })
    respond('promo_codes', ...Array.from({ length: 5 }, () => ({ error: DUPLICATE_CODE })))
    expect(await issuePromoCode({ email: 'a@enecagroup.com' })).toMatchObject({ success: false })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('генерирует разные коды без путаемых символов', async () => {
    const codes = new Set<string>()
    for (let i = 0; i < 50; i++) {
      respond('ws_users', { data: null })
      respond('promo_codes', { error: null })
      const result = await issuePromoCode({ email: `u${i}@enecagroup.com` })
      if (result.success) codes.add(result.data.code)
    }
    expect(codes.size).toBe(50)
    for (const code of codes) expect(code).toMatch(CODE_FORMAT)
  })
})

describe('reissuePromoCode — перевыпуск', () => {
  const ID = '6f1c2b4e-8d3a-4c5b-9e7f-0a1b2c3d4e5f'

  it('запрещён не-админам', async () => {
    mocks.admin.mockResolvedValue(false)
    expect(await reissuePromoCode({ id: ID })).toEqual({ success: false, error: 'Доступ запрещён' })
    expect(db.calls).toHaveLength(0)
  })

  it('отклоняет id не в формате uuid', async () => {
    expect(await reissuePromoCode({ id: '1; drop table' })).toMatchObject({ success: false })
    expect(db.calls).toHaveLength(0)
  })

  it('меняет код только у неактивированной строки', async () => {
    respond('promo_codes', { data: [{ id: ID }] })

    const result = await reissuePromoCode({ id: ID })

    const [[patch]] = callsOf('promo_codes', 'update') as [[{ code: string; reissued_at: string }]]
    expect(patch.code).toMatch(CODE_FORMAT)
    expect(patch.reissued_at).toBe(NOW.toISOString())
    expect(callsOf('promo_codes', 'is')).toEqual([['redeemed_at', null]])
    expect(result).toEqual({ success: true, data: { code: patch.code } })
  })

  it('сообщает, что код уже активирован, если обновлять нечего', async () => {
    respond('promo_codes', { data: [] })
    expect(await reissuePromoCode({ id: ID })).toEqual({ success: false, error: 'Код уже активирован или удалён' })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})

describe('getPromoCodeStatus — кому показывается плашка на главной', () => {
  const MINUTE = 60_000
  const createdAgo = (ms: number) => new Date(NOW.getTime() - ms).toISOString()

  // Сотрудник найден, дата создания — момент первой синхронизации из Worksection
  function employee(createdAt: unknown) {
    respond('ws_users', { data: { email: 'New.Hire@enecagroup.com', created_at: createdAt } })
  }

  function notRedeemed(coins = 50) {
    respond('promo_codes', { data: null })
    respond('gamification_event_types', { data: { coins } })
  }

  it.each([
    ['только что добавлен', 0],
    ['добавлен 1 день назад', 1 * 86_400_000],
    ['добавлен 13 дней 23 часа назад', 14 * 86_400_000 - 60 * MINUTE],
    ['ровно 14 дней назад (граница включительно, как в SQL)', 14 * 86_400_000],
  ])('показывает: %s', async (_, ago) => {
    employee(createdAgo(ago))
    notRedeemed()
    expect(await getPromoCodeStatus('ws-1')).toEqual({ rewardCoins: 50 })
  })

  it.each([
    ['14 дней и 1 минута', 14 * 86_400_000 + MINUTE],
    ['15 дней', 15 * 86_400_000],
    ['год', 365 * 86_400_000],
  ])('не показывает, если сотрудник появился в системе %s назад', async (_, ago) => {
    employee(createdAgo(ago))
    expect(await getPromoCodeStatus('ws-1')).toBeNull()
    expect(db.calls.some((c) => c.table === 'promo_codes')).toBe(false)
  })

  it('решает только по дате создания в ws_users — не по первому входу и не по synced_at', async () => {
    employee(daysAgo(300))
    expect(await getPromoCodeStatus('ws-1')).toBeNull()

    expect(callsOf('ws_users', 'select')).toEqual([['email, created_at']])
    expect(callsOf('ws_users', 'eq')).toEqual([['id', 'ws-1']])
    expect(db.calls.some((c) => c.table === 'profiles')).toBe(false)
  })

  it.each([
    ['дата создания отсутствует', null],
    ['дата создания не строка', 12345],
    ['дата создания некорректна', 'not-a-date'],
  ])('не показывает, если %s', async (_, createdAt) => {
    employee(createdAt)
    expect(await getPromoCodeStatus('ws-1')).toBeNull()
  })

  it('не показывает, если сотрудник не найден или база вернула ошибку', async () => {
    respond('ws_users', { data: null })
    expect(await getPromoCodeStatus('ws-1')).toBeNull()

    respond('ws_users', { error: { message: 'timeout' } })
    expect(await getPromoCodeStatus('ws-1')).toBeNull()
  })

  it('не показывает после активации кода', async () => {
    employee(daysAgo(3))
    respond('promo_codes', { data: { id: 'p1' } })
    respond('gamification_event_types', { data: { coins: 50 } })

    expect(await getPromoCodeStatus('ws-1')).toBeNull()
    expect(callsOf('promo_codes', 'eq')).toEqual([['email', 'new.hire@enecagroup.com']])
    expect(callsOf('promo_codes', 'not')).toEqual([['redeemed_at', 'is', null]])
  })

  it('не показывает, если проверка активации упала (закрыто при ошибке)', async () => {
    employee(daysAgo(3))
    respond('promo_codes', { error: { message: 'timeout' } })
    respond('gamification_event_types', { data: { coins: 50 } })
    expect(await getPromoCodeStatus('ws-1')).toBeNull()
  })

  it('не показывает, если начисление отключено в «Событиях», и берёт сумму оттуда', async () => {
    employee(daysAgo(3))
    respond('promo_codes', { data: null })
    respond('gamification_event_types', { data: null })
    expect(await getPromoCodeStatus('ws-1')).toBeNull()

    employee(daysAgo(3))
    notRedeemed(75)
    expect(await getPromoCodeStatus('ws-1')).toEqual({ rewardCoins: 75 })
  })
})

describe('getPromoCodesForAdmin — статусы в списке', () => {
  it('считает статус от даты создания сотрудника и подставляет ФИО', async () => {
    respond('promo_codes', {
      data: [
        { id: '1', email: 'waiting@enecagroup.com', code: 'AAAA2222', issued_at: daysAgo(1), reissued_at: null, redeemed_at: null },
        { id: '2', email: 'active@enecagroup.com', code: 'BBBB2222', issued_at: daysAgo(5), reissued_at: daysAgo(1), redeemed_at: null },
        { id: '3', email: 'expired@enecagroup.com', code: 'CCCC2222', issued_at: daysAgo(20), reissued_at: null, redeemed_at: null },
        { id: '4', email: 'done@enecagroup.com', code: 'DDDD2222', issued_at: daysAgo(9), reissued_at: null, redeemed_at: daysAgo(2) },
      ],
    })
    respond('ws_users', {
      data: [
        { email: 'Active@enecagroup.com', first_name: 'Анна', last_name: 'Иванова', created_at: daysAgo(4) },
        { email: 'expired@enecagroup.com', first_name: 'Пётр', last_name: 'Петров', created_at: daysAgo(18) },
        { email: 'done@enecagroup.com', first_name: 'Олег', last_name: 'Сидоров', created_at: daysAgo(6) },
      ],
    })

    const rows = await getPromoCodesForAdmin()

    expect(rows.map((r) => [r.email, r.userName, r.state])).toEqual([
      ['waiting@enecagroup.com', null, { kind: 'waiting' }],
      ['active@enecagroup.com', 'Иванова Анна', { kind: 'active', deadline: daysAgo(4 - 14) }],
      ['expired@enecagroup.com', 'Петров Пётр', { kind: 'expired', deadline: daysAgo(18 - 14) }],
      ['done@enecagroup.com', 'Сидоров Олег', { kind: 'redeemed', redeemedAt: daysAgo(2) }],
    ])
    expect(rows[1].reissuedAt).toBe(daysAgo(1))
    expect(db.calls.some((c) => c.table === 'profiles')).toBe(false)
  })

  it('возвращает пустой список без лишних запросов', async () => {
    respond('promo_codes', { data: [] })
    expect(await getPromoCodesForAdmin()).toEqual([])
    expect(db.calls.some((c) => c.table === 'ws_users')).toBe(false)
  })
})
