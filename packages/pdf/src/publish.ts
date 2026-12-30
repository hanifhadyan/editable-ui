import { EMPTY_STATE, isSafeUrl, type PdfState } from './rules'

export type UploadFile = (file: File, options: { signal: AbortSignal }) => Promise<string>

const PARALLEL_UPLOADS = 3

/**
 * Uploads the files that `done` does not hold yet and returns every address in the order of `files`.
 * `done` outlives a failure, so the next call sends only what is still missing.
 */
export async function uploadAll(
  files: File[],
  uploadFile: UploadFile,
  done: Map<File, string>,
  signal: AbortSignal,
  onProgress: (uploaded: number) => void
): Promise<string[]> {
  const count = () => files.filter(file => done.has(file)).length
  const pending = files.filter(file => !done.has(file))
  let next = 0
  let failure: Error | undefined
  onProgress(count())

  const worker = async () => {
    // Uploads already on their way finish after a failure, so a retry can keep them.
    while (!failure && !signal.aborted && next < pending.length) {
      const file = pending[next++]
      try {
        const url = await uploadFile(file, { signal })
        if (!isSafeUrl(url)) throw new Error('the upload did not return a root-relative or https address')
        done.set(file, url)
        onProgress(count())
      } catch (cause) {
        failure ??= new Error(`${file.name}: ${cause instanceof Error ? cause.message : String(cause)}`)
      }
    }
  }
  await Promise.all(Array.from({ length: PARALLEL_UPLOADS }, worker))

  if (signal.aborted) throw new Error('Upload stopped')
  if (failure) throw failure
  return files.map(file => done.get(file)!)
}

/** Saves `next` over `raw`, the value that is live now. */
export async function saveState(
  write: (value: string) => Promise<void>,
  raw: string | undefined,
  next: PdfState
): Promise<void> {
  try {
    await write(JSON.stringify(next))
  } catch (cause) {
    // core 0.0.x updates its state before it saves, so a failed save must be put back.
    // The save error is the one to report, whether or not this second write works.
    await write(raw ?? JSON.stringify(EMPTY_STATE)).catch(() => {})
    throw cause
  }
}
