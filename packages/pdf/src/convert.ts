import type * as PdfJs from 'pdfjs-dist'
import { isWide, planPages, type PlannedPage } from './rules'

const PAGE_WIDTH = 1400
// iOS Safari gives no canvas above about 16.7 million pixels.
const MAX_CANVAS_AREA = 16_000_000
const QUALITY = 0.85

/**
 * pdf.js draws what it can of a compressed stream it cannot read, a blank page even, and only logs
 * it. Its worker is started through this script, which passes that on.
 */
export const workerScript = (url: string) => `import ${JSON.stringify(url)}
const unreadable = /^(Info: .* in flate stream|Warning: Invalid stream:)/
for (const level of ['info', 'warn']) {
  const log = console[level].bind(console)
  console[level] = (...args) => {
    if (unreadable.test(args[0])) self.postMessage({ unreadableStream: true })
    // Info is on only to hear about streams; printed, the rest of it would flood the console.
    if (level === 'warn') log(...args)
  }
}`

function startWorker(url: string): Worker {
  const script = URL.createObjectURL(new Blob([workerScript(url)], { type: 'text/javascript' }))
  const worker = new Worker(script, { type: 'module' })
  // The script's address has to last while the worker starts, so it goes with the worker.
  const terminate = worker.terminate.bind(worker)
  worker.terminate = () => {
    terminate()
    URL.revokeObjectURL(script)
  }
  return worker
}

export interface LoadedPdfjs {
  pdfjs: typeof PdfJs
  /** Absolute address of the folder the site serves pdf.js from, ending in `/`. */
  base: string
}

export interface PageImage {
  file: File
  width: number
  height: number
}

/** pdf.js comes from the site, not the bundle: bundled, its modern modules break older Next.js builds. */
export async function loadPdfjs(pdfjsPath: string): Promise<LoadedPdfjs> {
  const base = new URL(`${pdfjsPath.replace(/\/+$/, '')}/`, document.baseURI).href
  const url = `${base}pdf.min.mjs`
  try {
    const pdfjs: typeof PdfJs = await import(/* webpackIgnore: true */ /* @vite-ignore */ url)
    return { pdfjs, base }
  } catch (cause) {
    console.error('[editable-ui] Could not load pdf.js', cause)
    throw new Error(`Could not load pdf.js from ${pdfjsPath}. Check that the site serves its files, then reload the page.`)
  }
}

export interface ConvertOptions {
  file: File
  maxBytes: number
  maxPages: number
  /** Left out, it is on when the PDF has a wide sheet. */
  doublePages?: boolean
  signal: AbortSignal
  onProgress: (done: number, total: number) => void
  load: () => Promise<LoadedPdfjs>
  createCanvas?: () => HTMLCanvasElement
  createWorker?: (url: string) => Worker
}

