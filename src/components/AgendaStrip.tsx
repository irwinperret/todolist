import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { googleCalendarDayUrl } from '../lib/calendar'

type AgendaEvent = {
  title: string
  start: string
  end: string
  allDay: boolean
  location: string | null
  calendar: string | null
}

type ApiResult = { configured: boolean; failed?: number; events: AgendaEvent[] }

type Postponed = { id: string; title: string; postponed_until: string }

const DAYS = 3 // today + the next 2 days

const dayKey = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

const timeLabel = (iso: string) =>
  new Date(iso).toLocaleTimeString('es', { hour: 'numeric', minute: '2-digit' })

function readCollapsed(): boolean {
  try { return localStorage.getItem('agendaCollapsed') === '1' } catch { return false }
}

export default function AgendaStrip() {
  const [data, setData] = useState<ApiResult | null>(null)
  const [error, setError] = useState(false)
  const [collapsed, setCollapsed] = useState(readCollapsed)
  const [postponed, setPostponed] = useState<Postponed[]>([])
  const [showAll, setShowAll] = useState(false)

  const loadPostponed = useCallback(async () => {
    const { data: rows } = await supabase
      .from('task_scores')
      .select('id, title, postponed_until')
      .eq('status_id', 6)
      .not('postponed_until', 'is', null)
      .order('postponed_until', { ascending: true })
    if (rows) setPostponed(rows as Postponed[])
  }, [])

  const load = useCallback(async () => {
    loadPostponed()
    try {
      const { data: sessionData } = await supabase.auth.getSession()
      const token = sessionData.session?.access_token
      if (!token) return
      const from = new Date()
      from.setHours(0, 0, 0, 0)
      const to = new Date(from)
      to.setDate(to.getDate() + DAYS)
      const res = await fetch(`/api/calendar?from=${from.toISOString()}&to=${to.toISOString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      if (!res.ok) throw new Error(String(res.status))
      setData((await res.json()) as ApiResult)
      setError(false)
    } catch {
      setError(true)
    }
  }, [loadPostponed])

  useEffect(() => {
    load()
    const onVisible = () => { if (document.visibilityState === 'visible') load() }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [load])

  const toggle = () => {
    const next = !collapsed
    setCollapsed(next)
    try { localStorage.setItem('agendaCollapsed', next ? '1' : '0') } catch { /* ignore */ }
  }

  // Nothing to show until the calendar is set up (or while offline with no data yet).
  if (!data && !error) return null
  if (error && !data) return null
  if (data && !data.configured) return null

  const now = new Date()
  const days = Array.from({ length: DAYS }, (_, i) => {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i)
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i + 1)
    return { start, end, key: dayKey(start) }
  })

  const eventsFor = (day: (typeof days)[number]) =>
    (data?.events ?? [])
      .filter((e) =>
        e.allDay
          ? e.start <= day.key && day.key < e.end
          : new Date(e.start) < day.end && new Date(e.end) > day.start
      )
      .sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start.localeCompare(b.start))

  const dayTitle = (i: number, d: Date) =>
    i === 0 ? 'Hoy' : i === 1 ? 'Mañana' : d.toLocaleDateString('es', { weekday: 'long' })

  return (
    <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
      <button onClick={toggle} className="w-full flex items-center justify-between px-3 py-1.5 text-sm font-medium text-gray-700">
        <span>📅 Agenda</span>
        <span className="text-xs text-gray-400">{collapsed ? '▼' : '▲'}</span>
      </button>

      {!collapsed && (
        <div className="px-2 pb-1.5">
          <div className="grid grid-cols-[repeat(3,minmax(0,1fr))_minmax(0,1.4fr)] gap-1.5 items-start">
            {days.map((day, i) => {
              const events = eventsFor(day)
              return (
                <div
                  key={day.key}
                  className={`min-w-0 rounded-lg border px-1.5 py-1.5 ${i === 0 ? 'border-blue-300 bg-blue-50' : 'border-gray-200 bg-gray-50'}`}
                >
                  <div className="flex items-start justify-between gap-1">
                    <p className={`text-xs font-semibold uppercase tracking-wide ${i === 0 ? 'text-blue-700' : 'text-gray-600'}`}>
                      {dayTitle(i, day.start)}
                    </p>
                    <a
                      href={googleCalendarDayUrl(day.key)}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`Abrir la semana del ${day.key} en Google Calendar`}
                      title="Abrir la semana en Google Calendar"
                      className="shrink-0 -mt-0.5 -mr-0.5 w-5 h-5 flex items-center justify-center rounded-full bg-white border border-gray-300 text-gray-700 text-sm leading-none"
                    >
                      +
                    </a>
                  </div>
                  <p className={`text-[11px] text-gray-500 ${events.length === 0 ? '' : 'mb-0.5'}`}>
                    {day.start.toLocaleDateString('es', { day: 'numeric', month: 'short' })}
                    {events.length === 0 && <span className="text-gray-400"> · Libre</span>}
                  </p>
                  {events.length > 0 && (
                    <ul className="space-y-1">
                      {events.map((e, j) => {
                        const past = !e.allDay && i === 0 && new Date(e.end) < now
                        return (
                          <li key={`${e.start}-${e.title}-${j}`} className={`leading-tight ${past ? 'text-gray-400' : 'text-gray-800'}`}>
                            <span className="block text-[11px] font-medium text-gray-500">
                              {e.allDay ? 'Todo el día' : timeLabel(e.start)}
                            </span>
                            <span className="block text-xs break-words">{e.title}</span>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </div>
              )
            })}
            <div
              role="button"
              tabIndex={0}
              onClick={() => setShowAll(true)}
              onKeyDown={(e) => { if (e.key === 'Enter') setShowAll(true) }}
              title="Ver todas las pospuestas"
              className="min-w-0 rounded-lg border border-amber-200 bg-amber-50 px-1.5 py-1.5 cursor-pointer"
            >
              <p className="text-xs font-semibold uppercase tracking-wide text-amber-800 leading-tight break-words [overflow-wrap:anywhere]">Actividades pospuestas</p>
              <p className="text-[11px] text-amber-700 mb-0.5">Próximas 5{postponed.length > 5 ? ` de ${postponed.length}` : ''}</p>
              {postponed.length === 0 ? (
                <p className="text-xs text-gray-400">Ninguna</p>
              ) : (
                <ul className="space-y-1">
                  {postponed.slice(0, 5).map((t) => (
                    <li key={t.id} className="leading-tight">
                      <span className="block text-[11px] font-medium text-gray-500">
                        {new Date(t.postponed_until + 'T00:00:00').toLocaleDateString('es', { day: 'numeric', month: 'short' })}
                      </span>
                      <Link to={`/task/${t.id}`} onClick={(e) => e.stopPropagation()} className="block text-xs text-gray-800 whitespace-normal break-words [overflow-wrap:anywhere] hyphens-auto underline decoration-gray-300 underline-offset-2">
                        {t.title}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          {showAll && (
            <div className="fixed inset-0 bg-black/40 flex items-end sm:items-center justify-center z-30" onClick={() => setShowAll(false)}>
              <div className="bg-white rounded-t-2xl sm:rounded-2xl w-full sm:max-w-md max-h-[80vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
                <div className="flex items-center justify-between px-4 py-3 border-b border-gray-100">
                  <p className="font-medium text-gray-900">Actividades pospuestas ({postponed.length})</p>
                  <button onClick={() => setShowAll(false)} className="text-sm text-gray-500 px-2" aria-label="Cerrar">✕</button>
                </div>
                <ul className="overflow-y-auto px-4 py-2 divide-y divide-gray-100">
                  {postponed.length === 0 && <li className="py-3 text-sm text-gray-400">Ninguna.</li>}
                  {postponed.map((t) => (
                    <li key={t.id} className="py-2 flex gap-3 items-baseline">
                      <span className="text-xs font-medium text-gray-500 shrink-0 w-14">
                        {new Date(t.postponed_until + 'T00:00:00').toLocaleDateString('es', { day: 'numeric', month: 'short' })}
                      </span>
                      <Link to={`/task/${t.id}`} className="min-w-0 text-sm text-gray-800 whitespace-normal break-words [overflow-wrap:anywhere] hyphens-auto underline decoration-gray-300 underline-offset-2">{t.title}</Link>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
          {data?.failed ? (
            <p className="text-xs text-amber-700 mt-2 px-1">No se pudo leer {data.failed} calendario(s).</p>
          ) : null}
        </div>
      )}
    </div>
  )
}
