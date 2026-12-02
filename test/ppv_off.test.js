const test = require('node:test')
const assert = require('node:assert')
delete process.env.ENABLE_PPV
const { manifest } = require('../lib/addon')

test('ppv catalogs hidden by default', () => {
  const ids = manifest.catalogs.map(c => c.id)
  assert.ok(!ids.some(i => i.startsWith('ppv-')))
  assert.ok(!manifest.idPrefixes.includes('ppv:'))
  assert.ok(ids.includes('ss99-channels') && ids.includes('huhu-live'))
})
