export default function AdminPromoCodesLoading() {
  return (
    <div className="space-y-5">
      <div className="rounded-2xl p-5 bg-[var(--apex-surface)] border border-[var(--apex-border)]">
        <div className="h-5 w-44 rounded bg-[#E5E7EB] animate-pulse" />
        <div className="h-3 w-96 max-w-full rounded bg-[#E5E7EB] animate-pulse mt-2" />
        <div className="h-9 w-full max-w-xl rounded-lg bg-[#E5E7EB] animate-pulse mt-3" />
      </div>
      <div className="rounded-2xl p-5 bg-[var(--apex-surface)] border border-[var(--apex-border)]">
        <div className="h-5 w-40 rounded bg-[#E5E7EB] animate-pulse mb-4" />
        <div className="space-y-3">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="flex gap-4">
              <div className="h-4 w-40 rounded bg-[#E5E7EB] animate-pulse" />
              <div className="h-4 w-24 rounded bg-[#E5E7EB] animate-pulse" />
              <div className="h-4 w-20 rounded bg-[#E5E7EB] animate-pulse" />
              <div className="h-4 w-32 rounded bg-[#E5E7EB] animate-pulse" />
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
