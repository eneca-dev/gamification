export interface PracticeActivity {
  created: number
  approved: number
  /** Минские даты публикаций, от новых к старым */
  dates: string[]
}
