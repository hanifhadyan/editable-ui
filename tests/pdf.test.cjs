const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { pathToFileURL } = require('node:url')
const zlib = require('node:zlib')
const ts = require('typescript')

const root = path.join(__dirname, '..')

const fromPackage = id => require(path.join(root, 'packages/pdf/node_modules', id))

// Internal modules are not exported, so they are loaded from source.
function loadSource(name, cache = new Map()) {
  if (cache.has(name)) return cache.get(name)
  const file = ['ts', 'tsx']
    .map(extension => path.join(root, 'packages/pdf/src', `${name}.${extension}`))
    .find(candidate => fs.existsSync(candidate))
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    // Without it a .ts file is read as .tsx, where a generic arrow is a syntax error.
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  })
  const module = { exports: {} }
  cache.set(name, module.exports)
  new Function('require', 'module', 'exports', outputText)(
    id => {
      if (id.startsWith('./')) return loadSource(id.slice(2), cache)
      if (cache.has(id)) return cache.get(id)
      return id.startsWith('react') ? fromPackage(id) : require(id)
    },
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

test('publishing the live document again keeps the previous one', () => {
  const { publishState, EMPTY_STATE } = loadSource('rules')
  const published = publishState(publishState(EMPTY_STATE, doc('a')), doc('b'))
  assert.deepEqual(publishState(published, doc('b')), published)
  // The same PDF laid out another way is another document.
  assert.deepEqual(publishState(published, doc('b', { doublePages: true })).previous, doc('b'))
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
    started.push(signal)
    controller.abort()
    return `/u/${file.name}`
  }, new Map(), controller.signal, () => {}))
  assert.equal(started.length, 1)
  assert.equal(started[0].aborted, true)
})

test('closing does not wait for an upload that ignores its signal', async () => {
  const { uploadAll } = loadSource('publish')
  const controller = new AbortController()
  const running = uploadAll(files(1), () => new Promise(() => {}), new Map(), controller.signal, () => {})
  controller.abort()
  await assert.rejects(running, /Upload stopped/)
})

test('a stalled upload does not hide the failure of another one', async () => {
  const { uploadAll } = loadSource('publish')
  const done = new Map()
  let answerLate
  let signal
  await assert.rejects(uploadAll(files(5), async (file, options) => {
    if (file.name === 'f0') {
      signal = options.signal
      return new Promise(resolve => (answerLate = resolve))
    }
    if (file.name === 'f1') throw new Error('boom')
    return `/u/${file.name}`
  }, done, new AbortController().signal, () => {}, 5), /f1: boom/)
  assert.equal(signal.aborted, true)
  const kept = [...done.keys()].map(file => file.name)
  answerLate('/u/f0')
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(kept.includes('f2'))
  assert.deepEqual([...done.keys()].map(file => file.name), kept)
})

const wide = { width: 1000, height: 500 }
const tall = { width: 500, height: 1000 }

// A stand-in for pdf.js and the canvas: the real ones need a browser.
function fakePdf(sheets, { failOpen, failPage, cutPage, damaged, lostWorker, silent, blobType = type => type } = {}) {
  const log = { loads: 0, destroyed: 0, cleaned: 0, terminated: 0, rendered: [], canvases: [], options: null, workerUrl: null }
  const listeners = {}
  const emit = (type, event) => listeners[type]?.forEach(listener => listener(event))
  // What the worker script posts when pdf.js logs a stream it cannot read.
  const report = when => damaged === when && emit('message', { data: { unreadableStream: true } })
  const createWorker = url => {
    log.workerUrl = url
    if (lostWorker) setImmediate(() => emit('error', {}))
    return {
      addEventListener: (type, listener) => (listeners[type] ??= []).push(listener),
      terminate: () => log.terminated++,
    }
  }
  const load = async () => {
    log.loads++
    return {
      base: 'https://site.example/pdfjs/',
      pdfjs: {
        PDFWorker: class {
          constructor({ port }) {
            this.port = port
          }
        },
        getDocument(options) {
          log.options = options
          report('open')
          const pdf = {
            numPages: sheets.length,
            getPage: async number => (report('sizes'), {
              getViewport: ({ scale, offsetX = 0 }) => ({
                width: sheets[number - 1].width * scale,
                height: sheets[number - 1].height * scale,
                offsetX,
              }),
              render({ canvas, viewport }) {
                log.rendered.push({ number, width: canvas.width, height: canvas.height, offsetX: viewport.offsetX })
                const promise = number === failPage ? Promise.reject(new Error('bad stream')) : Promise.resolve()
                // What the real pdf.js does when drawing fails part way: it reports the render as done.
                if (number === cutPage) emit('message', { data: { stream: 5, reason: { message: 'bad element' } } })
                else emit('message', { data: { stream: 4, success: true } })
                return { promise, cancel() {} }
              },
              cleanup: () => log.cleaned++,
            }),
          }
          let promise = Promise.resolve(pdf)
          if (failOpen) promise = Promise.reject(Object.assign(new Error('open failed'), { name: failOpen }))
          if (lostWorker || silent) promise = new Promise(() => {})
          // A worker that never started answers nothing, not even a request to close.
          const destroy = () => (log.destroyed++, lostWorker || silent ? new Promise(() => {}) : Promise.resolve())
          return { promise, destroy }
        },
      },
    }
  }
  const createCanvas = () => {
    const canvas = { width: 300, height: 150, toBlob: (done, type) => done(new Blob(['x'], { type: blobType(type) })) }
    log.canvases.push(canvas)
    return canvas
  }
  return { log, load, createCanvas, createWorker }
}

const pdfFile = (name = 'menu.pdf', body = '%PDF-1.7\n') => new File([body], name, { type: 'application/pdf' })

