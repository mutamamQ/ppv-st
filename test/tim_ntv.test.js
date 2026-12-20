const test = require('node:test')
const assert = require('node:assert')
const express = require('express')
const { createTim, unxor, etSec } = require('../lib/tim')
const { createNtv } = require('../lib/ntv')
const { hlsRouter } = require('../lib/hlsproxy')
const { buildAddon } = require('../lib/addon')

const b = s => Buffer.from(s).toString('base64url')
const xor = (url, tk, r = 0x3c) => Buffer.from([r, ...[...url].map((c, i) => c.charCodeAt(0) ^ tk.charCodeAt(i % tk.length) ^ ((r + i) & 255))])

test('tim ticket unxor + eastern time', () => {
  const u = 'https://x.pages.dev/main/secure/abc/1/espn.m3u8'
  assert.equal(unxor(xor(u, 'deadbeef'), 'deadbeef'), u)
  assert.equal(etSec('2026-12-20T13:00'), Date.UTC(2026, 11, 20, 18, 0) / 1000) // EST = UTC-5
  assert.equal(etSec('2026-07-04T13:00'), Date.UTC(2026, 6, 4, 17, 0) / 1000) // EDT = UTC-4
})

const NOW = Date.UTC(2026, 11, 20, 18, 30) / 1000
const timApi = {
  'live-upcoming': { genres: [{ id: 8, name: 'Football' }], events: [
    { url: 'nfl-rz', name: 'NFL Redzone', logo: '/img/rz.png', genre: 8, time: '2026-12-20T13:00', vip: false, streams: [{ name: 'NFL Redzone', url: 'https://prodigyliquise.ddns.net/abc-1', vip: false }, { name: 'VIP', url: 'https://prodigyliquise.ddns.net/vip-2', vip: true }] },
    { url: 'later', name: 'Tomorrow', genre: 8, time: '2026-12-22T13:00', vip: false, streams: [{ name: 'x', url: 'https://prodigyliquise.ddns.net/zz-3', vip: false }] }] },
  channels: { genres: [{ id: 2, name: 'Sports' }], channels: [{ url: 'espn', name: 'ESPN', logo: 'https://l/e.png', genre: 2, vip: false, streams: [{ name: 'TimStreams', url: 'https://prodigyliquise.ddns.net/esp-9', vip: false }] }] }
}
const timFetch = async u => {
  const p = new URL(u)
  if (p.pathname.startsWith('/api/')) return { ok: true, json: async () => timApi[p.pathname.slice(5)] }
  if (p.pathname.startsWith('/stream/')) return { ok: true, text: async () => '<meta name="tk" content="deadbeef">' }
  if (p.pathname === '/p/deadbeef') return { ok: true, arrayBuffer: async () => xor('https://cdn.example/main/secure/k/1/espn.m3u8', 'deadbeef') }
  throw new Error('unexpected ' + u)
}
const tim = createTim({ fetchImpl: timFetch, now: () => NOW * 1000 })

const ntvApi = { success: true, all: [
  { id: 'ic_1', title: 'Getafe vs Levante', category: 'Soccer', tournament: 'Spain', date: (NOW - 600) * 1000, live: true, sources: [{ source: 'falcon', channelName: 'Stream HD [en]', url: 'https://livelive24.com/test.html?url=' + encodeURIComponent('https://live.vivo155.com/live/hd-1.m3u8?txSecret=s') }, { source: 'falcon', channelName: 'HQ 1', url: 'https://livelive24.st/live24.html?url=slug' }] },
  { id: 'ic_2', title: 'Only iframe', category: 'Soccer', date: 0, live: true, sources: [{ url: 'https://livelive24.st/live24.html?url=slug' }] }] }
const ntv = createNtv({ fetchImpl: async () => ({ ok: true, json: async () => ntvApi }), now: () => NOW * 1000 })
const iface = () => buildAddon({ api: { getStreams: async () => [] }, resolvePlaylist: async () => 'x', baseUrl: 'http://addon', now: () => NOW, tim, ntv }).getInterface()

