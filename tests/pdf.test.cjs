const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const ts = require('typescript')

const root = path.join(__dirname, '..')

// Internal modules are not exported, so they are loaded from source.
function loadSource(name, cache = new Map()) {
  if (cache.has(name)) return cache.get(name)
  const source = fs.readFileSync(path.join(root, 'packages/pdf/src', `${name}.ts`), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  })
  const module = { exports: {} }
  cache.set(name, module.exports)
  new Function('require', 'module', 'exports', outputText)(
    id => (id.startsWith('./') ? loadSource(id.slice(2), cache) : require(id)),
    module,
    module.exports
  )
  return module.exports
}

const doc = (name, extra = {}) => ({
  pdf: `/uploads/${name}.pdf`,
  name: `${name}.pdf`,
  doublePages: false,
  pages: [{ src: `/uploads/${name}-1.webp`, width: 1400, height: 1980 }],
  ...extra,
})
const saved = (current, previous = null, hasPrevious = false) =>
  JSON.stringify({ v: 1, current, previous, hasPrevious })

test('parsePdfDocument returns the published document', () => {
  const { parsePdfDocument } = loadSource('rules')
  assert.deepEqual(parsePdfDocument(saved(doc('a'))), doc('a'))
  const secure = doc('a', { pdf: 'https://files.example.com/a.pdf' })
  assert.deepEqual(parsePdfDocument(saved(secure)), secure)
})

test('parsePdfDocument returns null for a bad saved value and never throws', () => {
  const { parsePdfDocument } = loadSource('rules')
  const bad = [
    undefined, null, '', 'not json', '42', 'null', '[]', '{}', 5, {},
    JSON.stringify({ v: 2, current: doc('a'), previous: null }),
    JSON.stringify({ v: 1, current: doc('a') }),
    saved(null),
    saved(doc('a', { pages: [] })),
    saved(doc('a', { pages: [null] })),
    saved(doc('a', { pages: [{ src: '/a.webp', width: 0, height: 10 }] })),
    saved(doc('a', { pages: [{ src: '/a.webp', width: '10', height: 10 }] })),
    saved(doc('a', { name: 3 })),
    saved(doc('a', { doublePages: 'yes' })),
    saved(doc('a'), { nope: true }, true),
  ]
  for (const value of bad) assert.equal(parsePdfDocument(value), null, String(value))
})

test('only root-relative and https addresses are accepted', () => {
  const { parsePdfDocument } = loadSource('rules')
  const refused = [
    'javascript:alert(1)', 'data:application/pdf;base64,AA', '//evil.example/a.pdf', '/\\evil.example/a.pdf',
    '/\t/evil.example/a.pdf', 'http://files.example.com/a.pdf', 'https:a.pdf', 'https://', 'a.pdf', ' /a.pdf', '',
  ]
  for (const address of refused) {
    assert.equal(parsePdfDocument(saved(doc('a', { pdf: address }))), null, `pdf ${address}`)
    const page = { src: address, width: 1, height: 1 }
    assert.equal(parsePdfDocument(saved(doc('a', { pages: [page] }))), null, `page ${address}`)
  }
})

test('publish keeps only the last live document as previous', () => {
  const { publishState, EMPTY_STATE } = loadSource('rules')
  const first = publishState(EMPTY_STATE, doc('a'))
  assert.deepEqual(first, { v: 1, current: doc('a'), previous: null, hasPrevious: true })
  const third = publishState(publishState(first, doc('b')), doc('c'))
  assert.deepEqual(third, { v: 1, current: doc('c'), previous: doc('b'), hasPrevious: true })
})

test('restore swaps current and previous, including the built-in document', () => {
  const { publishState, restoreState, parseState, EMPTY_STATE } = loadSource('rules')
  const published = publishState(EMPTY_STATE, doc('a'))
  const builtIn = restoreState(published)
  assert.deepEqual(builtIn, { v: 1, current: null, previous: doc('a'), hasPrevious: true })
  assert.deepEqual(restoreState(builtIn), published)
  assert.deepEqual(parseState(JSON.stringify(builtIn)), builtIn)
  assert.equal(restoreState(EMPTY_STATE), EMPTY_STATE)
})

const sheet = (width, height) => ({ width, height })
const order = (sheets, double) =>
  loadSource('rules').planPages(sheets, double).map(({ sheet, half }) => `${sheet}${half ? half[0] : ''}`)

