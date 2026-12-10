import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useLookups } from '../lib/useLookups'
import { useFeedback } from '../lib/FeedbackContext'
import { assertOk, useUndo } from '../lib/useUndo'
import { supabase } from '../lib/supabase'
import { loadPendingSuggestions, setSuggestionStatus, type Suggestion } from '../lib/suggestions'

const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim()

export default function SuggestionsPanel() {
  const navigate = useNavigate()
  const { projects, people, reload: reloadLookups } = useLookups()
  const { notifyError } = useFeedback()
  const { push: pushUndo } = useUndo()
  const [items, setItems] = useState<Suggestion[]>([])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)

  const reload = async () => setItems(await loadPendingSuggestions())
  useEffect(() => { reload() }, [])

  const scan = async () => {
    setBusy(true)
    setNote(null)
    try {
      const list = await loadPendingSuggestions()
      setItems(list)
      setOpen(true)
      setNote(list.length > 0 ? `${list.length} sugerencia(s) pendiente(s).` : 'No hay sugerencias pendientes. Pídele a Claude que revise tu correo.')
    } catch (e) {
      notifyError((e as Error).message)
    }
    setBusy(false)
  }

  const match = <T extends { id: string; name: string }>(list: T[], hint: string | null) => {
    if (!hint) return ''
    const h = norm(hint)
    return list.find((x) => norm(x.name) === h)?.id ?? list.find((x) => norm(x.name).includes(h) || h.includes(norm(x.name)))?.id ?? ''
  }

  // Responsable por defecto: la persona que menciona la sugerencia. Si no esta en la
  // lista de responsables se agrega, para que quede disponible tambien despues.
  const resolvePerson = async (hint: string | null) => {
    const found = match(people, hint)
    if (found || !hint || !hint.trim()) return found
    const { data, error } = await supabase.from('people').insert({ name: hint.trim() }).select().single()
    if (error || !data) return ''
    reloadLookups()
    return (data as { id: string }).id
  }

  const accept = async (s: Suggestion) => {
    const link = s.web_link ? `\nCorreo: ${s.web_link}` : ''
    const origin = s.direction === 'sent' ? `Enviado a ${s.counterpart ?? ''}` : `De ${s.counterpart ?? ''}`
    const responsible_id = await resolvePerson(s.suggested_person)
    const payload = {
      suggestionId: s.id,
      prefill: {
        title: s.title,
        comment: [s.comment, `${origin}. Asunto: ${s.subject ?? ''}${link}`].filter(Boolean).join('\n'),
        due_date: s.suggested_due,
        priority_id: s.suggested_priority ?? undefined,
        project_id: match(projects, s.suggested_project),
        responsible_id,
      },
    }
    navigate('/new', { state: payload })
  }

  const dismiss = async (s: Suggestion) => {
    setItems((l) => l.filter((x) => x.id !== s.id))
    await setSuggestionStatus(s.id, 'dismissed')
    pushUndo(`Descartar sugerencia "${s.title.slice(0, 30)}"`, async () => {
      assertOk(await supabase.from('task_suggestions').update({ status: 'pending' }).eq('id', s.id))
      await reload()
    })
  }

  return (
    <div className="border border-sky-200 bg-sky-50 rounded-xl p-3">
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => setOpen((v) => !v)} className="flex-1 text-left text-sm font-medium text-sky-900">
          💡 Sugerencias del correo{items.length > 0 ? ` (${items.length})` : ''} {open ? '▲' : '▼'}
        </button>
        <button type="button" onClick={scan} disabled={busy} className="text-xs border border-sky-300 bg-white text-sky-800 rounded-full px-3 py-1 disabled:opacity-50">
          {busy ? 'Actualizando...' : 'Actualizar'}
        </button>
      </div>
      {note && <p className="text-xs text-sky-800 mt-1">{note}</p>}
      {open && (
        <div className="mt-2 space-y-2">
          {items.length === 0 && <p className="text-xs text-gray-500">No hay sugerencias pendientes.</p>}
          {items.map((s) => (
            <div key={s.id} className="bg-white border border-sky-100 rounded-lg p-2.5">
              <p className="text-sm text-gray-900">{s.title}</p>
              <p className="text-xs text-gray-500 mt-0.5 break-words">
                {s.direction === 'sent' ? '↗ Enviado a' : '↙ De'} {s.counterpart || '—'} · {s.subject || '(sin asunto)'}
                {s.received_at ? ` · ${new Date(s.received_at).toLocaleDateString('es', { day: 'numeric', month: 'short' })}` : ''}
              </p>
              {s.comment && <p className="text-xs text-gray-600 mt-0.5">{s.comment}</p>}
              <div className="flex items-center gap-2 mt-2">
                <button type="button" onClick={() => accept(s)} className="text-xs bg-gray-900 text-white rounded-full px-3 py-1">Agregar</button>
                <button type="button" onClick={() => dismiss(s)} className="text-xs border border-gray-300 text-gray-600 rounded-full px-3 py-1">Descartar</button>
                {s.web_link && (
                  <a href={s.web_link} target="_blank" rel="noopener noreferrer" className="text-xs text-sky-700 underline ml-auto">Ver correo</a>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