function convert(fake, extra = {}) {
  return loadSource('convert').convertPdf({
    file: pdfFile(),
    maxBytes: 1024,
    maxPages: 10,
    signal: new AbortController().signal,
    onProgress: () => {},
    load: fake.load,
    createCanvas: fake.createCanvas,
    createWorker: fake.createWorker,
    ...extra,
  })
}

test('a file that is too big or not a PDF is refused before pdf.js loads', async () => {
  const fake = fakePdf([tall])
  await assert.rejects(convert(fake, { file: pdfFile('a.pdf', '%PDF-' + 'x'.repeat(1100 * 1024)), maxBytes: 1024 * 1024 }), /1\.1 MB.*limit is 1\.0 MB/)
  await assert.rejects(convert(fake, { file: pdfFile('a.pdf', 'just text') }), /not a PDF/)
  await assert.rejects(convert(fake, { file: pdfFile('a.pdf', '') }), /not a PDF/)
  assert.equal(fake.log.loads, 0)
})

test('a PDF that needs a password, is damaged or is too long says so', async () => {
  await assert.rejects(convert(fakePdf([tall], { failOpen: 'PasswordException' })), /needs a password/)
  await assert.rejects(convert(fakePdf([tall], { failOpen: 'InvalidPDFException' })), /damaged/)
  await assert.rejects(convert(fakePdf([tall], { failOpen: 'UnknownErrorException' })), /could not be read: open failed/)
  const long = fakePdf([tall, tall, tall])
  await assert.rejects(convert(long, { maxPages: 2 }), /3 pages.*limit is 2/)
  assert.equal(long.log.rendered.length, 0)
  assert.equal(long.log.destroyed, 1)
})

test('a PDF with no pages is refused', async () => {
  const fake = fakePdf([])
  await assert.rejects(convert(fake), /This PDF has no pages/)
  assert.equal(fake.log.terminated, 1)
})

test('wide sheets are cut at the middle and every page is 1400px wide at its own shape', async () => {
  const fake = fakePdf([wide, wide, { width: 700, height: 700 }])
  const progress = []
  const result = await convert(fake, { onProgress: (done, total) => progress.push(`${done}/${total}`) })
  assert.equal(result.doublePages, true)
  assert.deepEqual(result.pages.map(({ width, height }) => [width, height]), [
    [1400, 1400], [1400, 1400], [1400, 1400], [1400, 1400], [1400, 1400],
  ])
  assert.deepEqual(fake.log.rendered.map(({ number, offsetX }) => [number, offsetX]), [
    [1, -1400], [2, 0], [2, -1400], [3, 0], [1, 0],
  ])
  assert.deepEqual(progress, ['0/5', '1/5', '2/5', '3/5', '4/5', '5/5'])
  assert.deepEqual(result.pages.map(page => page.file.name).slice(0, 2), ['menu-page-001.webp', 'menu-page-002.webp'])
  assert.equal(fake.log.cleaned, 5)
  assert.equal(fake.log.destroyed, 1)
  assert.ok(fake.log.canvases.every(canvas => canvas.width === 0 && canvas.height === 0))
})

test('pages of different sizes keep their own width and height', async () => {
  const fake = fakePdf([tall, { width: 800, height: 1000 }])
  const result = await convert(fake)
  assert.equal(result.doublePages, false)
  assert.deepEqual(result.pages.map(({ width, height }) => [width, height]), [[1400, 2800], [1400, 1750]])
})

test('the admin can turn double pages off', async () => {
  const fake = fakePdf([wide])
  const result = await convert(fake, { doublePages: false })
  assert.equal(result.doublePages, false)
  assert.deepEqual(result.pages.map(({ width, height }) => [width, height]), [[1400, 700]])
})

test('a very tall page stays within the canvas limit of phones', async () => {
  const result = await convert(fakePdf([{ width: 100, height: 4000 }]))
  const [{ width, height }] = result.pages
  assert.ok(width * height <= 16_100_000, `${width}x${height}`)
})

test('pdf.js reads its data files from the site and stops at broken content', async () => {
  const fake = fakePdf([tall])
  await convert(fake)
  const { data, worker, ...options } = fake.log.options
  assert.equal(fake.log.workerUrl, 'https://site.example/pdfjs/pdf.worker.min.mjs')
  assert.ok(worker.port)
  assert.equal(fake.log.terminated, 1)
  assert.deepEqual(options, {
    cMapUrl: 'https://site.example/pdfjs/cmaps/',
    standardFontDataUrl: 'https://site.example/pdfjs/standard_fonts/',
    wasmUrl: 'https://site.example/pdfjs/wasm/',
    iccUrl: 'https://site.example/pdfjs/iccs/',
    stopAtErrors: true,
  })
  assert.equal(new TextDecoder().decode(data), '%PDF-1.7\n')
})

test('a browser that cannot make WebP gets JPEG with a matching name', async () => {
  const safari = fakePdf([tall], { blobType: type => (type === 'image/webp' ? 'image/png' : type) })
  const [page] = (await convert(safari)).pages
  assert.equal(page.file.name, 'menu-page-001.jpg')
  assert.equal(page.file.type, 'image/jpeg')

  const neither = fakePdf([tall], { blobType: () => 'image/png' })
  await assert.rejects(convert(neither), /Page 1 could not be rendered/)
})

test('a page that fails to render stops the conversion with its number', async () => {
  const fake = fakePdf([tall, tall, tall], { failPage: 2 })
  await assert.rejects(convert(fake), /Page 2 could not be rendered/)
  assert.equal(fake.log.rendered.length, 2)
  assert.equal(fake.log.destroyed, 1)
})

