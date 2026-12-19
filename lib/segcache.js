'use strict'
// shared fan-out cache: collapses N concurrent viewers of one channel into a single
// upstream pull. playlists get a short TTL, segments get buffered in an LRU.
// added to fix per-viewer black screens under concurrency (no behaviour change for 1 viewer).

function makeCache({ now = Date.now } = {}) {
  const plText = new Map()   // key -> {at, val}
  const plFlight = new Map() // key -> Promise
  const segBuf = new Map()   // key -> {at, ct, body(Buffer)}
  const segFlight = new Map()// key -> Promise<{ct, body}>
  const PL_TTL = 2000
  const SEG_TTL = 45000
  const MAX_BYTES = 220 * 1024 * 1024
  let bytes = 0

  // single-flight + short TTL for playlist text. fn() returns {url, text} or {text}.
  async function playlist(key, fn) {
    const hit = plText.get(key)
    if (hit && now() - hit.at < PL_TTL) return hit.val
    let f = plFlight.get(key)
    if (!f) {
      f = (async () => {
        try {
          const val = await fn()
          plText.set(key, { at: now(), val })
          return val
        } finally { plFlight.delete(key) }
      })()
      plFlight.set(key, f)
    }
    try { return await f } catch (e) { if (hit) return hit.val; throw e }
  }

  function evict() {
    while (bytes > MAX_BYTES && segBuf.size) {
      const k = segBuf.keys().next().value
      const e = segBuf.get(k)
      if (e) bytes -= e.body.length
      segBuf.delete(k)
    }
  }

  // single-flight + LRU buffer for one segment. fetchOne() -> {ok, status, ct, buf} or throws.
  async function segment(key, fetchOne) {
    const hit = segBuf.get(key)
    if (hit && now() - hit.at < SEG_TTL) {
      segBuf.delete(key); segBuf.set(key, hit) // LRU touch
      return { body: hit.body, ct: hit.ct }
    }
    let f = segFlight.get(key)
    if (!f) {
      f = (async () => {
        try {
          const r = await fetchOne()
          if (!r.ok) return { error: r.status }
          segBuf.set(key, { at: now(), ct: r.ct, body: r.buf })
          bytes += r.buf.length; evict()
          return { body: r.buf, ct: r.ct }
        } finally { segFlight.delete(key) }
      })()
      segFlight.set(key, f)
    }
    return await f
  }

  return { playlist, segment }
}

module.exports = { makeCache }
