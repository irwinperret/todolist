import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { useLookups } from '../lib/useLookups'
import type { TaskScore } from '../lib/types'
import { PRIORITY_COLORS, PRIORITY_FALLBACK, statusPillClass } from '../lib/types'
import { isOverdue, formatTaskAge } from '../lib/calendar'
import { getTaskCardStyle } from '../lib/taskCardStyle'
import { reconcilePostponedTasks } from '../lib/dependencies'
import { formatRichText } from '../components/RichText'
import ProjectChip from '../components/ProjectChip'

const RUTINA_STATUS_ID = 10

export default function Periodicas() {
  const { statuses, priorities, projectName, projectColor, personName } = useLookups()
  const [tasks, setTasks] = useState<TaskScore[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')

  const load = async () => {
    setLoading(true)
    await reconcilePostponedTasks()
    supabase
      .from('task_scores')
      .select('*')
      .eq('status_id', RUTINA_STATUS_ID)
      .eq('archived', false)
      .order('priority_score', { ascending: false })
      .then(({ data }) => {
        setTasks((data as TaskScore[]) ?? [])
        setLoading(false)
      })
  }

  useEffect(() => {
    load()
  }, [])

  const updateStatus = async (taskId: string, newStatusId: number) => {
    await supabase.from('tasks').update({ status_id: newStatusId }).eq('id', taskId)
    load()
  }

  const updatePriority = async (taskId: string, newPriorityId: number) => {
    await supabase.from('tasks').update({ priority_id: newPriorityId }).eq('id', taskId)
    load()
  }

  const filtered = tasks.filter((t) => {
    if (!search) return true
    const s = search.toLowerCase()
    const hay = `${t.title} ${t.subactivity ?? ''} ${t.comment ?? ''} ${projectName(t.project_id)} ${personName(t.responsible_id)}`.toLowerCase()
    return hay.includes(s)
  })

  return (
    <div className="px-4 pt-4 space-y-3">
      <input
        type="text"
        placeholder="Buscar..."
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-base bg-white"
      />

      {loading && <p className="text-gray-400 text-sm py-8 text-center">Cargando...</p>}
      {!loading && filtered.length === 0 && (
        <p className="text-gray-400 text-sm py-8 text-center">Nada periódico por ahora.</p>
      )}

      <div className="space-y-2">
        {filtered.map((t) => {
          const overdue = isOverdue(t.due_date, t.status_id)
          const cardBg = getTaskCardStyle(t)
          return (
          <Link
            key={t.id}
            to={`/task/${t.id}`}
            className={`block border rounded-xl p-3 active:bg-gray-50 ${cardBg}`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-gray-900" dangerouslySetInnerHTML={{ __html: formatRichText(t.title) }} />
                {t.subactivity && <p className="text-sm text-gray-500">{t.subactivity}</p>}
              </div>

              <div
                className="flex items-center gap-1 shrink-0"
                onClick={(e) => { e.preventDefault(); e.stopPropagation() }}
              >
                <select
                  value={t.status_id}
                  onChange={(e) => updateStatus(t.id, Number(e.target.value))}
                  className={`text-xs font-medium rounded-full pl-2 pr-1 py-0.5 border-0 appearance-none ${statusPillClass(t.status_id)}`}
                >
                  {statuses.map((s) => (
                    <option key={s.id} value={s.id}>{s.label}</option>
                  ))}
                </select>
                <select
                  value={t.priority_id}
                  onChange={(e) => updatePriority(t.id, Number(e.target.value))}
                  className={`text-xs font-medium rounded-full pl-2 pr-1 py-0.5 border-0 appearance-none ${PRIORITY_COLORS[t.priority_id] ?? PRIORITY_FALLBACK}`}
                >
                  {priorities.map((p) => (
                    <option key={p.id} value={p.id}>{p.label}</option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex items-center gap-2 mt-2 text-xs text-gray-400 flex-wrap">
              <ProjectChip name={projectName(t.project_id)} color={projectColor(t.project_id)} />
              <span>·</span>
              <span className="text-purple-700 font-medium">{personName(t.responsible_id)}</span>
              {t.rutina_frequency && (
                <>
                  <span>·</span>
                  <span className="text-gray-600 font-medium">{t.rutina_frequency}</span>
                </>
              )}
              {t.due_date && (
                <>
                  <span>·</span>
                  <span className={overdue ? 'text-red-600 font-semibold' : ''}>
                    {overdue ? 'venció el ' : 'vence '}
                    {new Date(t.due_date + 'T00:00:00').toLocaleDateString()}
                  </span>
                </>
              )}
              <span className="ml-auto text-xs text-gray-700" title={formatTaskAge(t.created_at).full}>
                {formatTaskAge(t.created_at).label}
              </span>
            </div>
          </Link>
          )
        })}
      </div>
    </div>
  )
}
