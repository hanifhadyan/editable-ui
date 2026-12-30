# @editable-ui/pdf

Lets a logged-in admin replace a PDF and its page images on a live site. The admin's browser turns the PDF into one image per page, shows a preview, and saves everything with one Publish. Visitors see the old document until then, and the admin can go back to it.

Works with `@editable-ui/core` 0.0.11 and later. There is no viewer: your site draws the pages.

```sh
npm install @editable-ui/pdf
```

## Setup

### 1. Serve the pdf.js files

pdf.js is not part of this package or your bundle. Your site serves it, and it is loaded only after an admin picks a file. Tested with `pdfjs-dist` 6.5.438.

These commands copy the files into `public/pdfjs` without installing `pdfjs-dist` (which asks for a newer Node.js than old sites run):

```sh
(
  set -e
  tmp=$(mktemp -d) # everything is unpacked here, and only this folder is removed
  trap 'rm -rf "$tmp"' EXIT
  npm pack pdfjs-dist@6.5.438 --pack-destination "$tmp"
  (cd "$tmp" && tar -xzf pdfjs-dist-6.5.438.tgz) # tar reads "C:/..." as a remote host
  mkdir -p public/pdfjs
  cp "$tmp"/package/legacy/build/pdf.min.mjs "$tmp"/package/legacy/build/pdf.worker.min.mjs public/pdfjs/
  cp -r "$tmp"/package/cmaps "$tmp"/package/standard_fonts "$tmp"/package/wasm "$tmp"/package/iccs public/pdfjs/
)
```

| Copy | Needed for |
|------|------------|
| `legacy/build/pdf.min.mjs` | pdf.js |
| `legacy/build/pdf.worker.min.mjs` | its worker |
| `cmaps/` | text in fonts that are not embedded, such as Chinese |
| `standard_fonts/` | the standard PDF fonts, when not embedded |
| `wasm/` | JPEG 2000 and JBIG2 images, colour conversion |
| `iccs/` | CMYK colour |

Without `cmaps/` and `standard_fonts/`, text can be missing from the page images. The server must send `.mjs` files as JavaScript, and `pdfjsPath` must be on the same origin as the page.

The worker is started through a small script made in the browser, which reports damaged files. A site with a Content Security Policy must allow `blob:` in `worker-src`.

### 2. Add the button and show the pages

`EditablePdf` and `usePdfDocument` go inside your `EditableProvider`. A visitor gets nothing from `EditablePdf`.

```tsx
import { EditablePdf, usePdfDocument, type PdfDocument } from '@editable-ui/pdf'

// What the page shows until an admin publishes something else.
const builtIn: PdfDocument = {
  pdf: '/menu.pdf',
  name: 'menu.pdf',
  doublePages: false,
  pages: [{ src: '/menu/page-1.jpg', width: 1400, height: 1980 }],
}

async function uploadFile(file: File, { signal }: { signal: AbortSignal }) {
  const response = await fetch('/api/pdf-upload', {
    method: 'POST',
    headers: { 'Content-Type': file.type },
    body: file,
    signal,
  })
  if (!response.ok) throw new Error(`the server answered ${response.status}`)
  return (await response.json()).url as string
}

export default function Menu() {
  const menu = usePdfDocument('menu.document', builtIn)

  return (
    <main>
      <EditablePdf contentKey="menu.document" uploadFile={uploadFile} pdfjsPath="/pdfjs" />
      <a href={menu.pdf}>Download {menu.name}</a>
      {menu.pages.map((page, index) => (
        <img key={page.src} src={page.src} width={page.width} height={page.height} alt={`Page ${index + 1}`} style={{ maxWidth: '100%', height: 'auto' }} />
      ))}
    </main>
  )
}
```

`uploadFile` must resolve with a root-relative (`/...`) or `https:` address and should stop when `signal` aborts.

The document is saved as one content entry of type `attribute`, through the provider's `setContent`. On `@editable-ui/core` 0.0.x the provider saves through its `adapter` prop, so it must have one. It also loads the content through it, for visitors too.

Current core loads content in the browser for admins only. Visitors get what you pass as `initialContent`; without it they always see `builtIn`. Read it on the server with your content adapter, for admins as well. Load only the keys the page shows: everything in the props is visible to every visitor.

```tsx
// pages/menu.tsx
export async function getServerSideProps() {
  const entry = await contentAdapter.get('menu.document') // your adapter
  // Props must be plain JSON, and some adapters give `updatedAt` as a Date.
  return { props: { content: entry ? { 'menu.document': { ...entry, updatedAt: String(entry.updatedAt) } } : {} } }
}

// pages/_app.tsx
<EditableProvider isAdmin={isAdmin} initialContent={pageProps.content}>
```

