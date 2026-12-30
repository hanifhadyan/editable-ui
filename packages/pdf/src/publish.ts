import { isSafeUrl } from './rules'

export type UploadFile = (file: File, options: { signal: AbortSignal }) => Promise<string>

const PARALLEL_UPLOADS = 3
// How long the other uploads get to finish once one has failed.
const FAILURE_GRACE = 10_000

/**
 * Uploads the files that `done` does not hold yet and returns every address in the order of `files`.
 * `done` outlives a failure, so the next call sends only what is still missing.
 */
export async function uploadAll(
  files: File[],
  uploadFile: UploadFile,
  done: Map<File, string>,
  signal: AbortSignal,
  onProgress: (uploaded: number) => void,
  grace = FAILURE_GRACE
): Promise<string[]> {
  const count = () => files.filter(file => done.has(file)).length
  const pending = files.filter(file => !done.has(file))
  let next = 0
  let failure: Error | undefined
  onProgress(count())

  // Aborts with `signal`, and also to drop uploads that would keep a failure from being reported.
  const attempt = new AbortController()
  const stop = () => attempt.abort()
  const stopped = new Promise<never>((_, reject) => {
    attempt.signal.addEventListener('abort', () => reject(new Error('Upload stopped')), { once: true })
  })
  stopped.catch(() => {})
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  let deadline: ReturnType<typeof setTimeout> | undefined

  const worker = async () => {
    // Uploads already on their way finish after a failure, so a retry can keep them.
    while (!failure && !attempt.signal.aborted && next < pending.length) {
      const file = pending[next++]
      try {
        // Raced, so that an upload that ignores its signal is not waited for and its late answer is dropped.
        const url = await Promise.race([uploadFile(file, { signal: attempt.signal }), stopped])
        if (!isSafeUrl(url)) throw new Error('the upload did not return a root-relative or https address')
        done.set(file, url)
        onProgress(count())
      } catch (cause) {
        failure ??= new Error(`${file.name}: ${cause instanceof Error ? cause.message : String(cause)}`)
        deadline ??= setTimeout(stop, grace)
      }
    }
  }
  await Promise.all(Array.from({ length: PARALLEL_UPLOADS }, worker))
  clearTimeout(deadline)
  signal.removeEventListener('abort', stop)

  if (signal.aborted) throw new Error('Upload stopped')
  if (failure) throw failure
  return files.map(file => done.get(file)!)
}

const SAVE_TIMEOUT = 30_000

/** A save that did not go through. Unless `putBack`, the stored value may be the new one or the old one. */
export class SaveError extends Error {
  constructor(message: string, readonly putBack: boolean) {
    super(message)
  }
}

/**
 * Saves `value` over `raw`. `read` gives what the context holds once React has caught up.
 * A save with no answer is given up on, not cancelled.
 */
export async function saveState(
  write: (value: string) => Promise<void>,
  read: () => Promise<string | undefined>,
  raw: string | undefined,
  value: string,
  timeout = SAVE_TIMEOUT
): Promise<void> {
  const noAnswer = new Error('the site did not answer in time')
  const bounded = (work: Promise<void>) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(noAnswer), timeout)
    })
    return Promise.race([work, late]).finally(() => clearTimeout(timer))
  }

  try {
    await bounded(write(value))
  } catch (cause) {
    let putBack = false
    // core 0.0.x shows the new value before it saves, and only then is there something to undo: after
    // current core's failure, writing the old value could undo another admin's publish. An unanswered
    // save is left alone, as it could still land after the roll-back.
    // shortcut: the 0.0.x roll-back writes this tab's copy, so it can undo a newer publish; needs a
    // conditional write in core.
    if (cause !== noAnswer && raw !== undefined && raw !== value && (await read()) === value) {
      try {
        await bounded(write(raw))
        putBack = true
      } catch (rollback) {
        console.error('[editable-ui] Could not put the previous document back', rollback)
      }
    }
    throw new SaveError(cause instanceof Error ? cause.message : String(cause), putBack)
  }
}