test('a page pdf.js only half drew stops the conversion, although its render succeeds', async () => {
  const fake = fakePdf([tall, tall, tall], { cutPage: 2 })
  await assert.rejects(convert(fake), /Page 2 could not be rendered/)
  assert.equal(fake.log.rendered.length, 2)
  assert.equal(fake.log.terminated, 1)
})

test('damage pdf.js reports while it opens the PDF is not blamed on a page', async () => {
  for (const damaged of ['open', 'sizes']) {
    const fake = fakePdf([tall, tall], { damaged })
    await assert.rejects(convert(fake), /^Error: This PDF is damaged and cannot be read\.$/)
    assert.equal(fake.log.rendered.length, 0)
    assert.equal(fake.log.terminated, 1)
  }
})

// A one-page PDF whose drawing is the given compressed stream.
function onePagePdf(stream) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 200] /Contents 4 0 R >>',
  ]
  const parts = [Buffer.from('%PDF-1.7\n')]
  const offsets = []
  const size = () => parts.reduce((total, part) => total + part.length, 0)
  const object = (number, ...body) => {
    offsets.push(size())
    parts.push(Buffer.from(`${number} 0 obj\n`), ...body.map(piece => Buffer.from(piece)), Buffer.from('\nendobj\n'))
  }
  objects.forEach((body, index) => object(index + 1, body))
  object(4, `<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`, stream, '\nendstream')
  const table = offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  parts.push(Buffer.from(`xref\n0 5\n0000000000 65535 f \n${table}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${size()}\n%%EOF\n`))
  return Buffer.concat(parts)
}

// The pinned pdf.js itself, with its worker on a channel in this process in place of a browser thread.
async function realConvert(t, data) {
  const legacy = path.join(root, 'packages/pdf/node_modules/pdfjs-dist/legacy/build')
  const pdfjs = await import(pathToFileURL(path.join(legacy, 'pdf.mjs')))
  const { WorkerMessageHandler } = await import(pathToFileURL(path.join(legacy, 'pdf.worker.mjs')))
  const { createCanvas } = createRequire(fs.realpathSync(path.join(legacy, 'pdf.mjs')))('@napi-rs/canvas')
  const { info, warn } = console
  t.after(() => Object.assign(console, { info, warn }))
  const { convertPdf, workerScript } = loadSource('convert')
  return convertPdf({
    file: pdfFile('menu.pdf', data),
    maxBytes: 1e6,
    maxPages: 10,
    signal: new AbortController().signal,
    onProgress: () => {},
    load: async () => ({ pdfjs, base: 'https://site.example/pdfjs/' }),
    createCanvas: () => Object.assign(createCanvas(1, 1), { toBlob: (done, type) => done(new Blob(['x'], { type })) }),
    createWorker: url => {
      const { port1, port2 } = new MessageChannel()
      Object.assign(console, { info() {}, warn() {} })
      // The first line of the script imports pdf.js, which the lines here do for this process.
      const [imports, ...patch] = workerScript(url).split('\n')
      assert.equal(imports, `import ${JSON.stringify(url)}`)
      new Function('self', patch.join('\n'))(port2)
      WorkerMessageHandler.initializeFromPort(port2)
      return Object.assign(port1, { terminate: () => [port1, port2].forEach(port => port.close()) })
    },
  })
}

const drawing = zlib.deflateSync('0 0 50 50 re f\n'.repeat(200))

test('the pinned pdf.js converts an intact page, also with bytes left after its stream', async t => {
  for (const stream of [drawing, Buffer.concat([drawing, Buffer.from('\r\n')])]) {
    assert.equal((await realConvert(t, onePagePdf(stream))).pages.length, 1)
  }
})

for (const [damage, stream] of Object.entries({
  'header': Buffer.concat([Buffer.alloc(2), drawing.subarray(2)]),
  'body': Buffer.concat([drawing.subarray(0, 2), Buffer.alloc(drawing.length - 2, 0xff)]),
  'second half': drawing.subarray(0, drawing.length / 2),
})) {
  test(`a page whose compressed stream has a damaged ${damage} is refused by the pinned pdf.js`, async t => {
    t.mock.method(console, 'error', () => {})
    await assert.rejects(realConvert(t, onePagePdf(stream)), /Page 1 could not be rendered/)
  })
}

test('a pdf.js worker that does not load is an error, not an endless wait', async () => {
  const fake = fakePdf([tall], { lostWorker: true })
  await assert.rejects(convert(fake), /pdf\.js worker/)
  assert.equal(fake.log.terminated, 1)
})

test('stopping while the PDF is still opening ends the worker', async () => {
  const controller = new AbortController()
  // Never opens and never closes, as pdf.js can when its worker is stopped early.
  const fake = fakePdf([tall], { silent: true })
  const running = convert(fake, { signal: controller.signal })
  while (!fake.log.options) await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  await assert.rejects(running, /Stopped/)
  assert.equal(fake.log.terminated, 1)
})

test('an abandoned conversion renders no more pages', async () => {
  const controller = new AbortController()
  const fake = fakePdf([tall, tall, tall])
  await assert.rejects(convert(fake, { signal: controller.signal, onProgress: done => done && controller.abort() }))
  assert.equal(fake.log.rendered.length, 1)
  assert.ok(fake.log.destroyed >= 1)
})

const built = () => require('../packages/pdf/dist/index.js')
const React = require('../packages/pdf/node_modules/react')
const { renderToStaticMarkup } = require('../packages/pdf/node_modules/react-dom/server')
const { EditableProvider } = require('../packages/core/dist/index.js')