A publish then shows on the next request. With `getStaticProps` it shows only after the page is rebuilt or revalidated.

### 3. Add an upload route

The built-in upload handler takes only images, so the site needs its own route for the PDF and page images. This one is for the Pages Router and takes the file as the request body. **Replace `isAdmin` with your own session check**: as written it refuses everyone.

```ts
// pages/api/pdf-upload.ts
import { randomUUID } from 'crypto'
import { mkdir, writeFile } from 'fs/promises'
import path from 'path'
import type { NextApiRequest, NextApiResponse } from 'next'

export const config = { api: { bodyParser: false } }

const MAX_BYTES = 25 * 1024 * 1024 // not below the component's maxBytes
const MAX_SECONDS = 120 // longest one upload may take
const UPLOAD_DIR = process.env.UPLOAD_DIR ?? './uploads'

// Each accepted type, with a check of what the file really holds.
const KINDS: Record<string, { extension: string; matches: (file: Buffer) => boolean }> = {
  'application/pdf': { extension: 'pdf', matches: file => file.subarray(0, 1024).includes('%PDF-') },
  'image/webp': {
    extension: 'webp',
    matches: file => file.toString('latin1', 0, 4) === 'RIFF' && file.toString('latin1', 8, 12) === 'WEBP',
  },
  'image/jpeg': { extension: 'jpg', matches: file => file[0] === 0xff && file[1] === 0xd8 && file[2] === 0xff },
}

async function isAdmin(_req: NextApiRequest): Promise<boolean> {
  return false
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' })
  if (!(await isAdmin(req))) return res.status(403).json({ error: 'Not allowed' })
  // Another site cannot send these types without a CORS preflight, which this route does not answer.
  const kind = KINDS[req.headers['content-type'] ?? '']
  if (!kind) return res.status(415).json({ error: 'Only PDF, WebP and JPEG files' })

  // Answers without reading the rest of the body, and closes the connection.
  const tooLarge = () => {
    res.setHeader('Connection', 'close')
    res.status(413).json({ error: 'File is too large' })
  }
  if (Number(req.headers['content-length']) > MAX_BYTES) return tooLarge()

  const chunks: Buffer[] = []
  let size = 0
  const deadline = setTimeout(() => req.destroy(new Error('The upload took too long')), MAX_SECONDS * 1000)
  try {
    for await (const chunk of req) {
      size += chunk.length
      if (size > MAX_BYTES) return tooLarge()
      chunks.push(chunk)
    }
  } finally {
    clearTimeout(deadline)
  }
  const file = Buffer.concat(chunks)
  if (!kind.matches(file)) return res.status(415).json({ error: 'The file does not match its type' })

  await mkdir(UPLOAD_DIR, { recursive: true })
  const name = `${randomUUID()}.${kind.extension}`
  await writeFile(path.join(UPLOAD_DIR, name), file, { flag: 'wx' })
  res.status(200).json({ url: `/uploads/${name}` })
}
```

Set the same limits in front of the route too, for example `client_max_body_size 25m;` and `client_body_timeout` in nginx.

Serve `UPLOAD_DIR` at `/uploads` with your web server or a route, or store the files in object storage and return their `https:` address. `next start` does not serve files added to `public/` after the build.

## Styling

`classNames` takes your own classes, from Tailwind or a stylesheet. A part with a class gets none of the default colours, border, radius, shadow, padding, font size or button font, so an ordinary class sets them without `!important`. Give the class everything the part needs: what it leaves out comes from your CSS reset or the browser.

| Part | What it is |
|------|------------|
| `root` | the wrapper of the buttons on the page |
| `button` | Replace PDF and Publish |
| `secondaryButton` | Restore previous, Cancel and Close |
| `dialog` | the dialog |
| `error` | every error or warning message, on the page and in the dialog |

With Tailwind:

```tsx
<EditablePdf
  contentKey="menu.document"
  uploadFile={uploadFile}
  pdfjsPath="/pdfjs"
  classNames={{
    root: 'mb-4',
    button: 'rounded-full bg-emerald-800 px-4 py-2 text-sm font-medium text-white',
    secondaryButton: 'rounded-full border border-emerald-800 bg-white px-4 py-2 text-sm text-emerald-800',
    dialog: 'rounded-2xl bg-stone-50 p-6 text-sm text-stone-900 shadow-2xl backdrop:bg-black/70',
    error: 'rounded-md bg-red-50 px-3 py-1 text-red-800',
  }}
/>
```