test('double pages puts the cover first and the back of the cover sheet last', () => {
  const sheets = [sheet(2, 1), sheet(2, 1), sheet(2, 1)]
  assert.deepEqual(order(sheets, true), ['0r', '1l', '1r', '2l', '2r', '0l'])
  assert.deepEqual(order(sheets, false), ['0', '1', '2'])
  assert.equal(order(Array.from({ length: 27 }, () => sheet(2, 1)), true).length, 54)
})

test('only wide sheets are cut, and a one-page PDF works both ways', () => {
  assert.deepEqual(order([sheet(1, 2), sheet(2, 1), sheet(2, 2)], true), ['0', '1l', '1r', '2'])
  assert.deepEqual(order([sheet(2, 1)], true), ['0r', '0l'])
  assert.deepEqual(order([sheet(2, 1)], false), ['0'])
  assert.deepEqual(order([sheet(1, 2)], true), ['0'])
})

const files = count => Array.from({ length: count }, (_, i) => new File(['x'], `f${i}`))

test('uploads run at most three at a time and keep the order of the files', async () => {
  const { uploadAll } = loadSource('publish')
  let running = 0
  let most = 0
  const progress = []
  const urls = await uploadAll(files(8), async file => {
    most = Math.max(most, ++running)
    await new Promise(resolve => setImmediate(resolve))
    running--
    return `/u/${file.name}`
  }, new Map(), new AbortController().signal, done => progress.push(done))
  assert.equal(most, 3)
  assert.deepEqual(urls, ['/u/f0', '/u/f1', '/u/f2', '/u/f3', '/u/f4', '/u/f5', '/u/f6', '/u/f7'])
  assert.deepEqual(progress, [0, 1, 2, 3, 4, 5, 6, 7, 8])
})

test('a retry sends only the files that did not go up', async () => {
  const { uploadAll } = loadSource('publish')
  const list = files(9)
  const done = new Map()
  const signal = new AbortController().signal
  await assert.rejects(uploadAll(list, async file => {
    if (file.name === 'f4') throw new Error('boom')
    return `/u/${file.name}`
  }, done, signal, () => {}), /f4: boom/)
  const kept = [...done.keys()].map(file => file.name)
  assert.ok(kept.includes('f0') && !kept.includes('f4'))
  const sent = []
  const urls = await uploadAll(list, async file => {
    sent.push(file.name)
    return `/u/${file.name}`
  }, done, signal, () => {})
  assert.deepEqual(sent.sort(), list.map(file => file.name).filter(name => !kept.includes(name)))
  assert.equal(urls.length, 9)
})

test('an upload address that visitors could not use is a failure', async () => {
  const { uploadAll } = loadSource('publish')
  for (const address of ['data:image/webp;base64,AA', 'http://files.example.com/a', undefined]) {
    const done = new Map()
    await assert.rejects(
      uploadAll(files(1), async () => address, done, new AbortController().signal, () => {}),
      /f0: .*https/
    )
    assert.equal(done.size, 0)
  }
})

test('closing stops the remaining uploads', async () => {
  const { uploadAll } = loadSource('publish')
  const controller = new AbortController()
  const started = []
  await assert.rejects(uploadAll(files(9), async (file, { signal }) => {
    assert.equal(signal, controller.signal)
    started.push(file.name)
    controller.abort()
    return `/u/${file.name}`
  }, new Map(), controller.signal, () => {}))
  assert.equal(started.length, 1)
})

test('a failed save puts the live value back, even when the context changed first', async () => {
  const { saveState } = loadSource('publish')
  const { publishState, parseState, EMPTY_STATE } = loadSource('rules')
  for (const before of [saved(doc('a')), undefined]) {
    let held = before
    let calls = 0
    // Like core 0.0.11: the state changes before the save, and stays changed when it fails.
    const write = async value => {
      held = value
      if (++calls === 1) throw new Error('save failed')
    }
    await assert.rejects(saveState(write, before, publishState(EMPTY_STATE, doc('b'))), /save failed/)
    assert.deepEqual(parseState(held) ?? EMPTY_STATE, parseState(before) ?? EMPTY_STATE)
  }
})

test('a save writes one value, and a failing roll-back still reports the save error', async () => {
  const { saveState } = loadSource('publish')
  const { EMPTY_STATE, publishState } = loadSource('rules')
  const writes = []
  await saveState(async value => writes.push(value), undefined, publishState(EMPTY_STATE, doc('a')))
  assert.equal(writes.length, 1)
  let calls = 0
  await assert.rejects(
    saveState(async () => { throw new Error(++calls === 1 ? 'first' : 'second') }, undefined, EMPTY_STATE),
    /first/
  )
})
