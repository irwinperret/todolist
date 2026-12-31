import { PRIORITY_COLORS, PRIORITY_FALLBACK } from '../lib/types'

export default function PriorityBadge({ id, label }: { id: number; label: string }) {
  const color = PRIORITY_COLORS[id] ?? PRIORITY_FALLBACK
  return (
    <span className={`inline-flex items-center gap-1 text-xs rounded-full px-2 py-0.5 ${color}`}>
      {label}
    </span>
  )
}