With plain CSS, for `classNames={{ button: 'pdf-button', secondaryButton: 'pdf-button-quiet', dialog: 'pdf-dialog', error: 'pdf-error' }}`:

```css
.pdf-button,
.pdf-button-quiet {
  padding: 10px 18px;
  border: 1px solid #14532d;
  border-radius: 999px;
  font-family: inherit;
}
.pdf-button { background: #14532d; color: #fff; }
.pdf-button-quiet { background: #fff; color: #14532d; }
.pdf-button[aria-disabled="true"] { background: #4b5563; border-color: #4b5563; }

.pdf-dialog { padding: 24px; border: 0; border-radius: 16px; background: #fafaf9; color: #1c1917; }
.pdf-dialog::backdrop { background: rgb(0 0 0 / 0.7); }
.pdf-dialog progress { accent-color: #14532d; }

.pdf-error { padding: 4px 10px; border-radius: 6px; background: #fef2f2; color: #991b1b; }
```

These stay fixed whatever the classes say: the flex row of buttons on the page, the dialog's width, height limit, centring, scrolling and left-aligned text (a `max-width` class can still make it narrower), the margin and wrapping of messages, the pointer and dimming of the buttons, and the layout of the dialog's title, file input, preview (with its page borders) and progress bar.

A disabled button is dimmed and has `aria-disabled="true"`, so `[aria-disabled="true"]` can add to that. Keyboard focus shows the browser's ring unless your CSS removes it. The file input, preview and progress bar have no part of their own: reach them from your `dialog` class, as `.pdf-dialog progress` does above. The default message beside the buttons has a white background, so give your `error` class one if the page behind is dark. If your `dialog` class is dark, also give `error` a class with readable colours.

## Reference

`EditablePdf`

| Prop | Default | |
|------|---------|--|
| `contentKey` | required | content key of the document |
| `uploadFile` | required | `(file, { signal }) => Promise<string>` |
| `pdfjsPath` | required | folder the pdf.js files are served from |
| `maxBytes` | 25 MB | largest PDF accepted |
| `maxPages` | 150 | most pages accepted in the PDF |
| `classNames` | none | classes for the controls, see [Styling](#styling); type `EditablePdfClassNames` |

`usePdfDocument(contentKey, fallback)` returns the published document, or `fallback` when nothing is published or the saved value is not valid.

`parsePdfDocument(savedValue)` returns the published document or `null`, for example in `getStaticProps`. The package is a client module, so an App Router server component cannot call it.

`PdfDocument` is `{ pdf, name, doublePages, pages: PdfPage[] }` and `PdfPage` is `{ src, width, height }`.

## Limits

- A page that pdf.js cannot draw, or a compressed stream that it cannot read, stops the conversion. Other damage may go unnoticed, so look through the preview before publishing.
- Page images are about 1400px wide, WebP, or JPEG where the browser cannot make WebP. Very tall pages are made smaller to fit the browser's canvas limit.
- "Double pages" cuts every sheet wider than it is tall at its exact middle. A wide first sheet is read as the cover: right half first, left half last.
- `maxPages` counts the pages of the PDF, so double pages can give up to twice as many images.
- "Restore previous" goes one step back.
- Files are sent three at a time. After one fails, the others get 10 seconds to finish.
- Files from a failed or cancelled publish, and versions older than the previous one, stay on the server. The exception: `@editable-ui/next` with a storage adapter that cleans up deletes unused page images that the adapter itself stored.
- A save with no answer after 30 seconds, or one that fails, may or may not have reached the server. The message says so: reload the page to check. A save that answers after the 30 seconds is then reported as done, if the dialog or button is still there.
- The last save wins. An admin whose page was opened before another admin published replaces that publish, and "Restore previous" does not bring it back. Reload before publishing when several people edit.
- The component cannot tell whether the content has loaded. When it holds no saved document it asks before publishing; an old `initialContent` is not noticed.
- On `@editable-ui/core` 0.0.x the provider shows a value before it is saved. After a failed save that tab keeps showing the unsaved document until it is reloaded; nothing is written back. The next publish from that tab still records the document that was live before as the previous one, also after a link inside the app took you away and back.
- Addresses that are not root-relative or `https:` are refused, including `http:`.
- A host's request size limit applies to the upload route (Vercel functions accept about 4.5 MB).
