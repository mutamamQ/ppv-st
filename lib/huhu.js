'use strict'
// huhu.to live tv (mhub addon, not stremio format): channel catalog + resolve -> tokenised hls (often plain http)
const BASE = 'https://huhu.to/live'
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'
const TTL = 5 * 60 * 1000
const URL_TTL = 10 * 60 * 1000
const PAGE = 300
const PAR = 8

function createHuhu({ fetchImpl = fetch, now = Date.now } = {}) {
  let cache = null // {at, list, groups}
  let pending = null
  const urls = new Map() // id -> {at, url, headers}
  const origins = new Set() // upstream origins seen in resolves; the proxy only fetches these

  async function getJson(url) {
    const r = await fetchImpl(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) })
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`)
    return r.json()
  }
  const page = c => getJson(`${BASE}/catalog/live/channels.json?sort=trending${c ? '&cursor=' + c : ''}`)

  // cursor is a numeric offset, so fetch the remaining pages in parallel batches
  async function fetchAll() {
    const first = await page(0)
    const list = [...(first.items || [])]
    let next = first.nextCursor
    if (next && !/^\d+$/.test(String(next))) { // opaque cursor: sequential
      while (next) { const p = await page(next); list.push(...(p.items || [])); next = p.nextCursor }
      return list
    }
    let off = Number(next) || 0
    while (off) {
      const pages = await Promise.all(Array.from({ length: PAR }, (_, i) => page(off + i * PAGE)))
      let done = false
      for (const p of pages) { list.push(...(p.items || [])); if (!p.nextCursor) { done = true; break } }
      off = done ? 0 : off + PAR * PAGE
    }
    const seen = new Set()
    return list.filter(i => i && i.id && !seen.has(i.id) && seen.add(i.id))
  }

  function refresh() {
    pending ??= fetchAll().then(list => { cache = { at: now(), list, groups: groupChannels(list) }; return cache }).finally(() => { pending = null })
    return pending
  }

  // stale-while-revalidate: serve the old list while a refresh runs
  async function load() {
    if (cache && now() - cache.at < TTL) return cache
    if (cache) { refresh().catch(e => console.warn('huhu: refresh failed: ' + e.message)); return cache }
    return refresh()
  }

  async function resolve(id) {
    const hit = urls.get(id)
    if (hit && now() - hit.at < URL_TTL) return hit
    const d = await getJson(`${BASE}/resolve?url=${encodeURIComponent(`${BASE}/play/${id}`)}`)
    if (!d || !/^https?:\/\//.test(d.url || '')) throw new Error('no url from resolve')
    const v = { at: now(), url: d.url, headers: d.headers && typeof d.headers === 'object' ? d.headers : {} }
    urls.set(id, v)
    origins.add(new URL(d.url).origin)
    return v
  }

  return {
    channels: async () => (await load()).list,
    groups: async () => (await load()).groups,
    resolve, forget: id => urls.delete(id), warm: () => refresh(),
    known: u => { try { return origins.has(new URL(u).origin) } catch { return false } }
  }
}

// "4K TR: TRT SPOR HD (1)" -> full "TRT SPOR HD", base "TRT SPOR", src "1"
const QUAL = /\s+(?:F?HD\+?|SD|UHD|[48]K|HEVC|H\.?265|\(H265\)|RAW|HQ|\(?\d{3,4}P(?:\s?FEED)?\)?|50 ?FPS|\(BACKUP(?: \d+)?\)|BACKUP|\(TURKEY\))$/i
function parseName(name) {
  const m = String(name || '').trim().match(/^(.*?)\s*\((\d+)\)$/)
  const full = (m ? m[1] : String(name || '')).replace(/^4K\s+TR:\s*/i, '').replace(/\s+/g, ' ').trim()
  let base = full, b
  while ((b = base.replace(QUAL, '')) !== base && b) base = b
  return { full, base, src: m ? m[2] : '' }
}

const fold = s => String(s || '').toLocaleLowerCase('tr').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ı/g, 'i')

// group variants of one channel (same country + base name), keeping trending order
function groupChannels(list) {
  const map = new Map()
  list.forEach((c, rank) => {
    const p = parseName(c.name)
    const tag = (c.tags || [])[0] || ''
    const key = tag + '|' + p.base.toUpperCase()
    let g = map.get(key)
    if (!g) map.set(key, g = { key, name: p.base, country: tag, rank, items: [] })
    g.items.push({ ...c, ...p })
  })
  for (const g of map.values()) g.search = fold(g.name + ' ' + g.items.map(i => i.full).join(' '))
  return [...map.values()]
}

const nowNext = (items, t) => {
  for (const i of items) {
    const epg = (i.epg || []).map(e => ({ title: e.title, start: Date.parse(e.start), end: Date.parse(e.end) })).filter(e => e.title && !/^no data$/i.test(e.title) && e.end > t)
    const cur = epg.find(e => e.start <= t)
    if (cur) return { cur, next: epg.find(e => e.start >= cur.end) }
  }
  return {}
}

module.exports = createHuhu()
Object.assign(module.exports, { createHuhu, parseName, groupChannels, nowNext, fold, UA })

// /hu/<id>/index.m3u8 -> playlist with variants as /hu/<id>/v/<b64>.m3u8 and segments as /hu/<id>/s/<b64>.ts
// everything goes through here so plain-http upstreams become https via the tunnel
function huRouter(hu = module.exports, fetchImpl = fetch) {
  const express = require('express')
  const { Readable } = require('node:stream')
  const router = express.Router()
  const fc = require('./segcache').makeCache()
  const enc = s => Buffer.from(s, 'utf8').toString('base64url')
  const dec = s => { try { return Buffer.from(s, 'base64url').toString('utf8') } catch { return '' } }
  const hdrs = r => ({ 'User-Agent': UA, ...r.headers })

  router.use('/hu', (req, res, next) => { res.set('Access-Control-Allow-Origin', '*'); next() })

  const rewrite = (text, url, pre) => text.split(/\r?\n/).map(l => {
    if (!l.trim()) return l
    if (l.startsWith('#')) return l.replace(/URI="([^"]+)"/g, (a, u) => `URI="${pre}/s/${enc(new URL(u, url).href)}.bin"`)
    const abs = new URL(l.trim(), url).href
    return /\.m3u8$/.test(new URL(abs).pathname) ? `${pre}/v/${enc(abs)}.m3u8` : `${pre}/s/${enc(abs)}.ts`
  }).join('\n')
  const send = (res, out) => res.set('Content-Type', 'application/vnd.apple.mpegurl').set('Cache-Control', 'no-cache').send(out)
  const drop = r => r.body?.cancel?.().catch(() => {})

  // fetch a playlist; on 4xx the token probably expired, so re-resolve once
  async function playlist(id, url) {
    for (let i = 0; i < 2; i++) {
      const r = await hu.resolve(id)
      const u = url || r.url
      if (url && !hu.known(url)) throw new Error('foreign url')
      const res = await fetchImpl(u, { headers: hdrs(r), signal: AbortSignal.timeout(15000) })
      if (res.ok) return { url: res.url || u, text: await res.text() }
      drop(res)
      if (i || res.status >= 500) throw new Error(`playlist ${res.status}`)
      hu.forget(id)
      if (url) throw new Error(`playlist ${res.status}`) // variant urls carry the old token
    }
  }

  const ID = '([0-9A-Za-z_-]{1,40})'
  router.get(new RegExp(`^/hu/${ID}/index\\.m3u8$`), async (req, res) => {
    try {
      const out = await fc.playlist('hu:' + req.params[0], async () => {
        const { url, text } = await playlist(req.params[0])
        return rewrite(text, url, `/hu/${req.params[0]}`)
      })
      send(res, out)
    } catch (e) { res.status(502).type('text/plain').send('upstream error: ' + e.message) }
  })

  router.get(new RegExp(`^/hu/${ID}/v/([A-Za-z0-9_-]+)\\.m3u8$`), async (req, res) => {
    try {
      const { url, text } = await playlist(req.params[0], dec(req.params[1]))
      send(res, rewrite(text, url, `/hu/${req.params[0]}`))
    } catch (e) { res.status(502).type('text/plain').send('upstream error: ' + e.message) }
  })

  router.get(new RegExp(`^/hu/${ID}/s/([A-Za-z0-9_-]+)\\.(\\w+)$`), async (req, res) => {
    const id = req.params[0], url = dec(req.params[1])
    try {
      const out = await fc.segment('hu:' + req.params[1], async () => {
        const r = await hu.resolve(id)
        if (!hu.known(url)) return { ok: false, status: 400 }
        const up = await fetchImpl(url, { headers: hdrs(r), signal: AbortSignal.timeout(20000) })
        if (!up.ok) {
          drop(up)
          if (up.status < 500) hu.forget(id)
          return { ok: false, status: up.status }
        }
        const buf = Buffer.from(await up.arrayBuffer())
        return { ok: true, ct: up.headers.get('content-type') || 'video/mp2t', buf }
      })
      if (out.error) return res.status(out.error === 400 ? 400 : 502).type('text/plain').send(out.error === 400 ? 'bad url' : `upstream returned ${out.error}`)
      res.set('Content-Type', out.ct).set('Content-Length', out.body.length).send(out.body)
    } catch (e) { if (!res.headersSent) res.status(502).type('text/plain').send('upstream error: ' + e.message) }
  })

  return router
}
module.exports.huRouter = huRouter