test('tim catalogs + streams (vip dropped, future events hidden)', async () => {
  const i = iface()
  const ev = await i.get('catalog', 'tv', 'tim-events', {})
  assert.deepEqual(ev.metas.map(m => [m.id, m.releaseInfo, m.poster]), [['tim:ev:nfl-rz', 'LIVE', 'https://tim-streams.com/img/rz.png']])
  const s = await i.get('stream', 'tv', 'tim:ev:nfl-rz')
  assert.deepEqual(s.streams.map(x => x.url), ['http://addon/tim/' + b('abc-1') + '/index.m3u8'])
  const ch = await i.get('catalog', 'tv', 'tim-channels', { search: 'esp' })
  assert.deepEqual(ch.metas.map(m => m.id), ['tim:ch:espn'])
  assert.equal((await i.get('meta', 'tv', 'tim:ch:espn')).meta.name, 'ESPN')
  assert.equal((await tim.resolve('esp-9')).url, 'https://cdn.example/main/secure/k/1/espn.m3u8')
})

test('ntv catalog keeps only direct hls sources', async () => {
  const i = iface()
  const r = await i.get('catalog', 'tv', 'ntv-events', {})
  assert.deepEqual(r.metas.map(m => [m.id, m.releaseInfo]), [['ntv:ic_1', 'LIVE']])
  const s = await i.get('stream', 'tv', 'ntv:ic_1')
  assert.deepEqual(s.streams.map(x => [x.title, x.url]), [['Stream HD [en]', 'http://addon/ntv/' + b('ic_1~0') + '/index.m3u8']])
  const res = await ntv.resolve('ic_1~0')
  assert.equal(res.url, 'https://live.vivo155.com/live/hd-1.m3u8?txSecret=s')
  assert.equal(res.headers.Referer, 'https://player.787200.com/')
})

test('hls router: master -> variant -> segment, headers forwarded, foreign urls refused', async () => {
  const seen = []
  let first = true
  const up = async (u, o) => {
    seen.push([u, o.headers.Referer])
    if (u.endsWith('master.m3u8') && first) { first = false; return { ok: false, status: 403, body: null } }
    if (u.endsWith('master.m3u8')) return { ok: true, url: u, text: async () => '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/index.m3u8\n' }
    if (u.endsWith('index.m3u8')) return { ok: true, url: u, text: async () => '#EXTM3U\n#EXTINF:4,\nseg_1.ts?t=1\n' }
    return { ok: true, headers: new Headers({ 'content-type': 'video/mp2t' }), arrayBuffer: async () => Buffer.from('TSDATA') }
  }
  let resolves = 0
  const app = express().use(hlsRouter({ pre: 'x', resolve: async () => { resolves++; return { url: 'https://cdn.example/live/master.m3u8', headers: { Referer: 'https://ref/' } } }, fetchImpl: up }))
  const srv = app.listen(0)
  const base = 'http://127.0.0.1:' + srv.address().port
  try {
    const m = await (await fetch(base + '/x/' + b('id1') + '/index.m3u8')).text()
    const v = m.split('\n').find(l => l.startsWith('/x/'))
    assert.ok(v.includes('/v/'), m)
    assert.equal(resolves, 2) // 403 -> re-resolve once
    const pl = await (await fetch(base + v)).text()
    const seg = pl.split('\n').find(l => l.startsWith('/x/'))
    assert.equal(Buffer.from(seg.split('/s/')[1].slice(0, -3), 'base64url').toString(), 'https://cdn.example/live/low/seg_1.ts?t=1')
    const r = await fetch(base + seg)
    assert.equal(r.headers.get('content-type'), 'video/mp2t')
    assert.equal(await r.text(), 'TSDATA')
    assert.ok(seen.every(([, ref]) => ref === 'https://ref/'))
    assert.equal((await fetch(base + '/x/' + b('id1') + '/s/' + b('https://evil.example/a.ts') + '.ts')).status, 400)
  } finally { srv.close() }
})
