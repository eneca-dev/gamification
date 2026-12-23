/** Первый день следующего месяца для 'YYYY-MM' — верхняя граница (исключительно) выборки за месяц */
export function nextMonthStart(month: string): string {
  const [year, monthNumber] = month.split('-').map(Number)
  return new Date(Date.UTC(year, monthNumber, 1)).toISOString().slice(0, 10)
}
