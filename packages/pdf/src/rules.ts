export interface PdfPage {
  src: string
  width: number
  height: number
}

export interface PdfDocument {
  pdf: string
  name: string
  doublePages: boolean
  pages: PdfPage[]
}

/** The saved value. A `null` document means the site's built-in one. */
export interface PdfState {
  v: 1
  current: PdfDocument | null
  previous: PdfDocument | null
  /** Separates "previous is the built-in document" from "there is no previous". */
  hasPrevious: boolean
}

export const EMPTY_STATE: PdfState = { v: 1, current: null, previous: null, hasPrevious: false }

/** Only addresses that are root-relative or https may reach a page. */
export function isSafeUrl(value: unknown): value is string {
  // Browsers drop tabs and newlines and read "\" as "/", which can turn a path into another host.
  if (typeof value !== 'string' || /[\u0000-\u001f\\]/.test(value)) return false
  if (value.startsWith('/')) return !value.startsWith('//')
  if (!/^https:\/\/[^/]/i.test(value)) return false
  try {
    new URL(value)
    return true
  } catch {
    return false
  }
}

const isSize = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0

function readDocument(value: unknown): PdfDocument | null {
  if (!value || typeof value !== 'object') return null
  const { pdf, name, doublePages, pages } = value as Record<string, unknown>
  if (!isSafeUrl(pdf) || typeof name !== 'string' || typeof doublePages !== 'boolean') return null
  if (!Array.isArray(pages) || pages.length === 0) return null
  const read: PdfPage[] = []
  for (const page of pages) {
    const { src, width, height } = (page ?? {}) as Record<string, unknown>
    if (!isSafeUrl(src) || !isSize(width) || !isSize(height)) return null
    read.push({ src, width, height })
  }
  return { pdf, name, doublePages, pages: read }
}

export function parseState(value: unknown): PdfState | null {
  if (typeof value !== 'string') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const { v, current, previous, hasPrevious } = parsed as Record<string, unknown>
  if (v !== 1) return null
  const now = current === null ? null : readDocument(current)
  const before = previous === null ? null : readDocument(previous)
  if ((current !== null && !now) || (previous !== null && !before)) return null
  return { v: 1, current: now, previous: before, hasPrevious: before !== null || hasPrevious === true }
}

/** A value that is not valid gives `null`, like an absent one, and never throws. */
export function parsePdfDocument(value: unknown): PdfDocument | null {
  return parseState(value)?.current ?? null
}

export function publishState(state: PdfState, next: PdfDocument): PdfState {
  // Sent again after a save that had landed after all: what was live before it stays restorable.
  if (JSON.stringify(next) === JSON.stringify(state.current)) return { ...state, current: next }
  return { v: 1, current: next, previous: state.current, hasPrevious: true }
}

export function restoreState(state: PdfState): PdfState {
  if (!state.hasPrevious) return state
  return { v: 1, current: state.previous, previous: state.current, hasPrevious: true }
}

export interface PlannedPage {
  /** Zero-based sheet of the PDF. */
  sheet: number
  /** Set when the page is one half of a wide sheet. */
  half?: 'left' | 'right'
}

export const isWide = (sheet: { width: number; height: number }) => sheet.width > sheet.height

/** Pages in reading order. A wide first sheet is the cover: right half first, left half last. */
export function planPages(sheets: { width: number; height: number }[], doublePages: boolean): PlannedPage[] {
  const plan: PlannedPage[] = []
  let back: PlannedPage | undefined
  sheets.forEach((size, sheet) => {
    if (!doublePages || !isWide(size)) {
      plan.push({ sheet })
    } else if (sheet === 0) {
      plan.push({ sheet, half: 'right' })
      back = { sheet, half: 'left' }
    } else {
      plan.push({ sheet, half: 'left' }, { sheet, half: 'right' })
    }
  })
  return back ? [...plan, back] : plan
}
