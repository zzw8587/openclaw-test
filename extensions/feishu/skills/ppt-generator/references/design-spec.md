# PPT Generator — Design Spec

## Canvas

- Aspect ratio: **9:16** vertical (mobile / short-video friendly)
- Max content width: ~85% of viewport; center-aligned
- One idea per slide — if you need two ideas, split into two slides

## Color

| Role           | Hex                   | Usage                              |
| -------------- | --------------------- | ---------------------------------- |
| Background     | `#000000` / `#0a0a0a` | Base + animated soft blobs         |
| Primary text   | `#ffffff`             | Headlines, key statements          |
| Secondary text | `#9ca3af`             | Subtitles, footnotes               |
| Accent         | `#3b82f6` / `#60a5fa` | Rare highlight only (one per deck) |

No gradients on text. No rainbow palettes.

## Typography

- Chinese: HarmonyOS Sans SC, Source Han Sans SC, system-ui fallback
- English: Inter, Roboto, system-ui fallback
- Title: `font-black` or `font-bold`, large (clamp 2rem–4rem)
- Body: `font-light` or `font-normal`, generous line-height (1.5–1.8)
- Max lines per slide: title 1–2, body 3–5 short lines

## Motion

- Slide transition: 300–500ms ease, opacity + slight translateY
- Background blobs: slow drift (20–40s loop), low opacity (5–15%)
- No bounce, spin, or particle storms

## Layout patterns

1. **Statement** — one bold sentence, centered
2. **Contrast** — before/after or problem/solution (two short lines)
3. **Number** — one big numeral + one line of context
4. **Quote** — short quote + attribution
5. **List** — max 3 bullets, each ≤10 characters where possible

## HTML output

- Single self-contained `.html` file
- Tailwind via CDN; Vue3 only when interactivity exceeds plain JS
- Inline critical slide data; no external asset dependencies except CDN
- Include keyboard handlers and progress bar in every deck
