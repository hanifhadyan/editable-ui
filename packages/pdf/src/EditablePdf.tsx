import React, { useEffect, useRef, useState } from 'react'
import { useEditableContext } from '@editable-ui/core'
import { convertPdf, loadPdfjs, type PageImage } from './convert'
import { SaveError, saveState, uploadAll, type UploadFile } from './publish'
import { EMPTY_STATE, parseState, publishState, restoreState, type PdfDocument, type PdfState } from './rules'

export interface EditablePdfProps {
  contentKey: string
  /** Stores one file and resolves with its root-relative or https address. */
  uploadFile: UploadFile
  /** Folder the site serves the pdf.js files from, for example `/pdfjs`. */
  pdfjsPath: string
  maxBytes?: number
  maxPages?: number
  classNames?: EditablePdfClassNames
}

/** Classes for the admin's controls. A part with a class loses its default look, not its layout. */
export interface EditablePdfClassNames {
  /** The wrapper of the buttons on the page. */
  root?: string
  /** Replace PDF and Publish. */
  button?: string
  /** Restore previous, Cancel and Close. */
  secondaryButton?: string
  dialog?: string
  /** Every error or warning message. */
  error?: string
}

// core 0.0.x keeps showing a value whose save failed. The next save builds on the one before it.
// Kept per content key and outside the component, because the provider goes on showing that value
// while the component is away from the page. `failed` is set once its save was given up on.
const unsavedByKey = new Map<string, { value: string; base: string | undefined; failed?: boolean }>()

export function EditablePdf(props: EditablePdfProps) {
  // Keyed, so that a chosen file, a retry or a message never carries over to another document.
  return <PdfControls key={props.contentKey} {...props} />
}

function PdfControls({
  contentKey,
  uploadFile,
  pdfjsPath,
  maxBytes = 25 * 1024 * 1024,
  maxPages = 150,
  classNames = {},
}: EditablePdfProps) {
  const { isAdmin, content, setContent } = useEditableContext()
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [restoring, setRestoring] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const restoreRunning = useRef(false)
  // Uploads take minutes: a save must build on the content of that moment, not of the click.
  const latest = useRef({ content, setContent })
  latest.current = { content, setContent }
  // `unsavedByKey` is not state: a change to it that the page must show is followed by this.
  // shortcut: a save that lands after the component was removed and shown again redraws the old one,
  // so the warning stays until the next render; use a subscription if that proves to matter.
  const [, redraw] = useState(0)

  if (!isAdmin) return null

  const unconfirmed = unsavedByKey.get(contentKey)?.failed === true

  const stored = () => {
    const raw = latest.current.content[contentKey]?.value
    const unsaved = unsavedByKey.get(contentKey)
    return unsaved && raw === unsaved.value ? unsaved.base : raw
  }

  // `onLate` is called when a save that was given up on lands after all.
  const save = async (change: (state: PdfState) => PdfState, onLate: () => void) => {
    const raw = stored()
    const state = parseState(raw) ?? EMPTY_STATE
    const next = change(state)
    if (next === state) throw new Error('there is nothing to go back to. Reload the page')
    const value = JSON.stringify(next)
    unsavedByKey.set(contentKey, { value, base: raw })
    const work = latest.current.setContent(contentKey, value, 'attribute').then(() => {
      // Runs for an answer that comes after the wait was given up, too.
      const unsaved = unsavedByKey.get(contentKey)
      if (unsaved?.value === value) {
        unsavedByKey.delete(contentKey)
        redraw(count => count + 1)
      }
      // An earlier save landed: the site holds it now, so the later unsaved one builds on it.
      else if (unsaved) unsaved.base = value
    })
    try {
      await saveState(work, onLate)
    } catch (cause) {
      const unsaved = unsavedByKey.get(contentKey)
      // Nothing left unsaved: an earlier try of this same value landed meanwhile.
      if (!unsaved) return
      unsaved.failed = true
      redraw(count => count + 1)
      throw cause
    }
  }

  const publish = async (doc: PdfDocument, onLate: () => void) => {
    // What an earlier restore reported is no longer what visitors get.
    const clear = () => {
      setStatus('')
      setError('')
    }
    await save(state => publishState(state, doc), () => {
      clear()
      onLate()
    })
    clear()
  }

  // No value can mean that nothing is published, or that the content has not loaded. Publishing over
  // an unloaded document would lose it from "Restore previous", and only the admin can tell which.
  const mayPublish = () =>
    stored() !== undefined ||
    window.confirm(
      'Is this the first PDF published here? Press OK to publish. If not, press Cancel and reload the page ' +
        'first, so the current document can be restored later.'
    )

  const restore = async () => {
    if (restoreRunning.current) return
    if (!window.confirm('Restore the previous document? Visitors will see it at once.')) return
    restoreRunning.current = true
    setRestoring(true)
    setError('')
    setStatus('Restoring…')
    const restored = () => {
      setError('')
      setStatus('Previous document restored.')
    }
    try {
      await save(restoreState, restored)
      restored()
    } catch (cause) {
      setStatus('')
      setError(failureText('Restore', cause))
    } finally {
      restoreRunning.current = false
      setRestoring(false)
    }
  }

  const panelError = part(classNames.error, errorLayout, panelErrorLook)

  return (
    <span {...part(classNames.root, rootLayout)}>
      <button
        ref={buttonRef}
        type="button"
        {...buttonPart(classNames.button, buttonLook, restoring)}
        onClick={() => {
          if (restoreRunning.current) return
          setStatus('')
          setError('')
          setOpen(true)
        }}
      >
        Replace PDF
      </button>
      {parseState(stored())?.hasPrevious && (
        // aria-disabled, unlike disabled, leaves the focus where it is.
        <button type="button" {...buttonPart(classNames.secondaryButton, secondaryLook, restoring)} onClick={restore}>
          Restore previous
        </button>
      )}
      <span role="status">{status}</span>
      {error && <span role="alert" {...panelError}>{error}</span>}
      {unconfirmed && (
        <span {...panelError}>
          This page may show the last change even if it was not saved. Reload it to see what visitors get.
        </span>
      )}
      {open && (
        <ReplaceDialog
          classNames={classNames}
          uploadFile={uploadFile}
          pdfjsPath={pdfjsPath}
          maxBytes={maxBytes}
          maxPages={maxPages}
          mayPublish={mayPublish}
          unconfirmed={unconfirmed}
          publish={publish}
          onClose={() => {
            setOpen(false)
            buttonRef.current?.focus()
          }}
        />
      )}
    </span>
  )
}

