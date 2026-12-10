import { supabase } from './supabase'

export type Suggestion = {
  id: string
  direction: 'received' | 'sent'
  subject: string | null
  counterpart: string | null
  received_at: string | null
  web_link: string | null
  title: string
  comment: string | null
  suggested_due: string | null
  suggested_priority: number | null
  suggested_project: string | null
  suggested_person: string | null
}

export async function loadPendingSuggestions(): Promise<Suggestion[]> {
  const { data } = await supabase
    .from('task_suggestions')
    .select('id, direction, subject, counterpart, received_at, web_link, title, comment, suggested_due, suggested_priority, suggested_project, suggested_person')
    .eq('status', 'pending')
    .order('received_at', { ascending: false })
  return (data as Suggestion[]) ?? []
}

export async function setSuggestionStatus(id: string, status: 'accepted' | 'dismissed'): Promise<void> {
  await supabase.from('task_suggestions').update({ status }).eq('id', id)
}

// Asks the server to read recent Outlook mail and store new proposals.
export async function scanSuggestions(days = 14): Promise<{ added: number; scanned: number; remaining: number }> {
  const { data } = await supabase.auth.getSession()
  const token = data.session?.access_token
  if (!token) throw new Error('Sesión expirada. Vuelve a entrar.')
  const res = await fetch('/api/suggestions-scan', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ days, includeSent: true }),
  })
  const body = (await res.json().catch(() => ({}))) as { added?: number; scanned?: number; remaining?: number; error?: string; missing?: string }
  if (res.ok) return { added: body.added ?? 0, scanned: body.scanned ?? 0, remaining: body.remaining ?? 0 }
  if (body.error === 'not_configured') throw new Error('Falta terminar la configuración de Outlook o de la clave de Claude en Vercel.')
  if (body.error === 'ms_auth_failed') throw new Error('Microsoft rechazó el acceso. Hay que volver a iniciar sesión en /api/ms-auth.')
  if (body.error === 'claude_failed') throw new Error('No se pudo analizar los correos con Claude. Intenta de nuevo.')
  throw new Error(`No se pudo revisar el correo (${res.status}).`)
}