function render(element, isAdmin, value) {
  const initialContent = value === undefined ? {} : { menu: { value, type: 'attribute', updatedAt: '' } }
  return renderToStaticMarkup(React.createElement(EditableProvider, { isAdmin, initialContent }, element))
}

const button = () =>
  React.createElement(built().EditablePdf, { contentKey: 'menu', pdfjsPath: '/pdfjs', uploadFile: async () => '/a' })

test('EditablePdf renders nothing for a visitor', () => {
  assert.equal(render(button(), false, saved(doc('a'), null, true)), '')
})

test('an admin gets Replace PDF, and Restore previous only when there is something to restore', () => {
  for (const value of [undefined, 'broken', saved(doc('a'))]) {
    const html = render(button(), true, value)
    assert.match(html, /Replace PDF/)
    assert.doesNotMatch(html, /Restore previous|<dialog/)
  }
  assert.match(render(button(), true, saved(doc('a'), null, true)), /Restore previous/)
})

test('usePdfDocument gives the published document, else the fallback', () => {
  const Show = () => React.createElement('p', null, built().usePdfDocument('menu', doc('built-in')).name)
  const shown = value => render(React.createElement(Show), false, value)
  assert.equal(shown(saved(doc('a'))), '<p>a.pdf</p>')
  for (const value of [undefined, 'broken', saved(null, doc('a'), true)]) {
    assert.equal(shown(value), '<p>built-in.pdf</p>')
  }
})

