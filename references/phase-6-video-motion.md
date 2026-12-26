# Phase 6: AI video and motion graphics

## AI video (Video category)
Cloud APIs only, through media adapters and the job system: text or image to video, duration and aspect options, cost notice, cancel.

## Motion graphics (Motion category)
**Default: HyperFrames** (HTML to MP4, Apache 2.0). Needs Node 22+ and FFmpeg.
1. Download a pinned HyperFrames, headless browser and FFmpeg on first use. Check the licence of the FFmpeg build you distribute and of animation libraries such as GSAP.
2. Agent writes the composition, lints, previews, then renders.
3. Timeline scrub, editable text and colours, aspect presets, progress and cancel.
4. Limit render workers by free RAM; offer a 720p draft mode for old PCs.
5. Treat compositions as untrusted code: isolate the preview and restrict network access.

**Optional: Remotion**, not bundled by default. It is free for individuals and companies of up to 3 people; others need a paid company licence, and prompt-to-video tools fall under its per-render "Automators" plan. Read https://www.remotion.dev/docs/license/faq and ask Remotion how it applies to your app and your users before shipping it.

## Acceptance
- "10-second product intro" previews and exports an MP4 on a 16 GB PC.
