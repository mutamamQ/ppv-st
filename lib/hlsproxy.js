'use strict'
// generic hls proxy for sources that resolve an id to {url, headers}:
// /<pre>/<id>/index.m3u8 -> variants /<pre>/<id>/v/<b64>.m3u8, segments /<pre>/<id>/s/<b64>.ts
// only urls this router emitted (by origin) can be fetched through v/ and s/
const express = require('express')
const { makeCache } = require('./segcache')

const enc = s => Buffer.from(s, 'utf8').toString('base64url')
const dec = s => { try { return Buffer.from(s, 'base64url').toString('utf8') } catch { return '' } }

function hlsRouter({ pre, resolve, forget = () => {}, fetchImpl = fetch }) {
  const router = express.Router()
  const fc = makeCache()
  const origins = new Set()
  const known = u => { try { return origins.has(new URL(u).origin) } catch { return false } }
  const send = (res, out) => res.set('Content-Type', 'application/vnd.apple.mpegurl').set('Cache-Control', 'no-cache').send(out)
  const drop = r => r.body?.cancel?.().catch(() => {})

  router.use('/' + pre, (req, res, next) => { res.set('Access-Control-Allow-Origin', '*'); next() })

  const rewrite = (text, url, p) => text.split(/\r?\n/).map(l => {
    const abs = u => { const a = new URL(u, url); origins.add(a.origin); return a.href }
    if (!l.trim()) return l
    if (l.startsWith('#')) return l.replace(/URI="([^"]+)"/g, (a, u) => /\.m3u8(\?|$)/.test(u) ? `URI="${p}/v/${enc(abs(u))}.m3u8"` : `URI="${p}/s/${enc(abs(u))}.bin"`)
    const a = abs(l.trim())
    return /\.m3u8$/.test(new URL(a).pathname) ? `${p}/v/${enc(a)}.m3u8` : `${p}/s/${enc(a)}.ts`
  }).join('\n')

  async function get(id, url) {
    for (let i = 0; i < 2; i++) {
      const r = await resolve(id)
      const u = url || r.url
      const res = await fetchImpl(u, { headers: r.headers, signal: AbortSignal.timeout(15000) })
      if (res.ok) return { url: res.url || u, text: await res.text() }
      drop(res)
      if (i || url || res.status >= 500) throw new Error(`playlist ${res.status}`)
      forget(id) // token expired -> re-resolve once
    }
  }

  const ID = '([A-Za-z0-9_-]{1,120})'
  router.get(new RegExp(`^/${pre}/${ID}/index\\.m3u8$`), async (req, res) => {
    const id = dec(req.params[0]), p = `/${pre}/${req.params[0]}`
    try {
      send(res, await fc.playlist(p, async () => { const { url, text } = await get(id); return rewrite(text, url, p) }))
    } catch (e) { res.status(502).type('text/plain').send('upstream error: ' + e.message) }
  })

  router.get(new RegExp(`^/${pre}/${ID}/v/([A-Za-z0-9_-]+)\\.m3u8$`), async (req, res) => {
    const id = dec(req.params[0]), url = dec(req.params[1]), p = `/${pre}/${req.params[0]}`
    if (!known(url)) return res.status(400).type('text/plain').send('bad url')
    try {
      send(res, await fc.playlist(p + url, async () => { const r = await get(id, url); return rewrite(r.text, r.url, p) }))
    } catch (e) { res.status(502).type('text/plain').send('upstream error: ' + e.message) }
  })

  router.get(new RegExp(`^/${pre}/${ID}/s/([A-Za-z0-9_-]+)\\.(\\w+)$`), async (req, res) => {
    const id = dec(req.params[0]), url = dec(req.params[1])
    if (!known(url)) return res.status(400).type('text/plain').send('bad url')
    try {
      const out = await fc.segment(pre + ':' + req.params[1], async () => {
        const r = await resolve(id)
        const up = await fetchImpl(url, { headers: r.headers, signal: AbortSignal.timeout(20000) })
        if (!up.ok) { drop(up); return { ok: false, status: up.status } }
        return { ok: true, ct: up.headers.get('content-type') || 'video/mp2t', buf: Buffer.from(await up.arrayBuffer()) }
      })
      if (out.error) return res.status(502).type('text/plain').send(`upstream returned ${out.error}`)
      res.set('Content-Type', out.ct).set('Content-Length', out.body.length).send(out.body)
    } catch (e) { if (!res.headersSent) res.status(502).type('text/plain').send('upstream error: ' + e.message) }
  })

  return router
}

module.exports = { hlsRouter, enc, dec }
