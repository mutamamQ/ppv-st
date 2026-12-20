'use strict'
// tim-streams.com: public json api (events + 24/7 channels); each stream id -> player page meta tk -> xor'd ticket -> m3u8
const SITE = 'https://tim-streams.com'
const TICKET = 'https://tims-001.servehttp.com/p/' // player falls back to this when the page has no <meta name="tu">
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'
const H = { 'User-Agent': UA, Referer: SITE + '/', Origin: SITE }
const TTL = 60 * 1000
const URL_TTL = 10 * 60 * 1000

function createTim({ fetchImpl = fetch, now = Date.now } = {}) {
  const cache = new Map() // path -> {at, data}
  const urls = new Map() // stream id -> {at, url, headers}

  async function getJson(path) {
    const hit = cache.get(path)
    if (hit && now() - hit.at < TTL) return hit.data
    try {
      const r = await fetchImpl(SITE + '/api/' + path, { headers: H, signal: AbortSignal.timeout(15000) })
      if (!r.ok) throw new Error(`HTTP ${r.status} for ${path}`)
      const data = await r.json()
      cache.set(path, { at: now(), data })
      return data
    } catch (e) { if (hit) return hit.data; throw e }
  }

  const item = (x, ev) => ({
    slug: x.url, name: x.name, logo: /^https?:/.test(x.logo || '') ? x.logo.replace(/&amp;/g, '&') : x.logo ? SITE + x.logo : undefined,
    genre: x.genre, start: ev ? etSec(x.time) : 0,
    streams: (x.streams || []).filter(s => !s.vip).map(s => ({ name: s.name, id: streamId(s.url) })).filter(s => s.id)
  })
  async function events() {
    const d = await getJson('live-upcoming')
    const g = Object.fromEntries((d.genres || []).map(x => [x.id, x.name]))
    return (d.events || []).filter(e => !e.vip).map(e => ({ ...item(e, true), sport: g[e.genre] || '' }))
  }
  async function channels() {
    const d = await getJson('channels')
    const g = Object.fromEntries((d.genres || []).map(x => [x.id, x.name]))
    return (d.channels || []).filter(c => !c.vip).map(c => ({ ...item(c), group: g[c.genre] || '' }))
  }

  async function resolve(id) {
    const hit = urls.get(id)
    if (hit && now() - hit.at < URL_TTL) return hit
    const r = await fetchImpl(`${SITE}/stream/${id}`, { headers: H, signal: AbortSignal.timeout(15000) })
    if (!r.ok) throw new Error(`player ${r.status}`)
    const html = await r.text()
    const tk = meta(html, 'tk')
    if (!tk) throw new Error('no tk in player page')
    const t = await fetchImpl((meta(html, 'tu') || TICKET + tk), { headers: H, signal: AbortSignal.timeout(15000) })
    if (!t.ok) throw new Error(`ticket ${t.status}`)
    const url = unxor(Buffer.from(await t.arrayBuffer()), tk)
    if (!/^https?:\/\/.+\.m3u8/.test(url)) throw new Error('bad ticket')
    const v = { at: now(), url, headers: H }
    urls.set(id, v)
    return v
  }

  return { events, channels, resolve, forget: id => urls.delete(id) }
}

const meta = (html, n) => (html.match(new RegExp(`<meta name="${n}" content="([^"]+)"`)) || [])[1] || ''
const streamId = u => { try { return /^[\w-]{1,80}$/.test(new URL(u).pathname.slice(1)) ? new URL(u).pathname.slice(1) : '' } catch { return '' } }

// ticket: byte0 = r, then b[i] ^ tk[(i-1)%len] ^ ((r+i-1)&255)  (from the player bundle)
function unxor(b, tk) {
  let s = ''
  for (let i = 1; i < b.length; i++) s += String.fromCharCode(b[i] ^ tk.charCodeAt((i - 1) % tk.length) ^ ((b[0] + i - 1) & 255))
  return s
}

// api times are "YYYY-MM-DDTHH:MM" in US eastern time
function etSec(s) {
  const t = Date.parse(s + 'Z')
  if (!t) return 0
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(t).map(x => [x.type, x.value]))
  const off = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - t // et - utc
  return Math.floor((t - off) / 1000)
}

module.exports = createTim()
Object.assign(module.exports, { createTim, unxor, etSec, streamId, UA })
