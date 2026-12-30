import { useMemo } from 'react'
import { useEditableContext } from '@editable-ui/core'
import { parsePdfDocument, type PdfDocument } from './rules'

/** `fallback` also stands in for a saved value that is not valid. */
export function usePdfDocument(contentKey: string, fallback: PdfDocument): PdfDocument {
  const raw = useEditableContext().content[contentKey]?.value
  return useMemo(() => parsePdfDocument(raw), [raw]) ?? fallback
}