/** Turns every page of a PDF into an image, or throws: there is no partial result. */
export async function convertPdf({
  file,
  maxBytes,
  maxPages,
  doublePages,
  signal,
  onProgress,
  load,
  createCanvas = () => document.createElement('canvas'),
  createWorker = startWorker,
}: ConvertOptions): Promise<{ doublePages: boolean; pages: PageImage[] }> {
  if (file.size > maxBytes) {
    throw new Error(`This file is ${megabytes(file.size)}. The limit is ${megabytes(maxBytes)}.`)
  }
  // The PDF format allows the header anywhere in the first 1024 bytes.
  if (!(await file.slice(0, 1024).text()).includes('%PDF-')) throw new Error('This file is not a PDF.')

  const { pdfjs, base } = await load()
  const data = new Uint8Array(await file.arrayBuffer())
  stopIfAborted(signal)

  // When drawing fails part way, pdf.js still resolves the render with what it had. Only the
  // worker's message says so, which is why the worker is made here and not by pdf.js.
  let cutShort = false
  const port = createWorker(`${base}pdf.worker.min.mjs`)
  const workerLost = new Promise<never>((_, reject) => {
    port.addEventListener('error', () => reject(new Error(`Could not run the pdf.js worker from ${base}.`)))
  })
  // Handled wherever it is raced; this keeps a late error from being reported as unhandled.
  workerLost.catch(() => {})
  port.addEventListener('message', ({ data }: MessageEvent) => {
    if (data?.unreadableStream || (data?.stream && data.reason)) cutShort = true
  })
  // pdf.js can leave a load that is being destroyed unsettled, so closing does not wait on it.
  const stopped = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('Stopped')), { once: true })
  })
  stopped.catch(() => {})
  const guard = <T>(work: Promise<T>) => Promise.race([work, workerLost, stopped])

  const task = pdfjs.getDocument({
    // 5 is VerbosityLevel.INFOS, the level a damaged stream is logged at.
    worker: new pdfjs.PDFWorker({ port: port as never, verbosity: 5 }),
    data,
    cMapUrl: `${base}cmaps/`,
    standardFontDataUrl: `${base}standard_fonts/`,
    wasmUrl: `${base}wasm/`,
    iccUrl: `${base}iccs/`,
    // Makes the worker report what it cannot draw instead of leaving it out in silence.
    stopAtErrors: true,
  })
  // A destroy that fails leaves nothing for the admin to act on.
  const destroy = () => task.destroy().catch(cause => console.warn('[editable-ui] Could not close the PDF', cause))
  // A stream that could not be read before any page was drawn is not one page's fault.
  const refuseIfDamaged = () => {
    if (cutShort) throw damagedError()
  }

  try {
    const pdf = await guard(task.promise.catch(cause => {
      throw openError(cause)
    }))
    refuseIfDamaged()
    // A damaged page tree can report no pages, which would save as a document nothing can read.
    if (!(pdf.numPages >= 1)) throw new Error('This PDF has no pages.')
    if (pdf.numPages > maxPages) {
      throw new Error(`This PDF has ${pdf.numPages} pages. The limit is ${maxPages}.`)
    }

    const sheets: { width: number; height: number }[] = []
    for (let number = 1; number <= pdf.numPages; number++) {
      stopIfAborted(signal)
      const { width, height } = await onPage(number, async () =>
        (await guard(pdf.getPage(number))).getViewport({ scale: 1 })
      )
      sheets.push({ width, height })
    }
    refuseIfDamaged()

    const double = doublePages ?? sheets.some(isWide)
    const plan = planPages(sheets, double)
    const stem = file.name.replace(/\.pdf$/i, '')
    const pages: PageImage[] = []
    onProgress(0, plan.length)
    for (const planned of plan) {
      stopIfAborted(signal)
      const name = `${stem}-page-${String(pages.length + 1).padStart(3, '0')}`
      pages.push(await onPage(planned.sheet + 1, async () => {
        const image = await guard(renderPage(pdf, planned, name, signal, createCanvas()))
        if (cutShort) throw new Error('pdf.js could not draw the whole page')
        return image
      }))
      onProgress(pages.length, plan.length)
    }
    return { doublePages: double, pages }
  } finally {
    // A worker that is gone never answers the request to close.
    await guard(destroy()).catch(() => {})
    port.terminate()
  }
}

async function renderPage(
  pdf: PdfJs.PDFDocumentProxy,
  { sheet, half }: PlannedPage,
  name: string,
  signal: AbortSignal,
  canvas: HTMLCanvasElement
): Promise<PageImage> {
  const page = await pdf.getPage(sheet + 1)
  try {
    const full = page.getViewport({ scale: 1 })
    const width = half ? full.width / 2 : full.width
    const scale = Math.min(PAGE_WIDTH / width, Math.sqrt(MAX_CANVAS_AREA / (width * full.height)))
    canvas.width = Math.round(width * scale)
    canvas.height = Math.round(full.height * scale)
    // Shifting the sheet by one half cuts it at its exact middle.
    const viewport = page.getViewport({ scale, offsetX: half === 'right' ? -width * scale : 0 })
    const render = page.render({ canvas, viewport })
    const cancel = () => render.cancel()
    signal.addEventListener('abort', cancel, { once: true })
    try {
      await render.promise
    } finally {
      signal.removeEventListener('abort', cancel)
    }
    const blob = await toImage(canvas)
    const extension = blob.type === 'image/webp' ? 'webp' : 'jpg'
    return {
      file: new File([blob], `${name}.${extension}`, { type: blob.type }),
      width: canvas.width,
      height: canvas.height,
    }
  } finally {
    canvas.width = 0
    canvas.height = 0
    page.cleanup()
  }
}

async function toImage(canvas: HTMLCanvasElement): Promise<Blob> {
  const encode = (type: string) => new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, QUALITY))
  // A browser that cannot write WebP (Safari) answers with another type instead of failing.
  for (const type of ['image/webp', 'image/jpeg']) {
    const blob = await encode(type)
    if (blob?.type === type) return blob
  }
  throw new Error('The browser could not make an image')
}

async function onPage<T>(number: number, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (cause) {
    console.error(`[editable-ui] Page ${number} failed`, cause)
    throw new Error(
      `Page ${number} could not be rendered, so nothing was prepared. Export the PDF again and check its page ${number}.`
    )
  }
}

function openError(cause: unknown): Error {
  const { name, message } = cause as Error
  if (name === 'PasswordException') {
    return new Error('This PDF needs a password. Save a copy without one and choose it again.')
  }
  if (name === 'InvalidPDFException') return damagedError()
  return new Error(`This PDF could not be read: ${message}`)
}

const damagedError = () => new Error('This PDF is damaged and cannot be read.')

function stopIfAborted(signal: AbortSignal) {
  if (signal.aborted) throw new Error('Stopped')
}

// Rounded up, so a file just over the limit does not read as equal to it.
const megabytes = (bytes: number) => `${(Math.ceil(bytes / 1024 / 102.4) / 10).toFixed(1)} MB`