test('the built files keep the client directive and leave pdf.js to the site', () => {
  for (const file of ['index.js', 'index.mjs']) {
    const code = fs.readFileSync(path.join(root, 'packages/pdf/dist', file), 'utf8')
    assert.match(code, /^(["']use strict["'];\s*)?["']use client["'];/)
    assert.match(code, /import\(\s*(\/\*.*?\*\/\s*)*\/\* webpackIgnore: true \*\//)
    assert.match(code, /\/\* @vite-ignore \*\//)
    assert.doesNotMatch(code, /pdfjs-dist/)
  }
  const types = fs.readFileSync(path.join(root, 'packages/pdf/dist/index.d.ts'), 'utf8')
  assert.doesNotMatch(types, /pdfjs-dist/)
  assert.match(types, /export \{[^}]*\bEditablePdfClassNames\b/)
  const { dependencies } = require('../packages/pdf/package.json')
  assert.equal(dependencies, undefined)
})

test('the README names the pdf.js version under test and only files it has', () => {
  const readme = fs.readFileSync(path.join(root, 'packages/pdf/README.md'), 'utf8')
  const installed = path.join(root, 'packages/pdf/node_modules/pdfjs-dist')
  const { version } = require(path.join(installed, 'package.json'))
  assert.ok(readme.includes(`npm pack pdfjs-dist@${version}`))
  const copied = [...readme.matchAll(/package\/([\w/.]+)/g)].map(match => match[1])
  assert.ok(copied.length >= 6)
  for (const file of copied) assert.ok(fs.existsSync(path.join(installed, file)), file)
})

const failFirst = call => {
  if (call === 1) throw new Error('save failed')
}

// The README's route, run by a plain Node server, with small limits and an admin who is let in.
async function uploadRoute(t) {
  const readme = fs.readFileSync(path.join(root, 'packages/pdf/README.md'), 'utf8').replace(/\r/g, '')
  let source = readme.split('```ts\n// pages/api/pdf-upload.ts\n')[1].split('\n```')[0]
  for (const [from, to] of [
    ['return false', 'return true'],
    ['const MAX_BYTES = 25 * 1024 * 1024', 'const MAX_BYTES = 1000'],
    ['const MAX_SECONDS = 120', 'const MAX_SECONDS = 0.3'],
    ["process.env.UPLOAD_DIR ?? './uploads'", JSON.stringify(fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-upload-')))],
  ]) {
    assert.ok(source.includes(from), from)
    source = source.replace(from, to)
  }
  const module = { exports: {} }
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  })
  new Function('require', 'module', 'exports', outputText)(require, module, module.exports)
  const server = http.createServer((req, res) => {
    res.status = code => ((res.statusCode = code), res)
    res.json = body => res.end(JSON.stringify(body))
    module.exports.default(req, res).catch(() => res.destroy())
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  // Resolves with the status, or 'closed' when the server dropped the connection without one.
  return (headers, chunks = [], finish = true) => new Promise(resolve => {
    const request = http.request({
      port: server.address().port,
      host: '127.0.0.1',
      method: 'POST',
      headers: { 'content-type': 'application/pdf', ...headers },
    }, response => {
      resolve(response.statusCode)
      request.destroy()
    })
    request.on('error', () => resolve('closed'))
    request.flushHeaders()
    chunks.forEach(chunk => request.write(chunk))
    if (finish) request.end()
  })
}

test("the README's upload route stores a file within its limits", async t => {
  const send = await uploadRoute(t)
  assert.equal(await send({}, ['%PDF-1.7']), 200)
})

test("the README's upload route refuses an oversized body without waiting for its end", async t => {
  const send = await uploadRoute(t)
  assert.equal(await send({ 'content-length': '1000000' }, [], false), 413)
  assert.equal(await send({}, ['%PDF-' + 'x'.repeat(2000)], false), 413)
})

test("the README's upload route drops a body that never ends", async t => {
  const send = await uploadRoute(t)
  assert.equal(await send({}, ['%PDF-'], false), 'closed')
})

test('a save that fails, or answers in time, is never reported as late', async () => {
  const { saveState, SaveError } = loadSource('publish')
  let late = 0
  await saveState(Promise.resolve(), () => late++, 50)
  await assert.rejects(
    saveState(Promise.reject(new Error('save failed')), () => late++, 50),
    error => error instanceof SaveError && error.message === 'save failed'
  )
  assert.equal(late, 0)
})

test('a save given up on is still heard when it lands', async () => {
  const { saveState } = loadSource('publish')
  let land
  let late = 0
  await assert.rejects(saveState(new Promise(resolve => (land = resolve)), () => late++, 5), /did not answer/)
  assert.equal(late, 0)
  land()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(late, 1)
})

// The dialog in a DOM, with a stand-in for the conversion and for the provider.
async function mount(t, { core = 'current', value = saved(doc('old')), save = () => {}, uploadFile, sheets = 1, classNames } = {}) {
  const { JSDOM } = fromPackage('jsdom')
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://site.example/' })
  const { window } = dom
  // jsdom has no modal dialogs.
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true }
  const replaced = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  Object.assign(globalThis, globals)

  const React = fromPackage('react')
  const { createRoot } = fromPackage('react-dom/client')
  const Context = React.createContext(null)
  const page = { writes: [], uploads: [], revoked: [], confirms: [], answer: true }
  window.confirm = message => (page.confirms.push(message), page.answer)
  t.mock.method(URL, 'revokeObjectURL', url => page.revoked.push(url))

  function Provider({ children }) {
    const [content, setState] = React.useState(value === null ? {} : { menu: { value } })
    page.held = () => content.menu?.value
    const setContent = async (key, written) => {
      page.writes.push(written)
      const show = () => setState(old => ({ ...old, [key]: { value: written } }))
      if (core === '0.0.x') show()
      await save(page.writes.length, written)
      if (core === 'current') show()
    }
    return React.createElement(Context.Provider, { value: { isAdmin: true, content, setContent } }, children)
  }

  const cache = new Map([
    ['@editable-ui/core', { useEditableContext: () => React.useContext(Context) }],
    ['convert', {
      loadPdfjs: async () => {},
      convertPdf: async ({ doublePages }) => ({
        doublePages: doublePages ?? false,
        pages: Array.from({ length: sheets }, () => ({
          file: new File(['x'], 'page-001.webp', { type: 'image/webp' }),
          width: 10,
          height: 20,
        })),
      }),
    }],
  ])
  const { EditablePdf } = loadSource('EditablePdf', cache)
  const send = uploadFile ?? (async file => (page.uploads.push(file.name), `/u/${file.name}`))
  const reactRoot = createRoot(window.document.getElementById('root'))
  page.render = contentKey => React.act(async () => {
    // No key: the provider stays and the page under it has no EditablePdf, as after an in-app link.
    reactRoot.render(React.createElement(Provider, null,
      contentKey && React.createElement(EditablePdf, { contentKey, pdfjsPath: '/pdfjs', uploadFile: send, classNames })))
  })

  const settle = () => React.act(async () => {
    for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve))
  })
  page.settle = settle
  page.find = text => [...window.document.querySelectorAll('button')].find(button => button.textContent === text)
  page.text = () => window.document.body.textContent
  page.press = async text => {
    await React.act(async () => page.find(text).click())
    await settle()
  }
  page.alert = () => window.document.querySelector('[role="alert"]')?.textContent
  // Past the save's time limit. Needs mocked timers.
  page.expire = async () => {
    await React.act(async () => t.mock.timers.tick(30_000))
    await settle()
  }
  page.pick = async (name = 'new.pdf') => {
    const input = window.document.querySelector('input[type="file"]')
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['%PDF-'], name, { type: 'application/pdf' })] })
    await React.act(async () => input.dispatchEvent(new window.Event('change', { bubbles: true })))
    await settle()
  }

  t.after(async () => {
    await React.act(async () => reactRoot.unmount())
    window.close()
    for (const [key, descriptor] of replaced) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  })
  await page.render('menu')
  return page
}

const shown = value => loadSource('rules').parseState(value)

for (const core of ['current', '0.0.x']) {
  test(`with ${core} core, a retry after a failed save keeps the live document as previous`, async t => {
    const page = await mount(t, { core, save: failFirst })
    await page.press('Replace PDF')
    await page.pick()
    await page.press('Publish')
    assert.match(page.alert(), /^Publish could not be confirmed: save failed\. Press Publish to try again, or reload/)
    // 0.0.x goes on showing what it could not save; nothing is written back over it.
    assert.equal(shown(page.held()).current.name, core === 'current' ? 'old.pdf' : 'new.pdf')
    assert.equal(page.writes.length, 1)
    await page.press('Publish')
    assert.match(page.text(), /Visitors now see the new document/)
    assert.deepEqual([shown(page.held()).current.name, shown(page.held()).previous.name], ['new.pdf', 'old.pdf'])
    // The files that went up the first time were not sent again.
    assert.deepEqual(page.uploads, ['new.pdf', 'page-001.webp'])
  })
}

test('after a failed first save on 0.0.x the built-in document is still the previous one', async t => {
  const page = await mount(t, { core: '0.0.x', value: null, save: failFirst })
  await page.press('Replace PDF')
  await page.pick()
  await page.press('Publish')
  assert.equal(page.writes.length, 1)
  assert.equal(page.find('Restore previous'), undefined)
  await page.press('Publish')
  assert.deepEqual([shown(page.held()).previous, shown(page.held()).hasPrevious], [null, true])
})

test('on 0.0.x a failed save, then leaving the page and coming back, keeps the live document as previous', async t => {
  const page = await mount(t, { core: '0.0.x', save: failFirst })
  await page.press('Replace PDF')
  await page.pick()
  await page.press('Publish')
  await page.press('Cancel')
  await page.render(null)
  await page.render('menu')
  // The provider still shows new.pdf, which was never live.
  assert.equal(shown(page.held()).current.name, 'new.pdf')
  // Not compared as an element: printing one on failure exhausts the memory.
  assert.equal(Boolean(page.find('Restore previous')), false)
  await page.press('Replace PDF')
  await page.pick('other.pdf')
  await page.press('Publish')
  assert.deepEqual(names(page), ['other.pdf', 'old.pdf'])
})

test('an unconfirmed publish is not called unpublished, and its warning stays beside the button', async t => {
  const page = await mount(t, { core: '0.0.x', save: failFirst, classNames: { error: 'mine' } })
  const note = /This page may show the last change even if it was not saved/
  await page.press('Replace PDF')
  await page.pick()
  await page.press('Publish')
  assert.match(page.alert(), /This page may show the change even if it was not saved\./)
  assert.doesNotMatch(page.text(), /Nothing is published yet/)
  await page.press('Cancel')
  assert.match(page.text(), note)
  await page.render(null)
  await page.render('menu')
  assert.match(page.text(), note)
  await page.press('Replace PDF')
  await page.pick()
  assert.match(page.text(), /1 page ready\. The last change could not be confirmed\./)
  const warning = document.querySelector('dialog [role="status"] span')
  assert.deepEqual([warning?.className, warning?.textContent], ['mine', 'The last change could not be confirmed.'])
  await page.press('Publish')
  assert.match(page.text(), /Visitors now see the new document/)
  assert.doesNotMatch(page.text(), note)
})

test('a restore that lands late does not go on claiming the site after a newer publish', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const saves = pendingSaves()
  const page = await mount(t, { value: restorable, save: saves.save })
  await page.press('Restore previous')
  await page.expire()
  await page.press('Replace PDF')
  await page.pick()
  saves.calls[0].resolve()
  await page.settle()
  assert.match(page.text(), /Previous document restored\./)
  await page.press('Publish')
  saves.calls[1].resolve()
  await page.settle()
  assert.doesNotMatch(page.text(), /Previous document restored\./)
  assert.deepEqual(names(page), ['new.pdf', 'older.pdf'])
})

