import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { useLookups } from '../lib/useLookups'
import type { TaskPhoto, TaskScore, TaskLite, TaskVoiceNote } from '../lib/types'
import { useFormatShortcuts, FormatToolbar } from '../components/RichText'
import { getFreedTasks, type FreedTask } from '../lib/dependencies'
import FreedTasksModal from '../components/FreedTasksModal'
import { useFeedback } from '../lib/FeedbackContext'
import { assertOk, useUndo } from '../lib/useUndo'
import InlinePicker from '../components/InlinePicker'
import MeetingLinkCard from '../components/MeetingLinkCard'

type DependencyLite = TaskLite & { resolved_at: string | null }

export default function TaskDetail() {
  const { id } = useParams()
  const isNew = id === 'new' || !id
  const navigate = useNavigate()
  const { notifyError, confirm } = useFeedback()
  const { push: pushUndo } = useUndo()
  const location = useLocation()
  const fromMeetingId = (location.state as { fromMeetingId?: string } | null)?.fromMeetingId
  const suggestion = location.state as { suggestionId?: string; prefill?: Partial<TaskScore> } | null
  const returnTo = fromMeetingId ? `/meetings/${fromMeetingId}` : '/'
  const { projects, people, statuses, priorities, reload: reloadLookups } = useLookups()

  const [task, setTask] = useState<Partial<TaskScore>>({
    title: '',
    subactivity: '',
    project_id: '',
    discipline: '',
    responsible_id: '',
    indirect_id: '',
    type: '',
    status_id: 2,
    priority_id: 4,
    location: '',
    comment: '',
    due_date: null,
    ...(isNew && suggestion?.prefill ? Object.fromEntries(Object.entries(suggestion.prefill).filter(([, v]) => v !== undefined && v !== null && v !== '')) : {}),
  })
  const [showMore, setShowMore] = useState(!isNew || !!suggestion?.prefill)
  const [photos, setPhotos] = useState<TaskPhoto[]>([])
  const [photoUrls, setPhotoUrls] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [resolutionPrompt, setResolutionPrompt] = useState(false)
  const [resolutionText, setResolutionText] = useState('')
  const titleShortcuts = useFormatShortcuts<HTMLInputElement>(task.title ?? '', (v) => setTask({ ...task, title: v }))
  const commentShortcuts = useFormatShortcuts<HTMLTextAreaElement>(task.comment ?? '', (v) => setTask({ ...task, comment: v }))
  const resolutionShortcuts = useFormatShortcuts<HTMLTextAreaElement>(resolutionText, setResolutionText)
  const [freedTasks, setFreedTasks] = useState<FreedTask[] | null>(null)
  const [postponePrompt, setPostponePrompt] = useState(false)
  const [postponeDate, setPostponeDate] = useState('')

  const [dependsOn, setDependsOn] = useState<DependencyLite[]>([])
  const [blocks, setBlocks] = useState<DependencyLite[]>([])
  const [depSearch, setDepSearch] = useState('')
  const [depResults, setDepResults] = useState<TaskLite[]>([])
  const [depSearching, setDepSearching] = useState(false)

  const [creatingPerson, setCreatingPerson] = useState(false)
  const [newPersonName, setNewPersonName] = useState('')

  const [voiceNotes, setVoiceNotes] = useState<TaskVoiceNote[]>([])
  const [voiceUrls, setVoiceUrls] = useState<Record<string, string>>({})
  const [recording, setRecording] = useState(false)
  const [recordSeconds, setRecordSeconds] = useState(0)
  const [uploadingVoice, setUploadingVoice] = useState(false)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const draftIdRef = useRef<string | null>(null)
  const recordingTaskIdRef = useRef<string | null>(null)

  // ---- autosave (existing tasks) ----
  // What the form would write for a task row; used to see what the user changed.
  const payloadOf = (t: Partial<TaskScore>) => ({
    title: t.title ?? '',
    subactivity: t.subactivity || null,
    project_id: t.project_id ?? null,
    discipline: t.discipline || null,
    responsible_id: t.responsible_id ?? null,
    indirect_id: t.indirect_id || null,
    type: t.type || null,
    status_id: t.status_id ?? null,
    priority_id: t.priority_id ?? null,
    location: t.location || null,
    comment: t.comment || null,
    due_date: t.due_date || null,
    rutina_frequency: t.status_id === 10 ? (t.rutina_frequency || null) : null,
    postponed_until: t.status_id === 6 ? (t.postponed_until || null) : null,
  })
  type Payload = ReturnType<typeof payloadOf>
  const savedRef = useRef<Payload | null>(null) // last state known to be in the database
  const autoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestTaskRef = useRef<Partial<TaskScore>>({})
  const queueRef = useRef<Promise<void>>(Promise.resolve())
  const undoPushedRef = useRef(false)
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')

  const load = async (overrideId?: string) => {
    const taskId = overrideId ?? id
    if (!taskId || taskId === 'new') return
    const { data } = await supabase.from('task_scores').select('*').eq('id', taskId).single()
    if (data) {
      savedRef.current = payloadOf(data as TaskScore)
      setTask({ ...(data as TaskScore), returned_from_postponed: null })
      if ((data as TaskScore).returned_from_postponed) {
        // Opening the task clears the "back from postponed" flag.
        supabase.from('tasks').update({ returned_from_postponed: null }).eq('id', taskId).then(() => {})
      }
    }

    const { data: ph } = await supabase
      .from('task_photos')
      .select('*')
      .eq('task_id', taskId)
      .order('uploaded_at', { ascending: false })
    setPhotos((ph as TaskPhoto[]) ?? [])

    const { data: dependsOnRows } = await supabase
      .from('task_dependencies')
      .select('depends_on_task_id, resolved_at, tasks:depends_on_task_id(id, title, status_id)')
      .eq('task_id', taskId)
    setDependsOn(
      ((dependsOnRows as any[]) ?? [])
        .filter((r) => r.tasks)
        .map((r) => ({ ...r.tasks, resolved_at: r.resolved_at })) as DependencyLite[]
    )

    const { data: blocksRows } = await supabase
      .from('task_dependencies')
      .select('task_id, resolved_at, tasks:task_id(id, title, status_id)')
      .eq('depends_on_task_id', taskId)
    setBlocks(
      ((blocksRows as any[]) ?? [])
        .filter((r) => r.tasks)
        .map((r) => ({ ...r.tasks, resolved_at: r.resolved_at })) as DependencyLite[]
    )

    const { data: vn } = await supabase
      .from('task_voice_notes')
      .select('*')
      .eq('task_id', taskId)
      .order('created_at', { ascending: false })
    setVoiceNotes((vn as TaskVoiceNote[]) ?? [])
  }

  const ensureTaskId = async (): Promise<string | null> => {
    if (!isNew) return id ?? null
    if (draftIdRef.current) return draftIdRef.current
    const { data, error } = await supabase
      .from('tasks')
      .insert({
        title: task.title?.trim() || 'Nueva actividad',
        project_id: task.project_id || null,
        responsible_id: task.responsible_id || null,
        status_id: task.status_id ?? 2,
        priority_id: task.priority_id ?? 4,
      })
      .select()
      .single()
    if (error) {
      notifyError(error.message)
      return null
    }
    draftIdRef.current = data.id
    navigate(`/task/${data.id}`, { replace: true })
    return data.id
  }

  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  useEffect(() => {
    photos.forEach(async (p) => {
      if (photoUrls[p.id]) return
      const { data } = await supabase.storage.from('task-photos').createSignedUrl(p.storage_path, 60 * 60)
      if (data?.signedUrl) setPhotoUrls((prev) => ({ ...prev, [p.id]: data.signedUrl }))
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [photos])

  useEffect(() => {
    voiceNotes.forEach(async (v) => {
      if (voiceUrls[v.id]) return
      const { data } = await supabase.storage.from('task-voice-notes').createSignedUrl(v.storage_path, 60 * 60)
      if (data?.signedUrl) setVoiceUrls((prev) => ({ ...prev, [v.id]: data.signedUrl }))
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voiceNotes])

  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current)
    }
  }, [])

  // Autosave: shortly after the last change, and always when leaving or hiding the page.
  useEffect(() => {
    latestTaskRef.current = task
    if (isNew || !savedRef.current) return
    if (JSON.stringify(payloadOf(task)) === JSON.stringify(savedRef.current)) return
    setSaveState('idle')
    if (autoTimerRef.current) clearTimeout(autoTimerRef.current)
    autoTimerRef.current = setTimeout(() => {
      autoTimerRef.current = null
      autosave()
    }, 900)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task])

  useEffect(() => {
    if (isNew) return
    const onHide = () => { if (document.visibilityState === 'hidden') flushAutosave() }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', onHide)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', onHide)
      flushAutosave()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  const syncMeetingItems = async (taskId: string, title: string, comment: string | null, statusId: number | null | undefined) => {
    const { error } = await supabase
      .from('meeting_items')
      .update({ content: title, comment, is_done: statusId === 8 })
      .eq('task_id', taskId)
    if (error) return error
    return null
  }

  // Saves only the fields the user changed, so a status set elsewhere (completar,
  // posponer...) is never overwritten by an older copy of the form.
  const autosave = () => {
    queueRef.current = queueRef.current.then(async () => {
      const taskId = id
      const base = savedRef.current
      if (isNew || !taskId || !base) return
      const now = payloadOf(latestTaskRef.current)
      if (!now.title.trim() || !now.project_id || !now.responsible_id) return // required fields missing: wait
      const changed: Partial<Payload> = {}
      for (const k of Object.keys(now) as (keyof Payload)[]) {
        if (now[k] !== base[k]) (changed as Record<string, unknown>)[k] = now[k]
      }
      if (Object.keys(changed).length === 0) return
      setSaveState('saving')
      // One undo entry per visit: it puts the task back the way it was when opened.
      if (!undoPushedRef.current) {
        undoPushedRef.current = true
        const { data: prevRow } = await supabase.from('tasks').select('*').eq('id', taskId).single()
        const { data: prevItems } = await supabase.from('meeting_items').select('id, content, comment, is_done').eq('task_id', taskId)
        if (prevRow) {
          const orig = prevRow as Record<string, unknown>
          const items = (prevItems ?? []) as { id: string; content: string; comment: string | null; is_done: boolean }[]
          pushUndo(`Edición de "${String(orig.title ?? '').slice(0, 30)}"`, async () => {
            const back: Record<string, unknown> = {}
            for (const k of Object.keys(payloadOf({}))) back[k] = orig[k] ?? null
            assertOk(await supabase.from('tasks').update(back).eq('id', taskId))
            for (const it of items) {
              assertOk(await supabase.from('meeting_items').update({ content: it.content, comment: it.comment, is_done: it.is_done }).eq('id', it.id))
            }
          })
        }
      }
      const { error } = await supabase.from('tasks').update(changed).eq('id', taskId)
      if (error) {
        setSaveState('error')
        return notifyError(error.message)
      }
      const itemPatch: Record<string, unknown> = {}
      if ('title' in changed) itemPatch.content = changed.title
      if ('comment' in changed) itemPatch.comment = changed.comment
      if ('status_id' in changed) itemPatch.is_done = changed.status_id === 8
      if (Object.keys(itemPatch).length > 0) {
        const { error: me } = await supabase.from('meeting_items').update(itemPatch).eq('task_id', taskId)
        if (me) {
          setSaveState('error')
          return notifyError(me.message)
        }
      }
      savedRef.current = { ...base, ...changed }
      setSaveState('saved')
    })
    return queueRef.current
  }

  // Runs the pending save right now (used when leaving the page).
  const flushAutosave = () => {
    if (autoTimerRef.current) {
      clearTimeout(autoTimerRef.current)
      autoTimerRef.current = null
    }
    return autosave()
  }

  const handleSave = async () => {
    if (!task.title || !task.project_id || !task.responsible_id) {
      notifyError('Título, proyecto y responsable son obligatorios.')
      return
    }
    setSaving(true)
    const payload = {
      title: task.title,
      subactivity: task.subactivity || null,
      project_id: task.project_id,
      discipline: task.discipline || null,
      responsible_id: task.responsible_id,
      indirect_id: task.indirect_id || null,
      type: task.type || null,
      status_id: task.status_id,
      priority_id: task.priority_id,
      location: task.location || null,
      comment: task.comment || null,
      due_date: task.due_date || null,
      rutina_frequency: task.status_id === 10 ? (task.rutina_frequency || null) : null,
      postponed_until: task.status_id === 6 ? (task.postponed_until || null) : null,
    }

    if (isNew) {
      const { data, error } = await supabase.from('tasks').insert(payload).select().single()
      setSaving(false)
      if (error) return notifyError(error.message)
      draftIdRef.current = null
      if (suggestion?.suggestionId) await supabase.from('task_suggestions').update({ status: 'accepted' }).eq('id', suggestion.suggestionId)
      navigate(`/task/${data.id}`, { replace: true })
    } else {
      const { data: prevRow } = await supabase.from('tasks').select('*').eq('id', id).single()
      const { data: prevItems } = await supabase.from('meeting_items').select('id, content, comment, is_done').eq('task_id', id)
      const { error } = await supabase.from('tasks').update(payload).eq('id', id)
      if (error) {
        setSaving(false)
        return notifyError(error.message)
      }
      const meetingError = await syncMeetingItems(id!, payload.title, payload.comment, payload.status_id)
      setSaving(false)
      if (meetingError) return notifyError(meetingError.message)
      if (prevRow) {
        const prev: Record<string, unknown> = {}
        for (const k of Object.keys(payload)) prev[k] = (prevRow as Record<string, unknown>)[k] ?? null
        const taskId = id!
        pushUndo(`Edición de "${String(prevRow.title ?? '').slice(0, 30)}"`, async () => {
          assertOk(await supabase.from('tasks').update(prev).eq('id', taskId))
          for (const it of prevItems ?? []) {
            assertOk(await supabase.from('meeting_items').update({ content: it.content, comment: it.comment, is_done: it.is_done }).eq('id', it.id))
          }
        })
      }
      draftIdRef.current = null
      navigate(returnTo)
    }
  }

  const handleCancel = async () => {
    if (draftIdRef.current) {
      if (photos.length > 0) await supabase.storage.from('task-photos').remove(photos.map((p) => p.storage_path))
      if (voiceNotes.length > 0) await supabase.storage.from('task-voice-notes').remove(voiceNotes.map((v) => v.storage_path))
      await supabase.from('tasks').delete().eq('id', draftIdRef.current)
    }
    navigate(returnTo)
  }

  // Adds today's date as a new line at the end of the Comentario, ready to type after.
  const addDateToComment = () => {
    const d = new Date()
    const months = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic']
    const prev = (task.comment ?? '').replace(/\s+$/, '')
    setTask({ ...task, comment: `${prev}${prev ? '\n' : ''}${d.getDate()}-${months[d.getMonth()]}: ` })
    setShowMore(true)
  }

  const handlePhotoUpload = async (file: File) => {
    const taskId = await ensureTaskId()
    if (!taskId) return
    const path = `${taskId}/${Date.now()}_${file.name}`
    const { error: uploadError } = await supabase.storage.from('task-photos').upload(path, file)
    if (uploadError) return notifyError(uploadError.message)
    const { error } = await supabase.from('task_photos').insert({ task_id: taskId, storage_path: path })
    if (!error) load(taskId)
  }

  const pickMimeType = () => {
    const candidates = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg']
    for (const c of candidates) {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(c)) return c
    }
    return ''
  }

  const startRecording = async () => {
    const taskId = await ensureTaskId()
    if (!taskId) return
    recordingTaskIdRef.current = taskId
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const mimeType = pickMimeType()
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream)
      chunksRef.current = []
      recorder.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data) }
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop())
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' })
        await uploadVoiceNote(blob, recorder.mimeType, recordingTaskIdRef.current!)
      }
      mediaRecorderRef.current = recorder
      recorder.start()
      setRecording(true)
      setRecordSeconds(0)
      timerRef.current = setInterval(() => setRecordSeconds((s) => s + 1), 1000)
    } catch (err) {
      notifyError('No se pudo acceder al micrófono. Revisa los permisos del navegador.')
    }
  }

  const stopRecording = () => {
    mediaRecorderRef.current?.stop()
    setRecording(false)
    if (timerRef.current) clearInterval(timerRef.current)
  }

  const uploadVoiceNote = async (blob: Blob, mimeType: string, taskId: string) => {
    setUploadingVoice(true)
    const ext = mimeType.includes('mp4') ? 'm4a' : mimeType.includes('ogg') ? 'ogg' : 'webm'
    const path = `${taskId}/${Date.now()}.${ext}`
    const { error: uploadError } = await supabase.storage.from('task-voice-notes').upload(path, blob, { contentType: mimeType || 'audio/webm' })
    if (uploadError) {
      setUploadingVoice(false)
      return notifyError(uploadError.message)
    }
    const { error } = await supabase.from('task_voice_notes').insert({ task_id: taskId, storage_path: path, duration_seconds: recordSeconds })
    setUploadingVoice(false)
    if (!error) load(taskId)
  }

  const deleteVoiceNote = async (note: TaskVoiceNote) => {
    if (!(await confirm('¿Borrar esta nota de voz?', { danger: true, confirmLabel: 'Borrar' }))) return
    await supabase.storage.from('task-voice-notes').remove([note.storage_path])
    await supabase.from('task_voice_notes').delete().eq('id', note.id)
    load()
  }

  const handleComplete = async () => setResolutionPrompt(true)

  const confirmComplete = async () => {
    if (!isNew) await flushAutosave()
    const { error } = await supabase
      .from('tasks')
      .update({ status_id: 8, resolved_at: new Date().toISOString(), resolution_notes: resolutionText || null })
      .eq('id', id)
    if (error) return notifyError(error.message)
    const meetingError = await supabase.from('meeting_items').update({ is_done: true }).eq('task_id', id)
    if (meetingError.error) return notifyError(meetingError.error.message)
    // Any task that was waiting on this one can now show that prelación as resolved
    await supabase
      .from('task_dependencies')
      .update({ resolved_at: new Date().toISOString() })
      .eq('depends_on_task_id', id)
      .is('resolved_at', null)
    setResolutionPrompt(false)
    const freed = task.blocking_count && task.blocking_count > 0 ? await getFreedTasks(id!) : []
    if (freed.length > 0) {
      setFreedTasks(freed)
    } else {
      navigate(returnTo)
    }
  }

  const confirmPostpone = async () => {
    if (!isNew) await flushAutosave()
    if (!postponeDate) return notifyError('Elige una fecha.')
    if (isNew) {
      setTask({ ...task, status_id: 6, postponed_until: postponeDate })
      setPostponePrompt(false)
      setPostponeDate('')
      return
    }
    const { error } = await supabase
      .from('tasks')
      .update({ status_id: 6, postponed_until: postponeDate })
      .eq('id', id)
    if (error) return notifyError(error.message)
    setPostponePrompt(false)
    setPostponeDate('')
    load()
  }

  const cancelPostpone = async () => {
    if (!isNew) await flushAutosave()
    if (isNew) {
      setTask({ ...task, status_id: 2, postponed_until: null })
      return
    }
    const { error } = await supabase
      .from('tasks')
      .update({ status_id: 2, postponed_until: null })
      .eq('id', id)
    if (error) return notifyError(error.message)
    load()
  }

  const handleReopen = async () => {
    if (!isNew) await flushAutosave()
    const { error } = await supabase.from('tasks').update({ status_id: 2, resolved_at: null }).eq('id', id)
    if (error) return notifyError(error.message)
    const { error: meetingError } = await supabase.from('meeting_items').update({ is_done: false }).eq('task_id', id)
    if (meetingError) return notifyError(meetingError.message)
    // Reactivate any prelación that was marked resolved because this task used to be done
    await supabase.from('task_dependencies').update({ resolved_at: null }).eq('depends_on_task_id', id)
    load()
  }

  const handleCreatePerson = async () => {
    if (!newPersonName.trim()) return
    const { data, error } = await supabase.from('people').insert({ name: newPersonName.trim() }).select().single()
    if (error) return notifyError(error.message)
    await reloadLookups()
    setTask((t) => ({ ...t, responsible_id: data.id }))
    setNewPersonName('')
    setCreatingPerson(false)
  }

  const handleArchiveToggle = async () => {
    if (!isNew) await flushAutosave()
    await supabase.from('tasks').update({ archived: !task.archived }).eq('id', id)
    navigate(returnTo)
  }

  const handleDelete = async () => {
    if (!(await confirm('¿Borrar esta tarea permanentemente? Esto también borra sus fotos, notas de voz y dependencias. No se puede deshacer.', { danger: true, confirmLabel: 'Borrar' }))) return
    if (photos.length > 0) await supabase.storage.from('task-photos').remove(photos.map((p) => p.storage_path))
    if (voiceNotes.length > 0) await supabase.storage.from('task-voice-notes').remove(voiceNotes.map((v) => v.storage_path))
    const { error } = await supabase.from('tasks').delete().eq('id', id)
    if (error) return notifyError(error.message)
    navigate(returnTo)
  }

  const searchDependencyCandidates = async (q: string) => {
    setDepSearch(q)
    setDepSearching(true)
    const excludeIds = new Set([id, ...dependsOn.map((t) => t.id)])
    const query = supabase.from('tasks').select('id, title, status_id').eq('archived', false)
    const { data } = q.trim()
      ? await query.ilike('title', `%${q.trim()}%`).limit(10)
      : await query.order('title').limit(20)
    setDepResults(((data as TaskLite[]) ?? []).filter((t) => !excludeIds.has(t.id)))
    setDepSearching(false)
  }

  const addDependency = async (dependsOnTaskId: string, dependsOnStatusId: number) => {
    if (isNew) return
    const { error } = await supabase
      .from('task_dependencies')
      .insert({
        task_id: id,
        depends_on_task_id: dependsOnTaskId,
        resolved_at: dependsOnStatusId === 8 ? new Date().toISOString() : null,
      })
    if (!error) { setDepSearch(''); setDepResults([]); load() }
  }

  const removeDependency = async (dependsOnTaskId: string) => {
    await supabase.from('task_dependencies').delete().eq('task_id', id).eq('depends_on_task_id', dependsOnTaskId)
    load()
  }

  return (
    <div className="px-4 pt-4 pb-8 space-y-4">
      <div className="space-y-3 bg-white border border-gray-200 rounded-xl p-4">
        <div className="space-y-1.5">
          <input ref={titleShortcuts.ref} type="text" placeholder="Título *" value={task.title ?? ''} onChange={(e) => setTask({ ...task, title: e.target.value })} onKeyDown={titleShortcuts.onKeyDown} className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-base" />
          <FormatToolbar bold={titleShortcuts.bold} italic={titleShortcuts.italic} underline={titleShortcuts.underline} />
        </div>
        <InlinePicker value={task.project_id ?? ''} placeholder="Proyecto *" options={projects.map((p) => ({ value: p.id, label: p.name }))} onChange={(v) => setTask({ ...task, project_id: v })} />
        <InlinePicker value={task.responsible_id ?? ''} placeholder="Responsable *" options={people.map((p) => ({ value: p.id, label: p.name }))} extra={{ value: '__new__', label: '+ Agregar nuevo responsable...' }} onChange={(v) => { if (v === '__new__') setCreatingPerson(true); else setTask({ ...task, responsible_id: v }) }} />
        {creatingPerson && <div className="flex gap-2"><input type="text" placeholder="Nombre del nuevo responsable" value={newPersonName} onChange={(e) => setNewPersonName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && handleCreatePerson()} className="flex-1 border border-gray-300 rounded-lg px-3 py-2.5 text-base" autoFocus /><button onClick={handleCreatePerson} className="bg-gray-900 text-white rounded-lg px-4 text-sm">Crear</button><button onClick={() => { setCreatingPerson(false); setNewPersonName('') }} className="text-sm text-gray-400 px-2">✕</button></div>}
        <div className="grid grid-cols-2 gap-2"><select value={task.priority_id ?? 4} onChange={(e) => setTask({ ...task, priority_id: Number(e.target.value) })} className="border border-gray-300 rounded-lg px-3 py-2.5 text-base">{priorities.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</select><select value={task.status_id ?? 2} onChange={(e) => setTask({ ...task, status_id: Number(e.target.value) })} className="border border-gray-300 rounded-lg px-3 py-2.5 text-base">{statuses.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></div>

        {task.status_id === 6 && task.postponed_until ? (
          <div className="flex items-center justify-between bg-gray-100 border border-gray-300 rounded-lg px-3 py-2 text-sm">
            <span className="text-gray-700">⏸ Pospuesta, vuelve a Ejecutar el {new Date(task.postponed_until + 'T00:00:00').toLocaleDateString()}</span>
            <button onClick={cancelPostpone} className="text-xs text-blue-600 shrink-0 ml-2">Cancelar</button>
          </div>
        ) : (
          <button onClick={() => setPostponePrompt(true)} className="w-full border border-gray-300 text-gray-700 rounded-lg py-2.5 text-sm">
            ⏸ Posponer hasta...
          </button>
        )}

        {task.status_id === 10 && (
          <div className="space-y-2">
            <label className="text-xs text-gray-500">¿Cada cuánto tiempo es esta rutina?</label>
            <select
              value={
                ['Diaria', 'Semanal', 'Quincenal', 'Mensual', 'Trimestral', 'Semestral', 'Anual'].includes(task.rutina_frequency ?? '')
                  ? (task.rutina_frequency ?? '')
                  : task.rutina_frequency
                  ? 'Otra'
                  : ''
              }
              onChange={(e) => setTask({ ...task, rutina_frequency: e.target.value === 'Otra' ? '' : e.target.value })}
              className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-base"
            >
              <option value="">Selecciona frecuencia</option>
              <option value="Diaria">Diaria</option>
              <option value="Semanal">Semanal</option>
              <option value="Quincenal">Quincenal</option>
              <option value="Mensual">Mensual</option>
              <option value="Trimestral">Trimestral</option>
              <option value="Semestral">Semestral</option>
              <option value="Anual">Anual</option>
              <option value="Otra">Otra (especificar)</option>
            </select>
            {(!['Diaria', 'Semanal', 'Quincenal', 'Mensual', 'Trimestral', 'Semestral', 'Anual', ''].includes(task.rutina_frequency ?? '')) && (
              <input
                type="text"
                placeholder="Ej. cada 3 meses, cada 10 días..."
                value={task.rutina_frequency ?? ''}
                onChange={(e) => setTask({ ...task, rutina_frequency: e.target.value })}
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-base"
              />
            )}
          </div>
        )}
        <button onClick={() => setShowMore((v) => !v)} className="text-sm text-gray-500 underline">{showMore ? 'Ocultar detalles' : 'Agregar más detalle'}</button>
        {showMore && <div className="space-y-3 pt-2 border-t border-gray-100"><input type="text" placeholder="Subactividad" value={task.subactivity ?? ''} onChange={(e) => setTask({ ...task, subactivity: e.target.value })} className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-base" /><input type="text" placeholder="Disciplina" value={task.discipline ?? ''} onChange={(e) => setTask({ ...task, discipline: e.target.value })} className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-base" /><InlinePicker value={task.indirect_id ?? ''} placeholder="Involucrado (opcional)" options={[{ value: '', label: '(Ninguno)' }, ...people.map((p) => ({ value: p.id, label: p.name }))]} onChange={(v) => setTask({ ...task, indirect_id: v })} /><input type="text" placeholder="Ubicación (opcional)" value={task.location ?? ''} onChange={(e) => setTask({ ...task, location: e.target.value })} className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-base" /><div><label className="text-xs text-gray-500">Fecha vencimiento/seguimiento</label><div className="flex gap-2 items-center"><input type="date" value={task.due_date ?? ''} onChange={(e) => setTask({ ...task, due_date: e.target.value || null })} className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-base" />{task.due_date && <button type="button" onClick={() => setTask({ ...task, due_date: null })} className="shrink-0 px-3 py-2.5 text-sm text-gray-500 border border-gray-300 rounded-lg">Quitar</button>}</div></div><div className="space-y-1.5"><textarea ref={commentShortcuts.ref} placeholder="Comentario" value={task.comment ?? ''} onChange={(e) => setTask({ ...task, comment: e.target.value })} onKeyDown={commentShortcuts.onKeyDown} className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-base" rows={3} /><div className="flex items-center gap-3"><FormatToolbar bold={commentShortcuts.bold} italic={commentShortcuts.italic} underline={commentShortcuts.underline} /><button type="button" onClick={addDateToComment} className="text-xs text-blue-600">+ Fecha de hoy</button></div></div></div>}
        {isNew ? (<div className="flex gap-2"><button onClick={handleCancel} className="flex-1 border border-red-900 text-red-900 rounded-lg py-3 font-medium">Cancelar</button><button onClick={handleSave} disabled={saving} className="flex-1 bg-gray-900 text-white rounded-lg py-3 font-medium disabled:opacity-50">{saving ? 'Guardando...' : 'Crear tarea'}</button></div>) : (<div className="space-y-1.5"><p className="text-xs text-center text-gray-500 h-4">{saveState === 'saving' ? 'Guardando...' : saveState === 'saved' ? 'Cambios guardados ✓' : saveState === 'error' ? 'No se pudo guardar' : 'Los cambios se guardan solos'}</p><button onClick={async () => { await flushAutosave(); navigate(returnTo) }} className="w-full bg-gray-900 text-white rounded-lg py-3 font-medium">Listo</button></div>)}
      </div>

      <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3"><p className="font-medium text-gray-900">Notas de voz</p>{!recording ? <button onClick={startRecording} disabled={uploadingVoice} className="w-full bg-red-700 text-white rounded-lg py-4 font-medium text-base flex items-center justify-center gap-2 disabled:opacity-50">🎤 {uploadingVoice ? 'Subiendo...' : 'Grabar nota de voz'}</button> : <button onClick={stopRecording} className="w-full bg-gray-900 text-white rounded-lg py-4 font-medium text-base flex items-center justify-center gap-2 animate-pulse">⏹ Detener ({Math.floor(recordSeconds / 60)}:{String(recordSeconds % 60).padStart(2, '0')})</button>}{voiceNotes.length > 0 && <div className="space-y-2 pt-1">{voiceNotes.map((v) => <div key={v.id} className="flex items-center gap-2 bg-gray-50 rounded-lg p-2">{voiceUrls[v.id] ? <audio controls src={voiceUrls[v.id]} className="flex-1 h-10" /> : <p className="text-xs text-gray-400 flex-1">Cargando...</p>}<button onClick={() => deleteVoiceNote(v)} className="text-xs text-red-500 shrink-0">Borrar</button></div>)}</div>}</div>

      <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3"><p className="font-medium text-gray-900">Fotos</p><div className="flex gap-2 flex-wrap">{photos.map((p) => <img key={p.id} src={photoUrls[p.id]} className="w-20 h-20 object-cover rounded-lg border border-gray-200" />)}<label className="w-20 h-20 flex items-center justify-center border-2 border-dashed border-gray-300 rounded-lg text-gray-400 text-2xl cursor-pointer">+<input type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => { const file = e.target.files?.[0]; if (file) handlePhotoUpload(file) }} /></label></div></div>

      {!isNew && <>

      <MeetingLinkCard taskId={id!} title={task.title ?? ''} comment={task.comment ?? null} statusId={task.status_id} />

      <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3"><p className="font-medium text-gray-900">Dependencias</p><div><p className="text-xs text-gray-500 mb-1">Esta tarea depende de:</p>{dependsOn.length === 0 && <p className="text-sm text-gray-400">Ninguna</p>}<div className="space-y-1">{dependsOn.map((t) => <div key={t.id} className={`flex items-center justify-between text-sm border-l-2 pl-2 py-1 ${t.resolved_at ? 'border-green-300' : 'border-orange-300'}`}><Link to={`/task/${t.id}`} className={`truncate ${t.resolved_at ? 'text-green-700 line-through' : 'text-gray-800'}`}>{t.resolved_at ? '✓ ' : ''}{t.title}</Link><button onClick={() => removeDependency(t.id)} className="text-xs text-gray-400 shrink-0 ml-2">Quitar</button></div>)}</div></div><div className="relative"><input type="text" placeholder="Buscar o elegir tarea para agregar como dependencia..." value={depSearch} onFocus={() => searchDependencyCandidates(depSearch)} onChange={(e) => searchDependencyCandidates(e.target.value)} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" />{depSearching && <p className="text-xs text-gray-400 mt-1">Buscando...</p>}{depResults.length > 0 && <div className="border border-gray-200 rounded-lg mt-1 divide-y divide-gray-100 bg-white">{depResults.map((t) => <button key={t.id} onClick={() => addDependency(t.id, t.status_id)} className="w-full text-left px-3 py-2 text-sm hover:bg-gray-50">{t.title}</button>)}</div>}</div>{blocks.length > 0 && <div><p className="text-xs text-gray-500 mb-1">Esta tarea bloquea a:</p><div className="space-y-1">{blocks.map((t) => <Link key={t.id} to={`/task/${t.id}`} className={`block text-sm border-l-2 pl-2 py-1 truncate ${t.resolved_at ? 'border-green-300 text-green-700 line-through' : 'border-red-300 text-gray-800'}`}>{t.resolved_at ? '✓ ' : ''}{t.title}</Link>)}</div></div>}</div>

      <div className="flex gap-2">{task.status_id === 8 ? <button onClick={handleReopen} className="flex-1 border border-gray-300 rounded-lg py-3 text-sm">Reabrir</button> : <button onClick={handleComplete} className="flex-1 bg-green-600 text-white rounded-lg py-3 text-sm">Marcar completada</button>}<button onClick={handleArchiveToggle} className="flex-1 border border-gray-300 rounded-lg py-3 text-sm">{task.archived ? 'Desarchivar' : 'Archivar'}</button></div>
      <button onClick={handleDelete} className="w-full border border-red-200 text-red-600 rounded-lg py-3 text-sm">Borrar permanentemente</button></>}

      {resolutionPrompt && <div className="fixed inset-0 bg-black/40 flex items-end sm:items-center justify-center z-20"><div className="bg-white rounded-t-2xl sm:rounded-2xl p-4 w-full sm:max-w-sm space-y-3"><p className="font-medium">¿Cómo se resolvió?</p><textarea ref={resolutionShortcuts.ref} value={resolutionText} onChange={(e) => setResolutionText(e.target.value)} onKeyDown={resolutionShortcuts.onKeyDown} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" rows={3} placeholder="Resolución (opcional)" /><div className="flex gap-2"><button onClick={() => setResolutionPrompt(false)} className="flex-1 border border-gray-300 rounded-lg py-2.5 text-sm">Cancelar</button><button onClick={confirmComplete} className="flex-1 bg-green-600 text-white rounded-lg py-2.5 text-sm">Confirmar</button></div></div></div>}

      {postponePrompt && (
        <div className="fixed inset-0 bg-black/40 flex items-end sm:items-center justify-center z-20">
          <div className="bg-white rounded-t-2xl sm:rounded-2xl p-4 w-full sm:max-w-sm space-y-3">
            <p className="font-medium">¿Hasta cuándo la pospongo?</p>
            <p className="text-xs text-gray-500">Se marca como Prelada mientras tanto, y vuelve sola a Ejecutar en esa fecha.</p>
            <input
              type="date"
              value={postponeDate}
              onChange={(e) => setPostponeDate(e.target.value)}
              className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-base"
              autoFocus
            />
            <div className="flex gap-2">
              <button onClick={() => { setPostponePrompt(false); setPostponeDate('') }} className="flex-1 border border-gray-300 rounded-lg py-2.5 text-sm">Cancelar</button>
              <button onClick={confirmPostpone} className="flex-1 bg-gray-900 text-white rounded-lg py-2.5 text-sm">Confirmar</button>
            </div>
          </div>
        </div>
      )}
      {freedTasks && <FreedTasksModal tasks={freedTasks} onClose={() => navigate(returnTo)} />}
    </div>
  )
}
