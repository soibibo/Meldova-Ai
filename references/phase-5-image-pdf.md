# Phase 5: Image and PDF studios

## Shared job system
Every generation is a job: queued, running, done, failed, cancelled. Persist provider job IDs so polling resumes after restart. Confirm before paid batches. Download results into the project, since provider URLs expire.

## Image
1. Media adapters per provider for generate and edit; Custom HTTP for others.
2. Canvas editor (Konva): layers, crop, resize, text, mask brush, undo/redo.
3. Real-time adjustments (brightness, contrast, blur, filters) with WebGL; full resolution only on export.
4. AI edits (inpaint, remove background) send image and mask to the provider. These are not instant; show progress.
5. Export PNG, JPEG, WebP. Keep version history.

## PDF
1. Generate: model writes HTML/CSS from a template, preview, print to PDF with WebView2.
2. View with PDF.js; merge, split, rotate, stamp and fill forms with `pdf-lib`.
3. Editing existing body text is out of scope. Check licences; avoid AGPL libraries unless you accept their terms.
4. Sandbox generated HTML: no scripts or remote requests.

## Acceptance
- Generate an image, mask a region, edit it, undo, export.
- Produce a multi-page PDF and merge it with another.
