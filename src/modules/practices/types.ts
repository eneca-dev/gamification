export interface PracticeActivity {
  created: number
  approved: number
  /** Хотя бы раз одобрял чужую карточку — только таким показываем одобрения */
  canApprove: boolean
  /** Минские даты публикаций, от новых к старым */
  dates: string[]
}