test('publishing with no loaded document asks first, and a refusal sends nothing', async t => {
  const page = await mount(t, { value: null })
  await page.press('Replace PDF')
  await page.pick()
  page.answer = false
  await page.press('Publish')
  assert.match(page.confirms[0], /first PDF published here\?.*reload the page first/)
  assert.deepEqual([page.uploads, page.writes], [[], []])
  page.answer = true
  await page.press('Publish')
  assert.equal(shown(page.held()).current.name, 'new.pdf')
})

test('publishing over a loaded document asks nothing', async t => {
  const page = await mount(t)
  await page.press('Replace PDF')
  await page.pick()
  await page.press('Publish')
  assert.deepEqual([page.confirms, shown(page.held()).previous.name], [[], 'old.pdf'])
})

test('an empty preview cannot be published', async t => {
  const page = await mount(t, { sheets: 0 })
  await page.press('Replace PDF')
  await page.pick()
  await page.press('Publish')
  assert.deepEqual([page.uploads, page.writes], [[], []])
})

test('another content key drops a prepared preview', async t => {
  const page = await mount(t)
  await page.press('Replace PDF')
  await page.pick()
  await page.render('other')
  assert.equal(page.find('Publish'), undefined)
  assert.equal(page.revoked.length, 1)
  assert.deepEqual(page.writes, [])
})

test('another content key stops an upload and saves nothing', async t => {
  const sent = []
  const page = await mount(t, {
    uploadFile: (file, { signal }) => new Promise(resolve => sent.push({ signal, resolve })),
  })
  await page.press('Replace PDF')
  await page.pick()
  await page.press('Publish')
  await page.render('other')
  assert.ok(sent.length > 0 && sent.every(({ signal }) => signal.aborted))
  sent.forEach(({ resolve }) => resolve('/u/late'))
  await page.settle()
  assert.deepEqual(page.writes, [])
})

test('a second press of Publish starts nothing', async t => {
  const sent = []
  const page = await mount(t, { uploadFile: file => new Promise(() => sent.push(file.name)) })
  await page.press('Replace PDF')
  await page.pick()
  await page.press('Publish')
  await page.press('Publish')
  assert.deepEqual(sent, ['new.pdf', 'page-001.webp'])
})

test('closing during an upload asks, warns on leaving, and returns focus and memory', async t => {
  const signals = []
  const page = await mount(t, {
    uploadFile: (file, { signal }) => new Promise(() => signals.push(signal)),
  })
  const leave = () => {
    const event = new window.Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  }
  await page.press('Replace PDF')
  await page.pick()
  assert.equal(leave(), false)
  await page.press('Publish')
  assert.equal(leave(), true)
  page.answer = false
  await page.press('Cancel')
  assert.match(page.confirms.at(-1), /Stop the upload/)
  assert.equal(signals[0].aborted, false)
  page.answer = true
  await page.press('Cancel')
  assert.equal(signals[0].aborted, true)
  assert.equal(leave(), false)
  assert.equal(document.activeElement, page.find('Replace PDF'))
  assert.equal(page.revoked.length, 1)
  assert.deepEqual(page.writes, [])
})

test('a save that never answers can be closed, without claiming it was cancelled', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const page = await mount(t, { save: () => new Promise(() => {}) })
  await page.press('Replace PDF')
  await page.pick()
  await page.press('Publish')
  assert.match(page.text(), /Saving…/)
  await fromPackage('react').act(async () => t.mock.timers.tick(30_000))
  await page.settle()
  assert.match(page.text(), /could not be confirmed: the site did not answer in time/)
  assert.doesNotMatch(page.text(), /has not changed/)
  await page.press('Cancel')
  assert.doesNotMatch(page.text(), /Saving|page-001/)
  assert.equal(page.find('Cancel'), undefined)
})