interface ReplaceDialogProps {
  classNames: EditablePdfClassNames
  uploadFile: UploadFile
  pdfjsPath: string
  maxBytes: number
  maxPages: number
  mayPublish: () => boolean
  /** The last save has no known outcome, so the live document may be the new one already. */
  unconfirmed: boolean
  publish: (doc: PdfDocument, onLate: () => void) => Promise<void>
  onClose: () => void
}

type Phase = 'idle' | 'preparing' | 'ready' | 'uploading' | 'saving' | 'done'
type Preview = PageImage & { url: string }

function ReplaceDialog({
  classNames,
  uploadFile,
  pdfjsPath,
  maxBytes,
  maxPages,
  mayPublish,
  unconfirmed,
  publish,
  onClose,
}: ReplaceDialogProps) {
  const [phase, setPhaseState] = useState<Phase>('idle')
  const [file, setFile] = useState<File | null>(null)
  const [doublePages, setDoublePages] = useState<boolean>()
  const [pages, setPages] = useState<Preview[] | null>(null)
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  const [error, setError] = useState('')
  const dialogRef = useRef<HTMLDialogElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  // Read by event handlers, which must see the phase before React renders it.
  const phaseRef = useRef<Phase>('idle')
  // The conversion or upload in progress; aborting it makes its late results count for nothing.
  const job = useRef<AbortController | null>(null)
  const uploaded = useRef(new Map<File, string>())
  const previewUrls = useRef<string[]>([])

  const setPhase = (next: Phase) => {
    phaseRef.current = next
    setPhaseState(next)
  }

  const dropPreview = () => {
    previewUrls.current.forEach(url => URL.revokeObjectURL(url))
    previewUrls.current = []
    setPages(null)
  }

  // Page images of an earlier preview can never be sent again; the PDF itself can.
  const forgetUploads = (keep: File) => {
    for (const sent of uploaded.current.keys()) {
      if (sent !== keep) uploaded.current.delete(sent)
    }
  }

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
    return () => {
      job.current?.abort()
      previewUrls.current.forEach(url => URL.revokeObjectURL(url))
    }
  }, [])

  const busy = phase === 'uploading' || phase === 'saving'

  useEffect(() => {
    if (!busy) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [busy])

  const prepare = async (source: File, double?: boolean) => {
    job.current?.abort()
    const { signal } = (job.current = new AbortController())
    dropPreview()
    forgetUploads(source)
    setDoublePages(double)
    setError('')
    setProgress({ done: 0, total: 0 })
    setPhase('preparing')
    try {
      const result = await convertPdf({
        file: source,
        maxBytes,
        maxPages,
        doublePages: double,
        signal,
        onProgress: (done, total) => {
          if (!signal.aborted) setProgress({ done, total })
        },
        load: () => loadPdfjs(pdfjsPath),
      })
      if (signal.aborted) return
      const previews = result.pages.map(page => ({ ...page, url: URL.createObjectURL(page.file) }))
      previewUrls.current = previews.map(page => page.url)
      setPages(previews)
      setDoublePages(result.doublePages)
      setPhase('ready')
    } catch (cause) {
      if (signal.aborted) return
      setError(messageOf(cause))
      setPhase('idle')
    }
  }

  const pick = (event: React.ChangeEvent<HTMLInputElement>) => {
    const picked = event.target.files?.[0]
    if (!picked) return
    const source = picked.type === 'application/pdf'
      ? picked
      : new File([picked], picked.name, { type: 'application/pdf' })
    setFile(source)
    void prepare(source)
  }

  const publishNow = async () => {
    if (phaseRef.current !== 'ready' || !file || !pages?.length || doublePages === undefined) return
    if (!mayPublish()) return
    // An earlier try that lands late must no longer speak for the dialog.
    job.current?.abort()
    const { signal } = (job.current = new AbortController())
    setError('')
    setPhase('uploading')
    const files = [file, ...pages.map(page => page.file)]
    const published = () => {
      if (signal.aborted) return
      setError('')
      setPhase('done')
      closeRef.current?.focus()
    }
    try {
      const [pdf, ...sources] = await uploadAll(files, uploadFile, uploaded.current, signal, done => {
        if (!signal.aborted) setProgress({ done, total: files.length })
      })
      if (signal.aborted) return
      setPhase('saving')
      await publish(
        {
          pdf,
          name: file.name,
          doublePages,
          pages: pages.map(({ width, height }, index) => ({ src: sources[index], width, height })),
        },
        published
      )
      published()
    } catch (cause) {
      if (signal.aborted) return
      setError(failureText('Publish', cause))
      setPhase('ready')
    }
  }

  const finish = () => {
    job.current?.abort()
    dialogRef.current?.close()
    onClose()
  }

  const requestClose = () => {
    // A save cannot be called back, so wait for its answer.
    if (phaseRef.current === 'saving') return
    if (phaseRef.current === 'uploading' && !window.confirm('Stop the upload and close? Nothing will be published.')) {
      return
    }
    finish()
  }

  const count = pages ? `${pages.length} ${pages.length === 1 ? 'page' : 'pages'}` : ''
  const statusText = {
    idle: '',
    preparing: progress.total
      ? `Preparing page ${Math.min(progress.done + 1, progress.total)} of ${progress.total}…`
      : 'Reading the PDF…',
    // Elements, so that the unsaved warning inside it can take the error class.
    ready: (
      <>
        {count} ready.{' '}
        {unconfirmed ? (
          <span {...part(classNames.error, errorLayout)}>The last change could not be confirmed.</span>
        ) : (
          'Nothing is published yet.'
        )}
      </>
    ),
    uploading: `Uploading: ${progress.done} of ${progress.total} files sent…`,
    saving: 'Saving…',
    done: 'Published. Visitors now see the new document.',
  }[phase]

  return (
    <dialog
      ref={dialogRef}
      aria-label="Replace PDF"
      {...part(classNames.dialog, dialogLayout, dialogLook)}
      onKeyDown={event => {
        if (event.key !== 'Escape') return
        // Left to the browser, a second Escape closes the dialog without asking.
        event.preventDefault()
        requestClose()
      }}
      onCancel={event => {
        // A file input sends its own "cancel", which bubbles, when its picker is dismissed.
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        requestClose()
      }}
      onClose={finish}
    >
      <p style={{ margin: '0 0 12px', fontWeight: 600 }}>Replace PDF</p>
      <input
        type="file"
        accept="application/pdf,.pdf"
        aria-label="PDF file"
        disabled={busy}
        style={{ maxWidth: '100%' }}
        // Cleared before the picker opens, so the same file is a change too and its name stays shown.
        onClick={event => {
          event.currentTarget.value = ''
        }}
        onChange={pick}
      />
      {file && doublePages !== undefined && phase !== 'done' && (
        <label style={{ display: 'block', marginTop: 8 }}>
          <input
            type="checkbox"
            checked={doublePages}
            disabled={busy}
            onChange={event => void prepare(file, event.target.checked)}
          />{' '}
          Double pages (cut wide sheets in two)
        </label>
      )}
      {file && (
        <p style={{ margin: '8px 0', overflowWrap: 'anywhere' }}>{pages ? `${count} · ${file.name}` : file.name}</p>
      )}
      {pages && (
        <ol aria-label="Page preview" tabIndex={0} style={previewStyle}>
          {pages.map((page, index) => (
            <li key={page.url}>
              <img
                src={page.url}
                alt={`Page ${index + 1}`}
                width={page.width}
                height={page.height}
                style={{ width: '100%', height: 'auto', display: 'block', border: '1px solid #ddd' }}
              />
              <span aria-hidden="true">{index + 1}</span>
            </li>
          ))}
        </ol>
      )}
      <p role="status" style={{ margin: '8px 0' }}>{statusText}</p>
      {(phase === 'preparing' || phase === 'uploading') && progress.total > 0 && (
        <progress
          aria-label={phase === 'uploading' ? 'Upload progress' : 'Preparation progress'}
          value={progress.done}
          max={progress.total}
          style={{ width: '100%' }}
        />
      )}
      {error && <p role="alert" {...part(classNames.error, errorLayout, errorLook)}>{error}</p>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
        {pages && phase !== 'done' && (
          <button type="button" {...buttonPart(classNames.button, buttonLook, busy)} onClick={publishNow}>
            Publish
          </button>
        )}
        <button
          ref={closeRef}
          type="button"
          {...buttonPart(classNames.secondaryButton, secondaryLook, phase === 'saving')}
          onClick={requestClose}
        >
          {phase === 'done' ? 'Close' : 'Cancel'}
        </button>
      </div>
    </dialog>
  )
}

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/** Only a failure before the save is known to have left visitors alone. */
const failureText = (action: 'Publish' | 'Restore', cause: unknown) => {
  if (!(cause instanceof SaveError)) {
    const retry = action === 'Publish' ? ' Press Publish to try again.' : ''
    return `${action} failed: ${messageOf(cause)}. The published document has not changed.${retry}`
  }
  const next =
    action === 'Publish'
      ? 'Press Publish to try again, or reload to check what visitors get (you will need to choose the file again).'
      : 'Reload the page to see what visitors get.'
  // The panel says this itself, beside the buttons.
  const shown = action === 'Publish' ? ' This page may show the change even if it was not saved.' : ''
  return `${action} could not be confirmed: ${cause.message}. ${next}${shown}`
}

// An inline style beats any class, so a part with a class gets its layout only.
const part = (className: string | undefined, layout: React.CSSProperties, look?: React.CSSProperties) =>
  className?.trim() ? { className, style: layout } : { style: { ...layout, ...look } }

// aria-disabled keeps the focus but not the look of a disabled button, so that stays with any class.
const buttonPart = (className: string | undefined, look: React.CSSProperties, off: boolean) => ({
  'aria-disabled': off,
  ...part(className, off ? { cursor: 'default', opacity: 0.5 } : { cursor: 'pointer' }, look),
})

const rootLayout: React.CSSProperties = { display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }

const buttonLook: React.CSSProperties = {
  padding: '8px 12px',
  background: '#000',
  color: '#fff',
  border: 'none',
  borderRadius: 6,
  fontSize: 14,
  fontFamily: 'inherit',
}

const secondaryLook: React.CSSProperties = { ...buttonLook, background: '#eee', color: '#333' }

const errorLayout: React.CSSProperties = { margin: '8px 0', overflowWrap: 'anywhere' }

const errorLook: React.CSSProperties = { color: '#b00020' }

// Outside the dialog the page behind can be dark.
const panelErrorLook: React.CSSProperties = { ...errorLook, background: '#fff', padding: '4px 8px', borderRadius: 6 }

const dialogLayout: React.CSSProperties = {
  boxSizing: 'border-box',
  // Restated: CSS resets remove the margin that centres a modal dialog.
  margin: 'auto',
  width: 'min(900px, calc(100% - 16px))',
  maxHeight: 'calc(100% - 16px)',
  // The browser's own, restated: a class such as `overflow-hidden` would cut off the buttons.
  overflow: 'auto',
  textAlign: 'left',
}

const dialogLook: React.CSSProperties = {
  padding: 16,
  border: '1px solid #ddd',
  borderRadius: 8,
  boxShadow: '0 4px 20px rgba(0,0,0,0.15)',
  background: '#fff',
  color: '#000',
  fontSize: 14,
}

const previewStyle: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))',
  alignItems: 'start',
  gap: 8,
  maxHeight: '50vh',
  overflow: 'auto',
  margin: 0,
  padding: 0,
  listStyle: 'none',
  textAlign: 'center',
}
