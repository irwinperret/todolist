// One-time Microsoft sign-in used to let the app READ your Outlook mail (Mail.Read
// only, no sending, no changes). Open /api/ms-auth in the browser, sign in with the
// Outlook / Hotmail account and accept. The page that comes back shows a refresh
// token: paste it into the MS_REFRESH_TOKEN variable in Vercel (it is never stored
// by this page). Needs MS_CLIENT_ID and MS_CLIENT_SECRET in Vercel (from the app
// registered in Microsoft Entra, see the setup steps).

const AUTH = 'https://login.microsoftonline.com/common/oauth2/v2.0'
const SCOPE = 'offline_access Mail.Read'

const html = (body: string, status = 200) =>
  new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui;max-width:640px;margin:2rem auto;padding:0 1rem">${body}</body>`, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  })

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

export async function GET(request: Request) {
  const clientId = process.env.MS_CLIENT_ID
  const secret = process.env.MS_CLIENT_SECRET
  if (!clientId || !secret) return html('<h2>Falta configurar</h2><p>Agrega MS_CLIENT_ID y MS_CLIENT_SECRET en Vercel y vuelve a desplegar.</p>', 503)

  const url = new URL(request.url)
  const redirectUri = `${url.origin}/api/ms-auth`
  const code = url.searchParams.get('code')
  const err = url.searchParams.get('error_description') || url.searchParams.get('error')

  if (err) return html(`<h2>Microsoft respondió con un error</h2><p>${esc(err)}</p>`, 400)

  if (!code) {
    const q = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      response_mode: 'query',
      scope: SCOPE,
      prompt: 'select_account',
    })
    return Response.redirect(`${AUTH}/authorize?${q.toString()}`, 302)
  }

  const res = await fetch(`${AUTH}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: secret,
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      scope: SCOPE,
    }),
  })
  const data = (await res.json().catch(() => ({}))) as { refresh_token?: string; error_description?: string }
  if (!res.ok || !data.refresh_token) {
    return html(`<h2>No se pudo completar</h2><p>${esc(data.error_description ?? `Error ${res.status}`)}</p>`, 400)
  }
  return html(
    `<h2>Listo</h2><p>Copia este valor completo y pégalo en Vercel como <b>MS_REFRESH_TOKEN</b> (Settings, Environment Variables). Después vuelve a desplegar. No lo compartas con nadie.</p><textarea readonly rows="8" style="width:100%;font-size:12px" onclick="this.select()">${esc(data.refresh_token)}</textarea>`,
  )
}