test('a restore whose save fails says the outcome is unknown', async t => {
  const page = await mount(t, { value: saved(doc('old'), doc('older'), true), save: failFirst })
  await page.press('Restore previous')
  assert.match(page.text(), /Restore could not be confirmed: save failed/)
  await page.press('Restore previous')
  assert.equal(shown(page.held()).current.name, 'older.pdf')
})

test('on 0.0.x a failed save writes nothing back over a newer live document', async t => {
  // This tab still holds x; another admin has published y since it was opened.
  let live = saved(doc('y'))
  const page = await mount(t, {
    core: '0.0.x',
    value: saved(doc('x')),
    save: (call, written) => {
      failFirst(call)
      live = written
    },
  })
  await page.press('Replace PDF')
  await page.pick()
  await page.press('Publish')
  assert.equal(live, saved(doc('y')))
  assert.equal(page.writes.length, 1)
  assert.doesNotMatch(page.text(), /has not changed/)
})

// Each save waits until the test answers it.
function pendingSaves() {
  const calls = []
  return { calls, save: () => new Promise((resolve, reject) => calls.push({ resolve, reject })) }
}
const restorable = saved(doc('old'), doc('older'), true)
const names = page => [shown(page.held()).current.name, shown(page.held()).previous.name]

for (const core of ['current', '0.0.x']) {
  const slow = async (t, value) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const saves = pendingSaves()
    const page = await mount(t, { core, value, save: saves.save })
    const answer = async (index, error) => {
      error ? saves.calls[index].reject(error) : saves.calls[index].resolve()
      await page.settle()
    }
    return { page, answer }
  }

  test(`with ${core} core, a publish that lands after the limit ends as published`, async t => {
    const { page, answer } = await slow(t)
    await page.press('Replace PDF')
    await page.pick()
    await page.press('Publish')
    await page.expire()
    assert.match(page.alert(), /could not be confirmed/)
    await answer(0)
    assert.match(page.text(), /Visitors now see the new document/)
    assert.equal(page.alert(), undefined)
    assert.equal(page.find('Publish'), undefined)
    assert.equal(document.activeElement, page.find('Close'))
    assert.deepEqual(names(page), ['new.pdf', 'old.pdf'])
    assert.equal(page.writes.length, 1)
  })

  test(`with ${core} core, a restore that lands after the limit ends as restored`, async t => {
    const { page, answer } = await slow(t, restorable)
    await page.press('Restore previous')
    assert.equal(page.find('Replace PDF').getAttribute('aria-disabled'), 'true')
    await page.expire()
    assert.equal(page.find('Replace PDF').getAttribute('aria-disabled'), 'false')
    assert.match(page.alert(), /Restore could not be confirmed/)
    await answer(0)
    assert.match(page.text(), /Previous document restored\./)
    assert.equal(page.alert(), undefined)
    assert.deepEqual(names(page), ['older.pdf', 'old.pdf'])
    assert.equal(page.writes.length, 1)
  })

  test(`with ${core} core, a publish that lands during its retry is a success although the retry fails`, async t => {
    const { page, answer } = await slow(t)
    await page.press('Replace PDF')
    await page.pick()
    await page.press('Publish')
    await page.expire()
    await page.press('Publish')
    await answer(0)
    await answer(1, new Error('save failed'))
    assert.match(page.text(), /Visitors now see the new document/)
    assert.equal(page.alert(), undefined)
    assert.deepEqual(names(page), ['new.pdf', 'old.pdf'])
    assert.equal(page.writes.length, 2)
  })

  test(`with ${core} core, a restore that lands during its retry is a success although the retry fails`, async t => {
    const { page, answer } = await slow(t, restorable)
    await page.press('Restore previous')
    await page.expire()
    await page.press('Restore previous')
    await answer(0)
    await answer(1, new Error('save failed'))
    assert.match(page.text(), /Previous document restored\./)
    assert.equal(page.alert(), undefined)
    assert.deepEqual(names(page), ['older.pdf', 'old.pdf'])
    assert.equal(page.writes.length, 2)
  })

  test(`with ${core} core, an older save that lands first is the previous of the next publish`, async t => {
    const { page, answer } = await slow(t)
    await page.press('Replace PDF')
    await page.pick()
    await page.press('Publish')
    await page.expire()
    await page.pick('other.pdf')
    await page.press('Publish')
    await answer(0)
    await answer(1, new Error('save failed'))
    await page.press('Publish')
    await answer(2)
    assert.deepEqual(names(page), ['other.pdf', 'new.pdf'])
  })

  test(`with ${core} core, late saves of a replaced file do not mark the next one published`, async t => {
    const { page, answer } = await slow(t)
    await page.press('Replace PDF')
    await page.pick()
    await page.press('Publish')
    await page.expire()
    await page.press('Publish')
    await page.expire()
    await page.pick('other.pdf')
    await answer(0)
    await answer(1)
    assert.match(page.text(), /ready\. Nothing is published yet/)
    assert.ok(page.find('Publish'))
  })
}


// Inline styles as jsdom stores them, so that the order of writing does not matter.
const declared = style => Object.fromEntries(Array.from(style, name => [name, style.getPropertyValue(name)]))
const styles = css => {
  const element = document.createElement('i')
  element.style.cssText = css
  return declared(element.style)
}

