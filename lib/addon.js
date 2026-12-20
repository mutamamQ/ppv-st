const { addonBuilder } = require('stremio-addon-sdk')
const ss = require('./ss99')
const huhu = require('./huhu')
const timsrc = require('./tim')
const ntvsrc = require('./ntv')

const HU_COUNTRIES = ['Turkey', 'Albania', 'Arabia', 'Balkans', 'Bulgaria', 'Croatia', 'France', 'France Sport', 'Germany', 'Italy', 'Netherlands', 'Poland', 'Portugal', 'Romania', 'Russia', 'Spain', 'United Kingdom']

// ppv.st streams are blocked for this server's IP (CDN 404), so its catalogs are hidden by default; set ENABLE_PPV=1 to show them again
const PPV_ON = process.env.ENABLE_PPV === '1'
// ss99 upstream refuses playback outside its own embed, so its catalogs are hidden by default; set ENABLE_SS99=1 to show them again
const SS99_ON = process.env.ENABLE_SS99 === '1'

const manifest = {
  id: 'org.ppvst.live',
  version: '0.1.0',
  name: PPV_ON ? 'ppv.st' : 'Live Sports & TV',
  description: 'Live sports and PPV streams from ppv.st, tim-streams and ntv.st, plus huhu.to live TV channels: events happening now, upcoming, and 24/7 channels.',
  resources: ['catalog', 'meta', 'stream'],
  types: ['tv'],
  idPrefixes: [...(PPV_ON ? ['ppv:'] : []), ...(SS99_ON ? ['ss99:'] : []), 'huhu:', 'tim:', 'ntv:'],
  catalogs: [
    ...(PPV_ON ? [{ type: 'tv', id: 'ppv-live', name: 'Live Now', extra: [{ name: 'search', isRequired: false }, { name: 'genre', isRequired: false }, { name: 'skip' }] }] : []),
    ...(PPV_ON ? [{ type: 'tv', id: 'ppv-always', name: '24/7 Channels' }] : []),
    ...(PPV_ON ? [{ type: 'tv', id: 'ppv-category', name: 'By Category', extra: [{ name: 'genre', isRequired: true }, { name: 'skip' }] }] : []),
    ...(SS99_ON ? [{ type: 'tv', id: 'ss99-events', name: 'StreamSports99 Events', extra: [{ name: 'search', isRequired: false }, { name: 'skip' }] },
      { type: 'tv', id: 'ss99-channels', name: 'StreamSports99 Channels', extra: [{ name: 'search', isRequired: false }, { name: 'skip' }] }] : []),
    { type: 'tv', id: 'tim-events', name: 'TimStreams Events', extra: [{ name: 'search', isRequired: false }, { name: 'skip' }] },
    { type: 'tv', id: 'tim-channels', name: 'TimStreams Channels', extra: [{ name: 'search', isRequired: false }, { name: 'skip' }] },
    { type: 'tv', id: 'ntv-events', name: 'NTV Events', extra: [{ name: 'search', isRequired: false }, { name: 'genre', isRequired: false }, { name: 'skip' }] },
    { type: 'tv', id: 'huhu-tr', name: 'HUHU Turkey', extra: [{ name: 'skip' }] }, // no search: huhu-live search already ranks Turkey first
    { type: 'tv', id: 'huhu-live', name: 'HUHU Live TV', extra: [{ name: 'search', isRequired: false }, { name: 'genre', isRequired: false, options: HU_COUNTRIES }, { name: 'skip' }] }
  ],
  behaviorHints: { configurable: false, configurationRequired: false }
}

const PAGE = 100
const LEAD = 15 * 60

// api.getStreams() -> [{category, streams:[...]}]; flatten keeping category order
const flatten = groups => (groups || []).flatMap(g => (g.streams || []).map(s => ({ ...s, category_name: s.category_name || g.category })))

const isLive = (s, now) => !!s.always_live || !s.ends_at || (now >= s.starts_at && now <= s.ends_at)
const isListed = (s, now) => !!s.always_live || !s.ends_at || (now >= s.starts_at - LEAD && now <= s.ends_at)

