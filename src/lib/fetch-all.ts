// Постраничное чтение с устойчивой сортировкой по уникальному ключу.
type Rangeable<T> = {
  range: (a: number, b: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
}
export async function fetchAll<T>(build: () => Rangeable<T>, pageSize = 1000): Promise<T[]> {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new RangeError('Некорректный размер страницы')
  const rows: T[] = []
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await build().range(from, from + pageSize - 1)
    if (error) throw new Error(error.message)
    if (!data?.length) break
    rows.push(...data)
    if (data.length < pageSize) break
  }
  return rows
}
