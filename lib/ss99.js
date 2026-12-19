'use strict'
// streamsports99 source: public cdnlivetv api (events + channels), player page -> tokenised m3u8
const BASES = ['https://api.cdnlivetv.is/api/v1', 'https://api.cdnlivetv.ru/api/v1']
const Q = '?user=cdnlivetv&plan=free'
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'
const TTL = 60 * 1000
const URL_TTL = 30 * 60 * 1000

function createSs99({ fetchImpl = fetch, now = Date.now } = {}) {
  const cache = new Map() // path -> {at, data}
  const urls = new Map() // player url -> {at, url}

  async function getJson(path) {
    const hit = cache.get(path)
    if (hit && now() - hit.at < TTL) return hit.data
    let err
    for (const b of BASES) {
      try {
        const r = await fetchImpl(b + path + Q, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10000) })
        if (!r.ok) throw new Error(`HTTP ${r.status} for ${b + path}`)
        const data = await r.json()
        cache.set(path, { at: now(), data })
        return data
      } catch (e) { err = e }
    }
    if (hit) return hit.data // stale on error
    throw err
  }

  // flat event list: [{gameID, name, sport, tournament, img, start, end, status, channels}]
  async function events() {
    const d = (await getJson('/events/sports/'))['cdn-live-tv'] || {}
    return Object.entries(d).filter(([, v]) => Array.isArray(v)).flatMap(([sport, v]) => v.map(e => ({
      gameID: String(e.gameID),
      name: e.event || [e.homeTeam, e.awayTeam].filter(Boolean).join(' vs '),
      sport, tournament: e.tournament, country: e.country,
      img: e.homeTeam ? e.homeTeamIMG : e.eventIMG || e.homeTeamIMG,
      start: toSec(e.start), end: toSec(e.end), status: e.status,
      channels: (e.channels || []).map(c => ({ name: c.channel_name, url: c.url }))
    })))
  }

  async function channels() {
    return ((await getJson('/channels/')).channels || []).map(c => ({ name: c.name, url: c.url, image: c.image, online: c.status === 'online' }))
  }

  // player page hides the m3u8 as base64url pieces joined in one var; decode them in order
  async function resolve(playerUrl) {
    const hit = urls.get(playerUrl)
    if (hit && now() - hit.at < URL_TTL) return hit.url
    const r = await fetchImpl(playerUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10000) })
    if (!r.ok) throw new Error(`player ${r.status}`)
    const url = playerM3u8(await r.text())
    if (!url) throw new Error('no playlist in player page')
    urls.set(playerUrl, { at: now(), url })
    return url
  }

  return { events, channels, resolve, forget: u => urls.delete(u) }
}

const b64d = s => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')

function playerM3u8(html) {
  const vars = Object.fromEntries([...html.matchAll(/var (\w+)='([^']*)'/g)].map(m => [m[1], m[2]]))
  for (const m of html.matchAll(/var (\w+)=((?:\w+\(\w+\)\+?)+);/g)) {
    const parts = [...m[2].matchAll(/\w+\((\w+)\)/g)].map(x => vars[x[1]])
    if (parts.some(p => p == null)) continue
    const s = parts.map(b64d).join('')
    if (/^https?:\/\/.+\.m3u8/.test(s)) return s
  }
  return null
}

// api times are "YYYY-MM-DD HH:MM", treated as UTC
const toSec = s => (s ? Math.floor(Date.parse(s.replace(' ', 'T') + 'Z') / 1000) || 0 : 0)

module.exports = createSs99()
module.exports.createSs99 = createSs99
module.exports.playerM3u8 = playerM3u8
module.exports.toSec = toSec

// /ss/<b64 player url>/index.m3u8 -> playlist with segments rewritten to /ss/<b64>/s/<b64 seg>.ts
// segments are proxied too since the token may be bound to the resolving ip
function ssRouter(ss = module.exports, fetchImpl = fetch) {
  const express = require('express')
  const router = express.Router()
  const fc = require('./segcache').makeCache()
  const dec = s => { try { const u = Buffer.from(s, 'base64url').toString('utf8'); return /^https:\/\/[\w.-]*cdnlivetv\.\w+\//.test(u) ? u : null } catch { return null } }
  const enc = s => Buffer.from(s, 'utf8').toString('base64url')

  async function playlist(player) {
    for (let i = 0; i < 2; i++) {
      const url = await ss.resolve(player)
      const r = await fetchImpl(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) })
      if (r.ok) return { url, text: await r.text() }
      r.body?.cancel?.().catch(() => {})
      ss.forget(player) // token expired -> re-resolve once
      if (i) throw new Error(`playlist ${r.status}`)
    }
  }

  const rewrite = (text, url, pre) => text.split(/\r?\n/).map(l => {
    if (!l.trim()) return l
    if (l.startsWith('#')) return l.replace(/URI="([^"]+)"/g, (a, u) => `URI="${pre}/s/${enc(new URL(u, url).href)}.bin"`)
    const abs = new URL(l.trim(), url).href
    return /\.m3u8$/.test(new URL(abs).pathname) ? `${pre}/v/${enc(abs)}.m3u8` : `${pre}/s/${enc(abs)}.ts`
  }).join('\n')
  const send = (res, out) => res.set('Content-Type', 'application/vnd.apple.mpegurl').set('Cache-Control', 'no-cache').send(out)

  router.get(/^\/ss\/([A-Za-z0-9_-]+)\/index\.m3u8$/, async (req, res) => {
    const player = dec(req.params[0])
    if (!player) return res.status(400).type('text/plain').send('bad url')
    try {
      const out = await fc.playlist('ss:' + req.params[0], async () => {
        const { url, text } = await playlist(player)
        return rewrite(text, url, `/ss/${req.params[0]}`)
      })
      send(res, out)
    } catch (e) { res.status(502).type('text/plain').send('upstream error: ' + e.message) }
  })

  router.get(/^\/ss\/([A-Za-z0-9_-]+)\/v\/([A-Za-z0-9_-]+)\.m3u8$/, async (req, res) => {
    const url = dec(req.params[1])
    if (!url) return res.status(400).type('text/plain').send('bad url')
    try {
      const r = await fetchImpl(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) })
      if (!r.ok) { r.body?.cancel?.().catch(() => {}); return res.status(502).type('text/plain').send(`upstream returned ${r.status}`) }
      send(res, rewrite(await r.text(), url, `/ss/${req.params[0]}`))
    } catch (e) { res.status(502).type('text/plain').send('upstream error: ' + e.message) }
  })

  router.get(/^\/ss\/([A-Za-z0-9_-]+)\/s\/([A-Za-z0-9_-]+)\.(\w+)$/, async (req, res) => {
    const url = dec(req.params[1])
    if (!url) return res.status(400).type('text/plain').send('bad url')
    try {
      const out = await fc.segment('ss:' + req.params[1], async () => {
        const r = await fetchImpl(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) })
        if (!r.ok) { r.body?.cancel?.().catch(() => {}); return { ok: false, status: r.status } }
        const buf = Buffer.from(await r.arrayBuffer())
        return { ok: true, ct: r.headers.get('content-type') || 'video/mp2t', buf }
      })
      if (out.error) return res.status(502).type('text/plain').send(`upstream returned ${out.error}`)
      res.set('Content-Type', out.ct).set('Content-Length', out.body.length).send(out.body)
    } catch (e) { if (!res.headersSent) res.status(502).type('text/plain').send('upstream error: ' + e.message) }
  })

  return router
}
module.exports.ssRouter = ssRouter
