import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { assertOk, useUndo } from '../lib/useUndo'
import { useFeedback } from '../lib/FeedbackContext'
import InlinePicker from './InlinePicker'
import type { Meeting, MeetingMinute, MeetingCategory } from '../lib/types'

type Linked = { itemId: string; meetingId: string; meetingName: string; date: string; path: string }

const dateLabel = (d: string) => new Date(d + 'T12:00:00').toLocaleDateString('es', { day: 'numeric', month: 'short', year: 'numeric' })

// Category options as "Categoria › Subcategoria", ordered by name at each level.
function categoryOptions(cats: MeetingCategory[]) {
  const byParent: Record<string, MeetingCategory[]> = {}
  cats.forEach((c) => { (byParent[c.parent_id ?? ''] ??= []).push(c) })
  const out: { value: string; label: string }[] = []
  const walk = (parent: string, prefix: string) => {
    ;(byParent[parent] ?? [])
      .sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }))
      .forEach((c) => {
        const label = prefix ? `${prefix} › ${c.name}` : c.name
        out.push({ value: c.id, label })
        walk(c.id, label)
      })
  }
  walk('', '')
  return out
}

// Sends an existing To Do task into a meeting's minutes (the reverse of converting a
// meeting item into a task). The meeting item stays linked to the task, so later edits
// and completion keep syncing both ways.
export default function MeetingLinkCard(props: { taskId: string; title: string; comment: string | null; statusId: number | null | undefined }) {
  const { taskId, title, comment, statusId } = props
  const { notifyError } = useFeedback()
  const { push: pushUndo } = useUndo()
  const [linked, setLinked] = useState<Linked[] | null>(null)
  const [open, setOpen] = useState(false)
  const [meetings, setMeetings] = useState<Meeting[]>([])
  const [meetingId, setMeetingId] = useState('')
  const [minutes, setMinutes] = useState<MeetingMinute[]>([])
  const [minuteId, setMinuteId] = useState('')
  const [cats, setCats] = useState<MeetingCategory[]>([])
  const [categoryId, setCategoryId] = useState('')
  const [busy, setBusy] = useState(false)

  const loadLinked = async () => {
    const { data: items } = await supabase.from('meeting_items').select('id, category_id, meeting_minute_id').eq('task_id', taskId)
    const rows = (items ?? []) as { id: string; category_id: string | null; meeting_minute_id: string }[]
    if (rows.length === 0) return setLinked([])
    const { data: mins } = await supabase.from('meeting_minutes').select('id, meeting_id, meeting_date').in('id', rows.map((r) => r.meeting_minute_id))
    const minuteRows = (mins ?? []) as { id: string; meeting_id: string; meeting_date: string }[]
    const { data: ms } = await supabase.from('meetings').select('id, name').in('id', minuteRows.map((m) => m.meeting_id))
    const { data: cs } = await supabase.from('meeting_categories').select('id, name, parent_id, meeting_minute_id').in('meeting_minute_id', rows.map((r) => r.meeting_minute_id))
    const catRows = (cs ?? []) as MeetingCategory[]
    const labels = Object.fromEntries(categoryOptions(catRows).map((o) => [o.value, o.label]))
    setLinked(rows.map((r) => {
      const mn = minuteRows.find((m) => m.id === r.meeting_minute_id)
      const meeting = (ms ?? []).find((m) => m.id === mn?.meeting_id)
      return {
        itemId: r.id,
        meetingId: mn?.meeting_id ?? '',
        meetingName: (meeting as { name: string } | undefined)?.name ?? 'Reunión',
        date: mn?.meeting_date ?? '',
        path: r.category_id ? labels[r.category_id] ?? '' : '',
      }
    }))
  }

  useEffect(() => { loadLinked() }, [taskId])

  const openPanel = async () => {
    setOpen(true)
    if (meetings.length === 0) {
      const { data } = await supabase.from('meetings').select('*').eq('archived', false).order('name')
      setMeetings((data as Meeting[]) ?? [])
    }
  }

  const pickMeeting = async (id: string) => {
    setMeetingId(id)
    setMinuteId('')
    setCategoryId('')
    setCats([])
    const { data } = await supabase.from('meeting_minutes').select('*').eq('meeting_id', id).order('meeting_date', { ascending: false }).order('created_at', { ascending: false })
    const list = (data as MeetingMinute[]) ?? []
    setMinutes(list)
    if (list[0]) pickMinute(list[0].id)
  }

  const pickMinute = async (id: string) => {
    setMinuteId(id)
    setCategoryId('')
    const { data } = await supabase.from('meeting_categories').select('*').eq('meeting_minute_id', id)
    setCats((data as MeetingCategory[]) ?? [])
  }

  const options = useMemo(() => categoryOptions(cats), [cats])

  const confirm = async () => {
    if (!minuteId) return notifyError('Elige la reunión y la fecha de la minuta.')
    if (options.length > 0 && !categoryId) return notifyError('Elige la categoría o subcategoría donde va.')
    setBusy(true)
    const cat = categoryId || null
    // Same placement rule as the meeting page: right after the last unchecked item of the group.
    const { data: sib } = await supabase.from('meeting_items').select('id, sort_order, is_done, category_id').eq('meeting_minute_id', minuteId)
    const siblings = (sib ?? []) as { id: string; sort_order: number; is_done: boolean; category_id: string | null }[]
    const group = siblings.filter((i) => i.category_id === cat).sort((a, b) => a.sort_order - b.sort_order)
    let insertAt = group.length
    const firstDone = group.findIndex((i) => i.is_done)
    if (firstDone !== -1) insertAt = firstDone
    const prevOrder = group.map((i) => ({ id: i.id, sort_order: i.sort_order }))
    const { data: created, error } = await supabase
      .from('meeting_items')
      .insert({ meeting_minute_id: minuteId, category_id: cat, content: title, comment: comment?.trim() || null, task_id: taskId, is_done: statusId === 8, sort_order: insertAt })
      .select()
      .single()
    if (error || !created) {
      setBusy(false)
      return notifyError(error?.message ?? 'No se pudo agregar a la reunión.')
    }
    await Promise.all(group.map((i, idx) => supabase.from('meeting_items').update({ sort_order: idx < insertAt ? idx : idx + 1 }).eq('id', i.id)))
    pushUndo(`Poner "${title.slice(0, 30)}" en reunión`, async () => {
      assertOk(await supabase.from('meeting_items').delete().eq('id', created.id))
      for (const o of prevOrder) assertOk(await supabase.from('meeting_items').update({ sort_order: o.sort_order }).eq('id', o.id))
      await loadLinked()
    })
    setBusy(false)
    setOpen(false)
    setMeetingId('')
    setMinuteId('')
    setCategoryId('')
    await loadLinked()
  }

  if (linked === null) return null

  return (
    <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
      <p className="font-medium text-gray-900">Reunión</p>
      {linked.map((l) => (
        <p key={l.itemId} className="text-sm text-gray-700">
          En{' '}
          <Link to={`/meetings/${l.meetingId}`} className="text-blue-600 underline">{l.meetingName}</Link>
          {l.date ? ` · minuta del ${dateLabel(l.date)}` : ''}
          {l.path ? ` · ${l.path}` : ''}
        </p>
      ))}
      {linked.length === 0 && !open && (
        <button type="button" onClick={openPanel} className="text-sm border border-gray-300 rounded-lg px-3 py-2">Poner en una reunión</button>
      )}
      {linked.length === 0 && open && (
        <div className="space-y-2">
          <InlinePicker value={meetingId} placeholder="¿En cuál reunión?" options={meetings.map((m) => ({ value: m.id, label: m.name }))} onChange={pickMeeting} />
          {minutes.length > 0 && (
            <InlinePicker value={minuteId} placeholder="Minuta" options={minutes.map((m) => ({ value: m.id, label: `Minuta del ${dateLabel(m.meeting_date)}` }))} onChange={pickMinute} />
          )}
          {minuteId && options.length > 0 && (
            <InlinePicker value={categoryId} placeholder="¿En cuál categoría o subcategoría?" options={options} onChange={setCategoryId} />
          )}
          {meetingId && minutes.length === 0 && <p className="text-xs text-gray-500">Esa reunión todavía no tiene minutas. Crea una primero en la reunión.</p>}
          <div className="flex gap-2">
            <button type="button" onClick={() => setOpen(false)} className="flex-1 border border-gray-300 rounded-lg py-2 text-sm">Cancelar</button>
            <button type="button" onClick={confirm} disabled={busy || !minuteId} className="flex-1 bg-gray-900 text-white rounded-lg py-2 text-sm disabled:opacity-50">{busy ? 'Agregando...' : 'Agregar a la reunión'}</button>
          </div>
        </div>
      )}
    </div>
  )
}
