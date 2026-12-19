const test = require('node:test')
const assert = require('node:assert')
const { playerM3u8, toSec, createSs99 } = require('../lib/ss99')
const { buildAddon } = require('../lib/addon')

const b = s => Buffer.from(s).toString('base64url')
const html = `<script>function DMB(s){};var a='${b('https:')}';var c='${b('//cdnlivetv.tv/secure/x/playlist.m3u8')}';var d='${b('?token=t')}';var u=DMB(a)+DMB(c)+DMB(d);var z='q';</script>`

test('player page -> m3u8', () => {
  assert.equal(playerM3u8(html), 'https://cdnlivetv.tv/secure/x/playlist.m3u8?token=t')
  assert.equal(playerM3u8('<html>nothing</html>'), null)
})

test('api time is utc', () => assert.equal(toSec('2026-11-28 09:10'), Date.UTC(2026, 10, 28, 9, 10) / 1000))

const NOW = toSec('2026-11-28 10:00')
const evs = { 'cdn-live-tv': {
  Motorsport: [{ gameID: 1, event: 'Valencia FP2', eventIMG: 'i', tournament: 'MotoGP', status: 'NS', start: '2026-11-28 09:10', end: '2026-11-28 12:10', channels: [{ channel_name: 'MotoGP HD', url: 'https://cdnlivetv.tv/api/v1/channels/player/?name=MotoGP' }] }],
  NFL: [{ gameID: 2, homeTeam: 'A', awayTeam: 'B', homeTeamIMG: 'h', status: 'NS', start: '2026-11-29 18:00', end: '2026-11-29 21:00', channels: [] }],
  total_events_nfl: 1 } }
const chs = { channels: [{ name: 'ESPN HD US', url: 'https://cdnlivetv.tv/api/v1/channels/player/?name=ESPN', status: 'online', image: '' }, { name: 'Off', url: 'x', status: 'offline' }] }
const page = "var a='aHR0cHM6Ly9jZG4uZXhhbXBsZS9wbGF5bGlzdC5tM3U4P3Rva2VuPXg';var u=d(a);"
const fakeFetch = async u => ({ ok: true, json: async () => (u.includes('/events/') ? evs : chs), text: async () => page })
const ss = createSs99({ fetchImpl: fakeFetch, now: () => NOW * 1000 })
const iface = () => buildAddon({ api: { getStreams: async () => [] }, resolvePlaylist: async () => 'x', baseUrl: 'http://addon', now: () => NOW, ss }).getInterface()

test('ss99 events catalog: only events with channels in window', async () => {
  const r = await iface().get('catalog', 'tv', 'ss99-events', {})
  assert.deepEqual(r.metas.map(m => [m.id, m.name, m.releaseInfo]), [['ss99:ev:1', 'Valencia FP2', 'LIVE']])
})

test('ss99 channels catalog + streams', async () => {
  const i = iface()
  const r = await i.get('catalog', 'tv', 'ss99-channels', {})
  assert.deepEqual(r.metas.map(m => m.name), ['ESPN HD US'])
  const s = await i.get('stream', 'tv', r.metas[0].id)
  assert.equal(s.streams[0].url, 'https://cdn.example/playlist.m3u8?token=x')
  const e = await i.get('stream', 'tv', 'ss99:ev:1')
  assert.equal(e.streams[0].title, 'MotoGP HD')
})
