import { Fragment, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { useLookups } from '../lib/useLookups'
import type { Person, TaskScore } from '../lib/types'
import { PRIORITY_COLORS, PRIORITY_FALLBACK, statusPillClass } from '../lib/types'
import { isOverdue, formatTaskAge } from '../lib/calendar'
import DependencyList from '../components/DependencyList'
import { getTaskCardStyle, isUrgentCard } from '../lib/taskCardStyle'
import { formatRichText } from '../components/RichText'
import { getFreedTasks, reconcilePostponedTasks, type FreedTask } from '../lib/dependencies'
import FreedTasksModal from '../components/FreedTasksModal'
import AgendaStrip from '../components/AgendaStrip'
import SuggestionsPanel from '../components/SuggestionsPanel'
import ProjectChip from '../components/ProjectChip'
import MultiSelect from '../components/MultiSelect'
import WhatsappExportModal from '../components/WhatsappExportModal'
import { buildWhatsappText } from '../lib/whatsappExport'
import { useFeedback } from '../lib/FeedbackContext'
import { usePersistedState } from '../lib/usePersistedState'
import { assertOk, useUndo } from '../lib/useUndo'

const REVISAR_STATUS_ID = 4
const LARGO_PLAZO_STATUS_ID = 9
const RUTINA_STATUS_ID = 10

type Bucket = 'activas' | 'none' | 'meDeben' | 'revision' | 'largoPlazo' | 'todo'
type ContactAction = 'call' | 'whatsapp-call' | 'whatsapp-message' | 'email'

// Urgente + Muy importante, then Importante, then everything else.
// Tasks that just came back from being postponed move up within their own
// priority level only (inside each run of equal priority), so the priority
// order itself is never changed.
const bumpReturned = (rows: TaskScore[]): TaskScore[] => {
  const out: TaskScore[] = []
  let i = 0
  while (i < rows.length) {
    let j = i
    while (j < rows.length && rows[j].priority_id === rows[i].priority_id) j++
    const run = rows.slice(i, j)
    out.push(...run.filter((t) => t.returned_from_postponed), ...run.filter((t) => !t.returned_from_postponed))
    i = j
  }
  return out
}

// "Urgente" section = Urgente + Muy importante; everything else goes under "Lo demás".
const urgentGroup = (t: TaskScore) => t.priority_id <= 2

export default function Dashboard() {
  const navigate = useNavigate()
  const { projects, people, statuses, priorities, projectName, projectColor, personById } = useLookups()
  const { notifyError } = useFeedback()
  const { push: pushUndo } = useUndo()
  const [tasks, setTasks] = useState<TaskScore[]>([])
  const [loading, setLoading] = useState(true)
  // The view (tab), search and filters are remembered while the app is open,
  // so after editing a task and coming back you land on the same filtered list.
  const [filtersOpen, setFiltersOpen] = usePersistedState('dash.filtersOpen', false)
  const [bucket, setBucket] = usePersistedState<Bucket>('dash.bucket', 'activas')
  const [search, setSearch] = usePersistedState('dash.search', '')
  const [contactPerson, setContactPerson] = useState<Person | null>(null)
  const [freedTasks, setFreedTasks] = useState<FreedTask[] | null>(null)
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null)

  const [projectFilter, setProjectFilter] = usePersistedState<string[]>('dash.projectFilter', [])
  const [personFilter, setPersonFilter] = usePersistedState<string[]>('dash.personFilter', [])
  const [statusFilter, setStatusFilter] = usePersistedState<string[]>('dash.statusFilter', [])
  const [exportText, setExportText] = useState<string | null>(null)

  const load = async () => {
    setLoading(true)
    await reconcilePostponedTasks()
    const { data, error } = await supabase
      .from('task_scores')
      .select('*')
      .eq('archived', false)
      .neq('status_id', 8) // exclude Completada
      .order('priority_score', { ascending: false })

    if (!error) setTasks(bumpReturned((data as TaskScore[]) ?? []))
    setLoading(false)
  }

  useEffect(() => {
    load()
  }, [])

  const updateStatus = async (taskId: string, newStatusId: number, blockingCount: number) => {
    // Remember everything this change is about to touch so it can be undone:
    // the task's own fields, the linked meeting items' checkboxes, and the
    // prelaciones that completing a task resolves.
    const prevTask = tasks.find((x) => x.id === taskId)
    const [{ data: prevItems }, { data: prevDeps }] = await Promise.all([
      supabase.from('meeting_items').select('id, is_done').eq('task_id', taskId),
      supabase.from('task_dependencies').select('task_id, resolved_at').eq('depends_on_task_id', taskId),
    ])

    const payload: { status_id: number; resolved_at?: string; rutina_frequency?: string | null; returned_from_postponed: null } =
      newStatusId === 8 ? { status_id: 8, resolved_at: new Date().toISOString(), returned_from_postponed: null } : { status_id: newStatusId, returned_from_postponed: null }

    if (newStatusId === RUTINA_STATUS_ID) {
      const freq = window.prompt('¿Cada cuánto tiempo es esta rutina? (ej. Semanal, Mensual, cada 3 meses)')
      payload.rutina_frequency = freq?.trim() || null
    }

    const { error } = await supabase.from('tasks').update(payload).eq('id', taskId)
    if (error) {
      notifyError(error.message)
      return
    }

    // A task shown in the main To Do can also be linked to one or more
    // meeting-minute items. Keep the minute checkbox synchronized with the
    // task's completion state when the status is changed here.
    const { error: meetingItemsError } = await supabase
      .from('meeting_items')
      .update({ is_done: newStatusId === 8 })
      .eq('task_id', taskId)

    if (meetingItemsError) {
      notifyError(meetingItemsError.message)
      return
    }

    // Keep prelaciones in sync too: resolve them when this task is completed,
    // reactivate them if it's reopened.
    if (newStatusId === 8) {
      await supabase
        .from('task_dependencies')
        .update({ resolved_at: new Date().toISOString() })
        .eq('depends_on_task_id', taskId)
        .is('resolved_at', null)
      const freed = blockingCount > 0 ? await getFreedTasks(taskId) : []
      if (freed.length > 0) setFreedTasks(freed)
    } else {
      await supabase.from('task_dependencies').update({ resolved_at: null }).eq('depends_on_task_id', taskId)
    }

    if (prevTask) {
      pushUndo(`Status de "${prevTask.title.slice(0, 24)}"`, async () => {
        assertOk(await supabase.from('tasks').update({
          status_id: prevTask.status_id,
          resolved_at: prevTask.resolved_at,
          rutina_frequency: prevTask.rutina_frequency,
        }).eq('id', taskId))
        for (const it of prevItems ?? []) {
          assertOk(await supabase.from('meeting_items').update({ is_done: it.is_done }).eq('id', it.id))
        }
        for (const d of prevDeps ?? []) {
          assertOk(await supabase.from('task_dependencies').update({ resolved_at: d.resolved_at })
            .eq('task_id', d.task_id).eq('depends_on_task_id', taskId))
        }
        await load()
      })
    }

    load()
  }

  const updatePriority = async (taskId: string, newPriorityId: number) => {
    const prevTask = tasks.find((x) => x.id === taskId)
    const { error } = await supabase.from('tasks').update({ priority_id: newPriorityId }).eq('id', taskId)
    if (error) return notifyError(error.message)
    if (prevTask) {
      pushUndo(`Prioridad de "${prevTask.title.slice(0, 24)}"`, async () => {
        assertOk(await supabase.from('tasks').update({ priority_id: prevTask.priority_id }).eq('id', taskId))
        await load()
      })
    }
    load()
  }

  const toggleBucket = (b: Bucket) => {
    setBucket((current) => (current === b ? 'activas' : b))
  }

  // Me deben always includes status Me deben and Recurrente, plus anything
  // with a due date still in the future, plus anything postponed (Prelada)
  // that hasn't reached its postponed-until date yet. Once that date
  // arrives, reconcilePostponedTasks flips it back to Ejecutar and it falls
  // back to whatever its real status says (usually straight back into IPA).
  const belongsToMeDeben = (t: TaskScore) => {
    if (t.status_id === 3 || t.status_id === 5 || t.status_id === 6) return true
    if (t.due_date) {
      const today = new Date().toISOString().slice(0, 10)
      if (t.due_date > today) return true
    }
    return false
  }

  const filtered = useMemo(() => {
    return tasks.filter((t) => {
      // "Me deben" and "Pendiente Revisión" are separate buckets from your
      // own to-dos: each shown only when its toggle is active, and both
      // hidden from the normal list otherwise.
      if (bucket === 'todo') {
        // no status-based filtering at all, just project/person/status/search below
      } else if (bucket === 'activas') {
        // IPA + Pendiente Revisión + Me deben/Prelada together: everything
        // that is alive, leaving out Largo Plazo, Rutinas and tasks still postponed.
        if (t.status_id === LARGO_PLAZO_STATUS_ID || t.status_id === RUTINA_STATUS_ID) return false
        // Postponed tasks stay out of Activas until their date arrives (then
        // reconcilePostponedTasks returns them to Ejecutar).
        if (t.status_id === 6 && t.postponed_until && t.postponed_until > new Date().toISOString().slice(0, 10)) return false
      } else if (bucket === 'meDeben') {
        if (!belongsToMeDeben(t)) return false
      } else if (bucket === 'revision') {
        if (t.status_id !== REVISAR_STATUS_ID) return false
      } else if (bucket === 'largoPlazo') {
        if (t.status_id !== LARGO_PLAZO_STATUS_ID) return false
      } else {
        if (
          belongsToMeDeben(t) ||
          t.status_id === REVISAR_STATUS_ID ||
          t.status_id === LARGO_PLAZO_STATUS_ID ||
          t.status_id === RUTINA_STATUS_ID
        ) return false
      }

      if (projectFilter.length > 0 && !projectFilter.includes(t.project_id ?? '')) return false
      if (personFilter.length > 0 && !personFilter.includes(t.responsible_id ?? '')) return false
      if (statusFilter.length > 0 && !statusFilter.includes(String(t.status_id))) return false
      if (search) {
        const s = search.toLowerCase()
        const responsibleName = people.find((p) => p.id === t.responsible_id)?.name ?? ''
        const hay = `${t.title} ${t.subactivity ?? ''} ${t.comment ?? ''} ${projectName(t.project_id)} ${responsibleName}`.toLowerCase()
        if (!hay.includes(s)) return false
      }
      return true
    })
  }, [tasks, projectFilter, personFilter, statusFilter, search, bucket, projects, people])

  const isDesktop = () => !/Android|iPhone|iPad|iPod|Windows Phone/i.test(navigator.userAgent)

  const normalizePhone = (phone: string) => phone.replace(/[^\d+]/g, '').replace(/^\+/, '')

  const showDesktopWarning = (message: string) => {
    notifyError(message)
  }

  const handleContactAction = (action: ContactAction) => {
    if (!contactPerson) return

    const phone = contactPerson.phone ? normalizePhone(contactPerson.phone) : ''
    const encodedEmail = contactPerson.email ? encodeURIComponent(contactPerson.email) : ''

    if (action === 'email' && contactPerson.email) {
      window.location.href = `mailto:${encodedEmail}`
      setContactPerson(null)
      return
    }

    if ((action === 'call' || action === 'whatsapp-call' || action === 'whatsapp-message') && !phone) {
      showDesktopWarning('Este responsable no tiene un número de teléfono registrado.')
      return
    }

    if (action === 'call') {
      if (isDesktop()) {
        showDesktopWarning('Las llamadas por línea normal no están disponibles desde la computadora. Usa WhatsApp Desktop para llamar.')
        return
      }
      window.location.href = `tel:+${phone}`
      setContactPerson(null)
      return
    }

    if (action === 'whatsapp-message') {
      window.location.href = `https://wa.me/${phone}`
      setContactPerson(null)
      return
    }

    // WhatsApp calls require the WhatsApp application. On desktop we use
    // the app protocol so the browser does not fall back to a web call.
    if (action === 'whatsapp-call') {
      if (isDesktop()) {
        let appOpened = false
        const handleVisibility = () => { appOpened = true }
        document.addEventListener('visibilitychange', handleVisibility, { once: true })
        window.location.href = `whatsapp://call?phone=${phone}`
        window.setTimeout(() => {
          document.removeEventListener('visibilitychange', handleVisibility)
          if (!appOpened) {
            showDesktopWarning('No se pudo abrir WhatsApp Desktop. Para hacer llamadas desde la computadora debes tener la aplicación de WhatsApp Desktop instalada y configurada.')
          }
        }, 1800)
      } else {
        window.location.href = `whatsapp://call?phone=${phone}`
      }
      setContactPerson(null)
    }
  }

  const VIEW_LABELS: Record<Bucket, string> = {
    activas: 'Activas',
    none: 'IPA',
    revision: 'Pendiente Revisión',
    meDeben: 'Me deben / Prelada',
    largoPlazo: 'Largo Plazo',
    todo: 'Todo',
  }

  // The text mirrors exactly what is on screen: same view (tab), same filters
  // and search, same order.
  const openExport = () => {
    setExportText(
      buildWhatsappText({
        tasks: filtered,
        viewLabel: VIEW_LABELS[bucket],
        search,
      })
    )
  }

  // With exactly one responsable selected (and a phone on file), WhatsApp
  // opens straight to their chat.
  const exportPhone = (() => {
    if (personFilter.length !== 1) return null
    const phone = personById(personFilter[0])?.phone
    return phone ? normalizePhone(phone) : null
  })()

  const emptyMessage =
    bucket === 'meDeben'
      ? 'Nadie te debe nada por ahora.'
      : bucket === 'revision'
      ? 'Nada pendiente de revisión.'
      : bucket === 'largoPlazo'
      ? 'Nada a largo plazo por ahora.'
      : 'Nada por aquí.'

  const urgentCount = filtered.filter(urgentGroup).length
  // Group first (Prioridad alta, then Lo demás); inside each group the existing order is kept.
  const grouped = useMemo(
    () => [...filtered.filter(urgentGroup), ...filtered.filter((t) => !urgentGroup(t))],
    [filtered],
  )

  return (
    <div className="px-4 pt-4 space-y-3">
      <AgendaStrip />

      <SuggestionsPanel />

      <div className="flex items-center gap-2">
        <div className="relative flex-1 min-w-0">
          <input
            type="text"
            placeholder="Buscar..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full border border-gray-300 rounded-lg pl-3 pr-9 py-2 text-base bg-white"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch('')}
              aria-label="Borrar búsqueda"
              className="absolute right-1 top-1/2 -translate-y-1/2 w-7 h-7 flex items-center justify-center rounded-full text-gray-400 text-lg leading-none"
            >
              ×
            </button>
          )}
        </div>
        <button
          onClick={() => setFiltersOpen((v) => !v)}
          className="shrink-0 border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white"
        >
          Filtros{projectFilter.length + personFilter.length + statusFilter.length > 0 ? ` (${projectFilter.length + personFilter.length + statusFilter.length})` : ''} {filtersOpen ? '▲' : '▼'}
        </button>
        <button
          onClick={openExport}
          disabled={filtered.length === 0}
          aria-label="Enviar por WhatsApp"
          title="Enviar por WhatsApp"
          className="shrink-0 border border-green-600 text-green-700 rounded-lg px-3 py-2 text-sm font-medium bg-white disabled:opacity-40"
        >
          <span className="sm:hidden">WhatsApp</span>
          <span className="hidden sm:inline">Enviar por WhatsApp</span>
        </button>
      </div>
      {search.trim() && (
        <p className="text-xs text-gray-500 -mt-1.5 px-1">
          {filtered.length === 1 ? '1 resultado' : `${filtered.length} resultados`}
        </p>
      )}

      <div className="flex gap-1.5">
        <button
          onClick={() => setBucket('activas')}
          className={`flex-1 rounded-lg py-2 px-1 text-xs leading-tight border font-medium ${
            bucket === 'activas'
              ? 'bg-indigo-200 text-indigo-900 border-indigo-400'
              : 'bg-white text-indigo-800 border-indigo-300'
          }`}
        >
          Activas
        </button>
        <button
          onClick={() => setBucket('none')}
          className={`flex-1 rounded-lg py-2 px-1 text-xs leading-tight border font-medium ${
            bucket === 'none'
              ? 'bg-gray-900 text-white border-gray-900'
              : 'bg-white text-gray-700 border-gray-300'
          }`}
        >
          IPA
        </button>
        <button
          onClick={() => toggleBucket('revision')}
          className={`flex-1 rounded-lg py-2 px-1 text-xs leading-tight border font-medium ${
            bucket === 'revision'
              ? 'bg-[#dbe7f0] text-blue-900 border-[#c3d8e6]'
              : 'bg-white text-blue-800 border-gray-300'
          }`}
        >
          Pendiente Revisión
        </button>
        <button
          onClick={() => toggleBucket('meDeben')}
          className={`flex-1 rounded-lg py-2 px-1 text-xs leading-tight border font-medium ${
            bucket === 'meDeben'
              ? 'bg-[#e8ddd3] text-red-900 border-[#d8c7b5]'
              : 'bg-white text-red-800 border-gray-300'
          }`}
        >
          Me deben/ Prelada
        </button>
        <button
          onClick={() => toggleBucket('largoPlazo')}
          className={`flex-1 rounded-lg py-2 px-1 text-xs leading-tight border font-medium ${
            bucket === 'largoPlazo'
              ? 'bg-gray-300 text-gray-700 border-gray-400'
              : 'bg-white text-gray-500 border-gray-300'
          }`}
        >
          Largo Plazo
        </button>
        <button
          onClick={() => toggleBucket('todo')}
          className={`flex-1 rounded-lg py-2 px-1 text-xs leading-tight border font-medium ${
            bucket === 'todo'
              ? 'bg-green-100 text-green-800 border-green-300'
              : 'bg-white text-green-700 border-gray-300'
          }`}
        >
          Todo
        </button>
      </div>

      {filtersOpen && (
        <div className="bg-white border border-gray-200 rounded-lg p-3 space-y-2">
          <MultiSelect
            allLabel="Todos los proyectos"
            options={projects.map((p) => ({ value: p.id, label: p.name }))}
            selected={projectFilter}
            onChange={setProjectFilter}
          />
          <MultiSelect
            allLabel="Todos los responsables"
            options={people.map((p) => ({ value: p.id, label: p.name }))}
            selected={personFilter}
            onChange={setPersonFilter}
          />
          <MultiSelect
            allLabel="Todos los status"
            options={statuses.map((x) => ({ value: String(x.id), label: x.label }))}
            selected={statusFilter}
            onChange={setStatusFilter}
          />
        </div>
      )}

      {loading && <p className="text-gray-400 text-sm py-8 text-center">Cargando...</p>}
      {!loading && filtered.length === 0 && (
        <p className="text-gray-400 text-sm py-8 text-center">{emptyMessage}</p>
      )}

      <div className="space-y-2">
        {grouped.map((t, idx) => {
          const showHeading = urgentCount > 0 && (idx === 0 || urgentGroup(t) !== urgentGroup(grouped[idx - 1]))
          const person = personById(t.responsible_id)
          const indirectPerson = personById(t.indirect_id)
          const hasContact = Boolean(person?.email || person?.phone)
          const isExpanded = expandedTaskId === t.id
          const overdue = isOverdue(t.due_date, t.status_id)
          const cardBg = getTaskCardStyle(t)
          const urgent = isUrgentCard(t)
          const dimText = urgent ? 'text-gray-700' : 'text-gray-400'

          return (
            <Fragment key={t.id}>
            {showHeading && (
              <p className={`text-[11px] font-medium uppercase tracking-wide text-gray-400 px-1 ${idx > 0 ? 'pt-3' : ''}`}>
                {urgentGroup(t) ? `Prioridad alta · ${urgentCount}` : `Lo demás · ${filtered.length - urgentCount}`}
              </p>
            )}
            <div
              onClick={() => {
                if (isExpanded) navigate(`/task/${t.id}`)
                else setExpandedTaskId(t.id)
              }}
              className={`block border rounded-xl p-3 active:bg-gray-50 cursor-pointer ${cardBg}`}
            >
              <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-1 sm:gap-2">
                <div className="min-w-0">
                  {urgent && (
                    <span className="inline-block mb-1 text-[11px] font-bold tracking-wide rounded-full bg-red-600 text-white px-2 py-0.5">
                      🔥 URGENTE
                    </span>
                  )}
                  <p className={urgent ? 'text-gray-900 font-bold' : 'text-gray-900'} dangerouslySetInnerHTML={{ __html: formatRichText(t.title) }} />
                  {t.subactivity && (
                    <p className={`text-sm ${urgent ? 'text-gray-800' : 'text-gray-500'}`}>{t.subactivity}</p>
                  )}
                  {t.returned_from_postponed && (
                    <span className="inline-block mt-1 text-[11px] font-medium rounded-full bg-amber-100 text-amber-800 border border-amber-300 px-2 py-0.5">
                      ⏰ Volvió de pospuesta{t.returned_from_postponed < new Date().toISOString().slice(0, 10)
                        ? ` el ${new Date(t.returned_from_postponed + 'T00:00:00').toLocaleDateString('es', { day: 'numeric', month: 'short' })}`
                        : ' hoy'}
                    </span>
                  )}
                </div>

                <div
                  className="flex items-center gap-1 shrink-0 justify-end"
                  onClick={(e) => { e.preventDefault(); e.stopPropagation() }}
                >
                  <select
                    value={t.status_id}
                    onChange={(e) => updateStatus(t.id, Number(e.target.value), t.blocking_count)}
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

              <div className={`flex items-center gap-2 mt-2 text-xs ${urgent ? 'text-gray-800' : 'text-gray-400'} flex-wrap`}>
                <ProjectChip name={projectName(t.project_id)} color={projectColor(t.project_id)} />
                <span>·</span>
                {hasContact ? (
                  <button
                    type="button"
                    className="text-purple-700 font-medium underline underline-offset-2 hover:text-purple-900"
                    onClick={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      setContactPerson(person)
                    }}
                  >
                    {person?.name}
                  </button>
                ) : (
                  <span className="text-purple-700 font-medium">{person?.name ?? '—'}</span>
                )}
                {t.due_date && (
                  <>
                    <span>·</span>
                    <span className={overdue ? (urgent ? 'text-red-900 font-bold' : 'text-red-600 font-semibold') : ''}>
                      {overdue ? 'venció el ' : 'vence '}
                      {new Date(t.due_date + 'T00:00:00').toLocaleDateString()}
                    </span>
                  </>
                )}
                {t.pending_dependency_count > 0 && (
                  <DependencyList taskId={t.id} direction="blockedBy" count={t.pending_dependency_count} urgent={urgent} personName={(pid) => personById(pid)?.name ?? '—'} />
                )}
                {t.blocking_count > 0 && (
                  <DependencyList taskId={t.id} direction="blocks" count={t.blocking_count} urgent={urgent} personName={(pid) => personById(pid)?.name ?? '—'} />
                )}
                <span className="ml-auto text-xs text-gray-700" title={formatTaskAge(t.created_at).full}>
                  {formatTaskAge(t.created_at).label}
                </span>
              </div>

              {t.comment && !isExpanded && (
                <p
                  className={`mt-1.5 text-xs line-clamp-2 break-words ${t.status_id === 8 ? 'text-gray-400' : 'text-gray-600'}`}
                  dangerouslySetInnerHTML={{ __html: formatRichText(t.comment) }}
                />
              )}

              {isExpanded && (
                <div className="mt-3 pt-3 border-t border-gray-100 space-y-2 text-sm">
                  {person && (
                    <p>
                      <span className={dimText}>Subcontratista/responsable: </span>
                      <span className="text-gray-800">{person.name}{person.role ? ` (${person.role})` : ''}</span>
                    </p>
                  )}
                  {indirectPerson && (
                    <p>
                      <span className={dimText}>Involucrado: </span>
                      <span className="text-gray-800">{indirectPerson.name}</span>
                    </p>
                  )}
                  {t.discipline && (
                    <p><span className={dimText}>Disciplina: </span><span className="text-gray-800">{t.discipline}</span></p>
                  )}
                  {t.location && (
                    <p><span className={dimText}>Ubicación: </span><span className="text-gray-800">{t.location}</span></p>
                  )}
                  {t.comment && (
                    <div>
                      <p className={dimText}>Notas:</p>
                      <p className="text-gray-800" dangerouslySetInnerHTML={{ __html: formatRichText(t.comment) }} />
                    </div>
                  )}
                  {t.resolution_notes && (
                    <div>
                      <p className={dimText}>Resolución:</p>
                      <p className="text-gray-800" dangerouslySetInnerHTML={{ __html: formatRichText(t.resolution_notes) }} />
                    </div>
                  )}
                  {!person && !indirectPerson && !t.discipline && !t.location && !t.comment && !t.resolution_notes && (
                    <p className={`${dimText} italic`}>Sin más detalle agregado.</p>
                  )}
                  <p className={`text-xs ${urgent ? 'text-gray-700' : 'text-gray-300'} pt-1`}>Toca de nuevo para editar</p>
                </div>
              )}
            </div>
            </Fragment>
          )
        })}
      </div>

      {contactPerson && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-4"
          onClick={() => setContactPerson(null)}
        >
          <div
            className="w-full max-w-sm bg-white rounded-2xl shadow-xl p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div>
                <h2 className="font-semibold text-gray-900">Contactar a {contactPerson.name}</h2>
                <p className="text-xs text-gray-500 mt-0.5">
                  {contactPerson.phone || contactPerson.email || 'Sin datos de contacto'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setContactPerson(null)}
                className="text-gray-400 text-xl px-2"
                aria-label="Cerrar"
              >
                ×
              </button>
            </div>

            {contactPerson.phone && (
              <>
                <p className="text-xs font-medium text-gray-500 uppercase tracking-wide">Llamar</p>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => handleContactAction('call')}
                    className="rounded-lg border border-gray-300 px-3 py-2.5 text-sm font-medium bg-white"
                  >
                    ☎️ Línea normal
                  </button>
                  <button
                    type="button"
                    onClick={() => handleContactAction('whatsapp-call')}
                    className="rounded-lg border border-gray-300 px-3 py-2.5 text-sm font-medium bg-white"
                  >
                    📞 WhatsApp
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => handleContactAction('whatsapp-message')}
                  className="w-full rounded-lg px-3 py-2.5 text-sm font-medium bg-gray-900 text-white"
                >
                  💬 Mensaje por WhatsApp
                </button>
              </>
            )}

            {contactPerson.email && (
              <button
                type="button"
                onClick={() => handleContactAction('email')}
                className="w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm font-medium bg-white"
              >
                ✉️ Enviar email
              </button>
            )}
          </div>
        </div>
      )}

      {freedTasks && <FreedTasksModal tasks={freedTasks} onClose={() => setFreedTasks(null)} />}

      {exportText !== null && (
        <WhatsappExportModal initialText={exportText} phone={exportPhone} onClose={() => setExportText(null)} />
      )}
    </div>
  )
}