// The look of each part before it could be styled, apart from the button font, and what stays with a class.
const flexRow = 'display: inline-flex; flex-wrap: wrap; align-items: center; gap: 8px'
const blackButton = 'cursor: pointer; padding: 8px 12px; background: #000; color: #fff; border: none; border-radius: 6px; font-size: 14px; font-family: inherit'
const greyButton = blackButton.replace('#000', '#eee').replace('#fff', '#333')
const frame = 'box-sizing: border-box; margin: auto; width: min(900px, calc(100% - 16px)); max-height: calc(100% - 16px); overflow: auto; text-align: left'
const surface = 'padding: 16px; border: 1px solid #ddd; border-radius: 8px; box-shadow: 0 4px 20px rgba(0,0,0,0.15); background: #fff; color: #000; font-size: 14px'
const message = 'margin: 8px 0; overflow-wrap: anywhere'
const inDialog = `${message}; color: #b00020`
const beside = `${inDialog}; background: #fff; padding: 4px 8px; border-radius: 6px`

// Every element that belongs to a part, gathered on the way through a failed restore and publish.
async function controls(t, classNames) {
  const save = call => {
    if (call < 3) throw new Error('save failed')
  }
  const page = await mount(t, { core: '0.0.x', value: restorable, classNames, save })
  const seen = []
  const see = (part, name, element, plain, kept) => {
    assert.ok(element, name)
    seen.push({ part, name, plain, kept, className: element.getAttribute('class'), style: declared(element.style) })
  }
  const host = document.getElementById('root').firstElementChild
  see('root', 'wrapper', host, flexRow, flexRow)
  see('button', 'Replace PDF', page.find('Replace PDF'), blackButton, 'cursor: pointer')
  see('secondaryButton', 'Restore previous', page.find('Restore previous'), greyButton, 'cursor: pointer')
  await page.press('Restore previous')
  see('error', 'restore error', host.querySelector('[role="alert"]'), beside, message)
  const warning = [...host.children].find(child => child.textContent.startsWith('This page may show'))
  see('error', 'unsaved warning', warning, beside, message)
  await page.press('Replace PDF')
  await page.pick()
  see('dialog', 'dialog', host.querySelector('dialog'), `${frame}; ${surface}`, frame)
  // Part of the status line, so it has no look of its own.
  see('error', 'dialog warning', host.querySelector('dialog [role="status"] span'), message, message)
  see('button', 'Publish', page.find('Publish'), blackButton, 'cursor: pointer')
  see('secondaryButton', 'Cancel', page.find('Cancel'), greyButton, 'cursor: pointer')
  await page.press('Publish')
  see('error', 'publish error', host.querySelector('dialog [role="alert"]'), inDialog, message)
  await page.press('Publish')
  see('secondaryButton', 'Close', page.find('Close'), greyButton, 'cursor: pointer')
  return seen
}

const everyPart = value => ({ root: value, button: value, secondaryButton: value, dialog: value, error: value })

for (const [given, classNames] of [['no classNames', undefined], ['empty classes', everyPart('')], ['blank classes', everyPart('  ')]]) {
  test(`with ${given} every part has the default look and no class`, async t => {
    for (const { name, className, style, plain } of await controls(t, classNames)) {
      assert.equal(className, null, name)
      assert.deepEqual(style, styles(plain), name)
    }
  })
}

for (const styled of Object.keys(everyPart())) {
  test(`a class for ${styled} lands on each of its elements and replaces only their look`, async t => {
    const seen = await controls(t, { [styled]: 'mine other' })
    assert.ok(seen.some(({ part }) => part === styled))
    for (const { part, name, className, style, plain, kept } of seen) {
      assert.equal(className, part === styled ? 'mine other' : null, name)
      assert.deepEqual(style, styles(part === styled ? kept : plain), name)
    }
  })
}

for (const [given, classNames] of [['the default look', undefined], ['custom classes', everyPart('mine')]]) {
  test(`with ${given} a disabled button is dimmed, an enabled one is not`, async t => {
    const saves = pendingSaves()
    const page = await mount(t, { value: restorable, classNames, save: saves.save })
    const looks = text => {
      const element = page.find(text)
      return [element.getAttribute('aria-disabled'), element.style.opacity, element.style.cursor]
    }
    const off = ['true', '0.5', 'default']
    const on = ['false', '', 'pointer']
    await page.press('Restore previous')
    assert.deepEqual([looks('Replace PDF'), looks('Restore previous')], [off, off])
    saves.calls[0].resolve()
    await page.settle()
    assert.deepEqual([looks('Replace PDF'), looks('Restore previous')], [on, on])
    await page.press('Replace PDF')
    await page.pick()
    await page.press('Publish')
    assert.deepEqual([looks('Publish'), looks('Cancel')], [off, off])
    saves.calls[1].resolve()
    await page.settle()
    assert.deepEqual(looks('Close'), on)
  })
}

// jsdom drops `border: none`, so the server's markup shows it.
test('a button keeps its borderless look only while it has no class', () => {
  const element = React.cloneElement(button(), { classNames: { button: 'mine' } })
  const [replace, restore] = render(element, true, saved(doc('a'), null, true)).match(/<button[^>]*>/g)
  assert.match(replace, /class="mine"/)
  assert.doesNotMatch(replace, /border|background|padding/)
  assert.doesNotMatch(restore, /class=/)
  assert.match(restore, /border:none/)
})

// Its own width is near 300px, which a padded dialog on a phone does not have.
test('the file input never gets wider than the dialog', async t => {
  const page = await mount(t, { classNames: everyPart('mine') })
  await page.press('Replace PDF')
  assert.equal(document.querySelector('input[type="file"]').style.maxWidth, '100%')
})

test('a visitor gets nothing, whatever classNames holds', () => {
  const element = React.cloneElement(button(), { classNames: everyPart('mine') })
  assert.equal(render(element, false, saved(doc('a'), null, true)), '')
})
