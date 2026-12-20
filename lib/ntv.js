'use strict'
// ntv.st: /api/get-matches per server. only "falcon" is usable from the vps: its sources wrap a plain m3u8 in
// livelive24.com/test.html?url=<m3u8>, played by player.787200.com (some cdns check that referer).
// raptor = streamer.st (ppv.st cdn, blocks this ip), titan = cdnlivetv (same outage as ss99), phoenix = dlhd (turnstile)
const SITE = 'https://ntv.st'
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'
const PH = { 'User-Agent': UA, Referer: 'https://player.787200.com/', Origin: 'https://player.787200.com' }
const TTL = 60 * 1000

function createNtv({ fetchImpl = fetch, now = Date.now } = {}) {
  let hit = null // {at, list}

  async function events() {
    if (hit && now() - hit.at < TTL) return hit.list
    try {
      const r = await fetchImpl(`${SITE}/api/get-matches?server=falcon&type=both`, { headers: { 'User-Agent': UA, Referer: SITE + '/' }, signal: AbortSignal.timeout(15000) })
      if (!r.ok) throw new Error(`HTTP ${r.status} for get-matches`)
      const d = await r.json()
      const list = (d.all || []).map(m => ({
        id: String(m.id), name: m.title, sport: m.category, tournament: m.tournament,
        start: Math.floor((m.date || 0) / 1000), live: !!m.live,
        streams: (m.sources || []).map(s => ({ name: s.channelName || s.source, url: inner(s.url) })).filter(s => s.url)
      })).filter(m => m.streams.length)
      hit = { at: now(), list }
      return list
    } catch (e) { if (hit) return hit.list; throw e }
  }

  // stream key = "<match id>~<index>", resolved from the cached list (tokens in the urls last hours)
  async function resolve(key) {
    const i = key.lastIndexOf('~')
    const m = (await events()).find(x => x.id === key.slice(0, i))
    const s = m && m.streams[Number(key.slice(i + 1))]
    if (!s) throw new Error('stream gone')
    return { url: s.url, headers: PH }
  }

  return { events, resolve, forget: () => { hit = null } }
}

function inner(u) {
  try { const x = new URL(u).searchParams.get('url') || ''; return /^https?:\/\/.+/.test(x) ? x : '' } catch { return '' }
}

module.exports = createNtv()
Object.assign(module.exports, { createNtv, inner, UA })