function releaseInfo(s, now) {
  if (s.always_live) return '24/7'
  if (isLive(s, now)) return 'LIVE'
  return 'Starts ' + new Date(s.starts_at * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
}

const toMeta = (s, now) => ({
  id: 'ppv:' + s.uri_name,
  type: 'tv',
  name: s.name,
  poster: s.poster,
  posterShape: 'landscape',
  description: [s.category_name, s.source_tag, s.tag].filter(Boolean).join(' · '),
  releaseInfo: releaseInfo(s, now),
  genres: [s.category_name],
  behaviorHints: { defaultVideoId: 'ppv:' + s.uri_name }
})

function sortLive(list, now) {
  const live = list.filter(s => isLive(s, now) && (s.always_live || s.starts_at <= now))
  const up = list.filter(s => !live.includes(s))
  live.sort((a, b) => (b.viewers || 0) - (a.viewers || 0))
  up.sort((a, b) => a.starts_at - b.starts_at)
  return [...live, ...up]
}

// streamsports99: events with channels from a week before start to end, channels that are online
const SS_LEAD = 7 * 24 * 3600 // the API only attaches channels to a few events, so look a week ahead or the row is usually empty
const ssB64 = s => Buffer.from(s, 'utf8').toString('base64url')
const ssUrl = (baseUrl, player) => baseUrl + '/ss/' + ssB64(player) + '/index.m3u8'
const ssEvMeta = (e, t) => ({
  id: 'ss99:ev:' + e.gameID, type: 'tv', name: e.name, poster: e.img, posterShape: 'landscape',
  description: [e.sport, e.tournament, e.country].filter(Boolean).join(' · '),
  releaseInfo: t >= e.start ? 'LIVE' : 'Starts ' + new Date(e.start * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
  genres: [e.sport], behaviorHints: { defaultVideoId: 'ss99:ev:' + e.gameID }
})
const ssChMeta = c => ({
  id: 'ss99:ch:' + ssB64(c.name), type: 'tv', name: c.name, poster: c.image || undefined, posterShape: 'landscape',
  releaseInfo: c.online ? '24/7' : 'offline', genres: ['Channels'], behaviorHints: { defaultVideoId: 'ss99:ch:' + ssB64(c.name) }
})

async function ssCatalog(ss, id, extra, t) {
  const q = extra.search ? String(extra.search).toLowerCase() : ''
  let metas
  if (id === 'ss99-events') {
    const list = (await ss.events()).filter(e => e.channels.length && t >= e.start - SS_LEAD && t <= e.end && !/CANC|FT|POST/.test(e.status))
    list.sort((a, b) => a.start - b.start)
    metas = list.filter(e => !q || [e.name, e.sport, e.tournament].some(v => String(v || '').toLowerCase().includes(q))).map(e => ssEvMeta(e, t))
  } else { // search also lists offline channels (marked), so a name search never comes back empty-handed
    const list = (await ss.channels()).filter(c => (q ? c.name.toLowerCase().includes(q) : c.online))
    metas = list.sort((a, b) => b.online - a.online).map(ssChMeta)
  }
  const skip = parseInt(extra.skip) || 0
  return { metas: metas.slice(skip, skip + PAGE) }
}

async function ssStreams(ss, id, baseUrl) {
  let chans = []
  if (id.startsWith('ss99:ev:')) {
    const e = (await ss.events()).find(x => 'ss99:ev:' + x.gameID === id)
    chans = e ? e.channels : []
  } else if (id.startsWith('ss99:ch:')) {
    const name = Buffer.from(id.slice(8), 'base64url').toString('utf8')
    chans = (await ss.channels()).filter(c => c.name === name)
  }
  return { streams: chans.map(c => ({ name: 'StreamSports99', title: c.name, url: ssUrl(baseUrl, c.url), behaviorHints: { notWebReady: true, bingeGroup: 'ss99-' + c.name } })) }
}

// huhu.to: one 'tv' meta per channel (country + name without quality/source suffix), variants become streams
const huId = g => 'huhu:' + Buffer.from(g.key, 'utf8').toString('base64url')
const hhmm = t => new Date(t).toISOString().slice(11, 16)
function huMeta(g, t) {
  const { cur, next } = huhu.nowNext(g.items, t)
  return {
    id: huId(g), type: 'tv', name: g.name, posterShape: 'landscape', genres: [g.country].filter(Boolean),
    releaseInfo: cur ? 'Now: ' + cur.title : g.country,
    description: [g.country + ' · ' + g.items.length + ' source' + (g.items.length > 1 ? 's' : ''),
      cur && `Now: ${cur.title} (${hhmm(cur.start)}–${hhmm(cur.end)} UTC)`, next && `Next: ${next.title} (${hhmm(next.start)} UTC)`].filter(Boolean).join('\n'),
    behaviorHints: { defaultVideoId: huId(g) }
  }
}

async function huCatalog(hu, id, extra, t) {
  let list = await hu.groups()
  const country = id === 'huhu-tr' ? 'Turkey' : extra.genre
  if (country) list = list.filter(g => g.country === country)
  const q = extra.search ? huhu.fold(extra.search).trim() : ''
  if (q) {
    const words = q.split(/\s+/)
    const n = huhu.fold
    list = list.filter(g => words.every(w => g.search.includes(w)))
      .map(g => ({ g, s: (n(g.name).startsWith(q) ? 0 : 4) + (g.country === 'Turkey' ? 0 : 2) + (n(g.name) === q ? 0 : 1) }))
      .sort((a, b) => a.s - b.s || a.g.rank - b.g.rank).map(x => x.g)
  } else if (!country) list = [...list].sort((a, b) => (a.country === 'Turkey' ? 0 : 1) - (b.country === 'Turkey' ? 0 : 1) || a.rank - b.rank)
  const skip = parseInt(extra.skip) || 0
  return { metas: list.slice(skip, skip + PAGE).map(g => huMeta(g, t * 1000)) }
}

const huGroup = async (hu, id) => (await hu.groups()).find(g => huId(g) === id)

async function huStreams(hu, id, baseUrl) {
  const g = await huGroup(hu, id)
  if (!g) return { streams: [] }
  return {
    streams: g.items.map(i => ({
      name: 'HUHU',
      title: i.full + (i.src ? ' · source ' + i.src : ''),
      url: baseUrl + '/hu/' + i.id + '/index.m3u8',
      behaviorHints: { bingeGroup: 'huhu-' + i.id, ...(/HEVC|H\.?265/i.test(i.name) ? { notWebReady: true } : {}) }
    }))
  }
}

// tim-streams: events (US eastern times) shown from 6h before start until 6h after, plus 24/7 channels
const TIM_LEAD = 6 * 3600, TIM_LEN = 6 * 3600
const b64 = s => Buffer.from(s, 'utf8').toString('base64url')
const startInfo = (start, t) => !start || t >= start ? 'LIVE' : 'Starts ' + new Date(start * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
const timMeta = (x, t) => ({
  id: 'tim:' + (x.sport != null ? 'ev:' : 'ch:') + x.slug, type: 'tv', name: x.name, poster: x.logo, posterShape: 'landscape',
  description: [x.sport || x.group, x.streams.map(s => s.name).join(', ')].filter(Boolean).join(' · '),
  releaseInfo: x.sport != null ? startInfo(x.start, t) : '24/7', genres: [x.sport || x.group].filter(Boolean),
  behaviorHints: { defaultVideoId: 'tim:' + (x.sport != null ? 'ev:' : 'ch:') + x.slug }
})
const has = (q, ...v) => !q || v.some(x => String(x || '').toLowerCase().includes(q))

async function timCatalog(tim, id, extra, t) {
  const q = extra.search ? String(extra.search).toLowerCase() : ''
  let list
  if (id === 'tim-events') list = (await tim.events()).filter(e => e.streams.length && t >= e.start - TIM_LEAD && t <= e.start + TIM_LEN && has(q, e.name, e.sport)).sort((a, b) => a.start - b.start)
  else list = (await tim.channels()).filter(c => c.streams.length && has(q, c.name, c.group))
  const skip = parseInt(extra.skip) || 0
  return { metas: list.slice(skip, skip + PAGE).map(x => timMeta(x, t)) }
}

const timFind = async (tim, id) => id.startsWith('tim:ev:') ? (await tim.events()).find(e => 'tim:ev:' + e.slug === id) : (await tim.channels()).find(c => 'tim:ch:' + c.slug === id)

async function timStreams(tim, id, baseUrl) {
  const x = await timFind(tim, id)
  return { streams: (x ? x.streams : []).map(s => ({ name: 'TimStreams', title: s.name, url: baseUrl + '/tim/' + b64(s.id) + '/index.m3u8', behaviorHints: { notWebReady: true, bingeGroup: 'tim-' + s.name } })) }
}

// ntv.st (falcon server): live and upcoming matches with direct hls sources
const ntvMeta = (m, t) => ({
  id: 'ntv:' + m.id, type: 'tv', name: m.name, posterShape: 'landscape',
  description: [m.sport, m.tournament].filter(Boolean).join(' · '),
  releaseInfo: m.live ? 'LIVE' : startInfo(m.start, t), genres: [m.sport].filter(Boolean),
  behaviorHints: { defaultVideoId: 'ntv:' + m.id }
})

async function ntvCatalog(ntv, extra, t) {
  const q = extra.search ? String(extra.search).toLowerCase() : ''
  const list = (await ntv.events()).filter(m => (!extra.genre || m.sport === extra.genre) && has(q, m.name, m.sport, m.tournament))
  list.sort((a, b) => (b.live - a.live) || /^E-/.test(a.sport) - /^E-/.test(b.sport) || a.start - b.start) // real sports before e-sports
  const skip = parseInt(extra.skip) || 0
  return { metas: list.slice(skip, skip + PAGE).map(m => ntvMeta(m, t)) }
}

async function ntvStreams(ntv, id, baseUrl) {
  const m = (await ntv.events()).find(x => 'ntv:' + x.id === id)
  return { streams: (m ? m.streams : []).map((s, i) => ({ name: 'NTV', title: s.name, url: baseUrl + '/ntv/' + b64(m.id + '~' + i) + '/index.m3u8', behaviorHints: { notWebReady: true, bingeGroup: 'ntv-' + s.name } })) }
}

function buildAddon({ api, resolvePlaylist, baseUrl, now = () => Date.now() / 1000, ss: ssApi = ss, hu = huhu, tim = timsrc, ntv = ntvsrc }) {
  const builder = new addonBuilder(manifest)

  builder.defineCatalogHandler(async ({ type, id, extra = {} }) => {
    if (type === 'tv' && id.startsWith('tim-')) {
      try { return await timCatalog(tim, id, extra, now()) } catch (e) { console.warn('tim: catalog failed: ' + e.message); return { metas: [] } }
    }
    if (type === 'tv' && id === 'ntv-events') {
      try { return await ntvCatalog(ntv, extra, now()) } catch (e) { console.warn('ntv: catalog failed: ' + e.message); return { metas: [] } }
    }
    if (type === 'tv' && id.startsWith('huhu-')) {
      try { return await huCatalog(hu, id, extra, now()) } catch (e) { console.warn('huhu: catalog failed: ' + e.message); return { metas: [] } }
    }
    if (type !== 'tv') return { metas: [] }
    if (SS99_ON && id.startsWith('ss99-')) {
      try { return await ssCatalog(ssApi, id, extra, now()) } catch (e) { console.warn('ss99: catalog failed: ' + e.message); return { metas: [] } }
    }
    const t = now()
    let list = flatten(await api.getStreams())
    if (id === 'ppv-always') list = list.filter(s => s.always_live)
    else if (id === 'ppv-live' || id === 'ppv-category') {
      list = sortLive(list.filter(s => isListed(s, t)), t)
      if (id === 'ppv-category' && !extra.genre) return { metas: [] }
    } else return { metas: [] }
    if (extra.genre) list = list.filter(s => s.category_name === extra.genre)
    if (extra.search) {
      const q = String(extra.search).toLowerCase()
      list = list.filter(s => [s.name, s.tag, s.source_tag, s.category_name].some(v => String(v || '').toLowerCase().includes(q)))
    }
    const skip = parseInt(extra.skip) || 0
    return { metas: list.slice(skip, skip + PAGE).map(s => toMeta(s, t)) }
  })

  // every id needs a meta or Stremio opens an empty page with no sources
  builder.defineMetaHandler(async ({ type, id }) => {
    if (type !== 'tv') return { meta: null }
    const t = now()
    try {
      if (id.startsWith('huhu:')) { const g = await huGroup(hu, id); return { meta: g ? huMeta(g, t * 1000) : null } }
      if (id.startsWith('tim:')) { const x = await timFind(tim, id); return { meta: x ? timMeta(x, t) : null } }
      if (id.startsWith('ntv:')) { const m = (await ntv.events()).find(x => 'ntv:' + x.id === id); return { meta: m ? ntvMeta(m, t) : null } }
      if (SS99_ON && id.startsWith('ss99:ev:')) { const e = (await ssApi.events()).find(x => 'ss99:ev:' + x.gameID === id); return { meta: e ? ssEvMeta(e, t) : null } }
      if (SS99_ON && id.startsWith('ss99:ch:')) { const name = Buffer.from(id.slice(8), 'base64url').toString('utf8'); const c = (await ssApi.channels()).find(x => x.name === name); return { meta: ssChMeta(c || { name, online: true }) } }
      if (id.startsWith('ppv:')) { const s = flatten(await api.getStreams()).find(x => x.uri_name === id.slice(4)); return { meta: s ? toMeta(s, t) : { id, type: 'tv', name: id.slice(4) } } }
    } catch (e) { console.warn('meta failed for ' + id + ': ' + e.message) }
    return { meta: null }
  })

  builder.defineStreamHandler(async ({ type, id }) => {
    if (id.startsWith('tim:')) {
      try { return await timStreams(tim, id, baseUrl) } catch (e) { console.warn('tim: streams failed: ' + e.message); return { streams: [] } }
    }
    if (id.startsWith('ntv:')) {
      try { return await ntvStreams(ntv, id, baseUrl) } catch (e) { console.warn('ntv: streams failed: ' + e.message); return { streams: [] } }
    }
    if (id.startsWith('huhu:')) {
      try { return await huStreams(hu, id, baseUrl) } catch (e) { console.warn('huhu: streams failed: ' + e.message); return { streams: [] } }
    }
    if (SS99_ON && id.startsWith('ss99:')) {
      try { return await ssStreams(ssApi, id, baseUrl) } catch (e) { console.warn('ss99: streams failed: ' + e.message); return { streams: [] } }
    }
    if (!id.startsWith('ppv:')) return { streams: [] }
    const uri = id.slice(4)
    try {
      await resolvePlaylist(uri)
    } catch (e) {
      console.warn(`ppv: resolve failed for ${uri}: ${e.message}`)
      return { streams: [] }
    }
    // category/source for labels; best-effort, not fatal
    let s = {}
    try { s = flatten(await api.getStreams()).find(x => x.uri_name === uri) || {} } catch {}
    const t = now()
    return {
      streams: [
        {
          name: 'ppv.st',
          title: (s.source_tag || uri) + ' · ' + (!s.uri_name || isLive(s, t) ? 'LIVE' : 'stream'),
          url: baseUrl + '/p/' + encodeURIComponent(uri) + '/master.m3u8',
          behaviorHints: { notWebReady: true, bingeGroup: 'ppvst-' + (s.category_name || 'live') }
        },
        { name: 'ppv.st web', title: 'Open in browser', externalUrl: 'https://ppv.st/live/' + encodeURIComponent(uri) }
      ]
    }
  })

  return builder
}

module.exports = { buildAddon, manifest }
