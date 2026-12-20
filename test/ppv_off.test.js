const test = require('node:test')
const assert = require('node:assert')
delete process.env.ENABLE_PPV
delete process.env.ENABLE_SS99
const { manifest } = require('../lib/addon')

test('ppv catalogs hidden by default', () => {
  const ids = manifest.catalogs.map(c => c.id)
  assert.ok(!ids.some(i => i.startsWith('ppv-')))
  assert.ok(!manifest.idPrefixes.includes('ppv:'))
  assert.ok(ids.includes('huhu-live'))
})

test('ss99 catalogs hidden by default', () => {
  const ids = manifest.catalogs.map(c => c.id)
  assert.ok(!ids.some(i => i.startsWith('ss99-')))
  assert.ok(!manifest.idPrefixes.includes('ss99:'))
})
