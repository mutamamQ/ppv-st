const test = require('node:test')
const assert = require('node:assert')
const express = require('express')
const { createHuhu, parseName, huRouter } = require('../lib/huhu')
const { buildAddon, manifest } = require('../lib/addon')

const NOW = Date.parse('2026-11-28T10:00:00Z')
const ch = (id, name, tag, epg) => ({ id, name, type: 'live', url: 'https://huhu.to/live/play/' + id, tags: [tag], ids: { tvg: 'x' }, epg })
const pages = [
  [ch('1', 'BEIN SPORTS 1 HD (1)', 'Turkey'), ch('2', 'SKY SPORT (6)', 'Germany'), ch('3', 'TRT 1 (6)', 'Turkey', [{ title: 'Haber', start: '2026-11-28T09:00:00Z', end: '2026-11-28T11:00:00Z' }, { title: 'Dizi', start: '2026-11-28T11:00:00Z', end: '2026-11-28T12:00:00Z' }])],
  [ch('4', '4K TR: TRT 1 HD (1)', 'Turkey'), ch('5', 'TRT 1 (7)', 'Turkey'), ch('6', 'BEIN SPORTS HABER (6)', 'Turkey'), ch('7', 'BEIN SPORTS 1 (6)', 'Arabia')]
]
let calls = []
const fakeFetch = async u => {
  calls.push(u)
  const url = new URL(u)
  if (url.pathname.endsWith('/channels.json')) {
    const i = (Number(url.searchParams.get('cursor')) || 0) / 300
    return { ok: true, json: async () => ({ items: pages[i] || [], nextCursor: i + 1 < pages.length ? String((i + 1) * 300) : undefined }) }
  }
  if (url.pathname.endsWith('/resolve')) return { ok: true, json: async () => ({ url: 'http://1.2.3.4:8008/sunshine/tok/hls/index.m3u8', headers: { Referer: 'https://huhu.to/' } }) }
  throw new Error('unexpected ' + u)
}
const hu = createHuhu({ fetchImpl: fakeFetch, now: () => NOW })
const iface = () => buildAddon({ api: { getStreams: async () => [] }, resolvePlaylist: async () => 'x', baseUrl: 'https://addon', now: () => NOW / 1000, hu }).getInterface()

test('parseName strips source number, 4K TR prefix and quality', () => {
  assert.deepEqual(parseName('4K TR: TRT SPOR HD (1)'), { full: 'TRT SPOR HD', base: 'TRT SPOR', src: '1' })
  assert.deepEqual(parseName('BEIN SPORTS 1 (720PFEED) (1)'), { full: 'BEIN SPORTS 1 (720PFEED)', base: 'BEIN SPORTS 1', src: '1' })
  assert.equal(parseName('TRT 1 (6)').base, 'TRT 1')
})

test('manifest declares search on every searchable catalog', () => {
  for (const id of ['tim-events', 'tim-channels', 'ntv-events', 'huhu-live']) { // ppv and ss99 catalogs are hidden by default (ENABLE_PPV, ENABLE_SS99)
    const c = manifest.catalogs.find(x => x.id === id)
    assert.ok(c.extra.some(e => e.name === 'search' && !e.isRequired), id)
  }
})

test('catalog pages all cursors, groups variants per country, turkey first', async () => {
  const r = await iface().get('catalog', 'tv', 'huhu-live', {})
  assert.deepEqual(r.metas.map(m => [m.name, m.genres[0]]), [['BEIN SPORTS 1', 'Turkey'], ['TRT 1', 'Turkey'], ['BEIN SPORTS HABER', 'Turkey'], ['SKY SPORT', 'Germany'], ['BEIN SPORTS 1', 'Arabia']])
  const trt = r.metas[1]
  assert.equal(trt.releaseInfo, 'Now: Haber')
  assert.match(trt.description, /3 sources\nNow: Haber \(09:00–11:00 UTC\)\nNext: Dizi/)
  const n = calls.length
  await iface().get('catalog', 'tv', 'huhu-tr', {})
  assert.equal(calls.length, n, 'catalog is cached')
})

test('search and turkey catalog', async () => {
  const i = iface()
  assert.deepEqual((await i.get('catalog', 'tv', 'huhu-live', { search: 'bein' })).metas.map(m => m.genres[0] + ':' + m.name), ['Turkey:BEIN SPORTS 1', 'Turkey:BEIN SPORTS HABER', 'Arabia:BEIN SPORTS 1'])
  assert.deepEqual((await i.get('catalog', 'tv', 'huhu-live', { search: 'trt' })).metas.map(m => m.name), ['TRT 1'])
  assert.deepEqual((await i.get('catalog', 'tv', 'huhu-live', { genre: 'Germany' })).metas.map(m => m.name), ['SKY SPORT'])
  assert.ok((await i.get('catalog', 'tv', 'huhu-tr', {})).metas.every(m => m.genres[0] === 'Turkey'))
})

test('meta + streams: one proxied stream per source', async () => {
  const i = iface()
  const trt = (await i.get('catalog', 'tv', 'huhu-live', { search: 'trt 1' })).metas[0]
  assert.equal((await i.get('meta', 'tv', trt.id)).meta.name, 'TRT 1')
  const s = await i.get('stream', 'tv', trt.id)
  assert.deepEqual(s.streams.map(x => [x.title, x.url]), [
    ['TRT 1 · source 6', 'https://addon/hu/3/index.m3u8'],
    ['TRT 1 HD · source 1', 'https://addon/hu/4/index.m3u8'],
    ['TRT 1 · source 7', 'https://addon/hu/5/index.m3u8']])
})

test('router rewrites playlist, forwards headers, streams segments, re-resolves on 403', async () => {
  const seen = []
  let first = true
  const up = async (u, o) => {
    seen.push([u, o.headers.Referer])
    if (u.endsWith('index.m3u8') && first) { first = false; return { ok: false, status: 403, body: null } }
    if (u.endsWith('.m3u8')) return { ok: true, url: u, text: async () => '#EXTM3U\n#EXTINF:12,\nseg_1.ts\n' }
    return { ok: true, headers: new Headers({ 'content-type': 'video/mp2t' }), arrayBuffer: async () => Buffer.from('TSDATA') } // segcache buffers segments
  }
  let resolves = 0
  const h = { ...createHuhu({ fetchImpl: fakeFetch, now: () => NOW }) }
  const orig = h.resolve
  h.resolve = id => { resolves++; return orig(id) }
  const app = express().use(huRouter(h, up))
  const srv = app.listen(0)
  const base = 'http://127.0.0.1:' + srv.address().port
  try {
    const pl = await (await fetch(base + '/hu/3/index.m3u8')).text()
    const seg = pl.split('\n').find(l => l.startsWith('/hu/3/s/'))
    assert.ok(seg, pl)
    assert.equal(Buffer.from(seg.slice(8, -3), 'base64url').toString(), 'http://1.2.3.4:8008/sunshine/tok/hls/seg_1.ts')
    assert.equal(resolves, 2)
    const r = await fetch(base + seg)
    assert.equal(r.headers.get('content-type'), 'video/mp2t')
    assert.equal(await r.text(), 'TSDATA')
    assert.ok(seen.every(([, ref]) => ref === 'https://huhu.to/'))
    const bad = Buffer.from('http://evil.example/x.ts').toString('base64url')
    assert.equal((await fetch(base + '/hu/3/s/' + bad + '.ts')).status, 400)
  } finally { srv.close() }
})
