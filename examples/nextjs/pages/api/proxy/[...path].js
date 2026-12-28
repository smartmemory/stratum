// Forward same-origin requests to the standalone Stratum UI server.
export default async function handler(req, res) {
  const STRATUM_URL = process.env.STRATUM_API_URL
  if (!STRATUM_URL) return res.status(503).json({ error: { message: 'Set STRATUM_API_URL to your local Stratum UI server.' } })
  if (req.method === 'POST' && !req.headers['content-type']?.startsWith('application/json')) {
    return res.status(415).json({ error: { message: 'A gate decision requires JSON.' } })
  }
  const path = req.query.path.map(encodeURIComponent).join('/')
  const url = `${STRATUM_URL}/api/${path}`

  const fetchRes = await fetch(url, {
    method: req.method,
    headers: { 'Content-Type': 'application/json' },
    body: ['POST', 'PUT', 'PATCH'].includes(req.method)
      ? JSON.stringify(req.body)
      : undefined,
  })

  const body = await fetchRes.text()
  res.status(fetchRes.status)
  res.setHeader('Content-Type', fetchRes.headers.get('content-type') || 'application/json')
  res.end(body)
}
