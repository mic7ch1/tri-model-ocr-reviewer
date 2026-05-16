# Tri-model OCR Reviewer

Single-page web app for human review of agent-adjudicated OCR decisions from a tri-model
(CRNN / Llama / Pixtral) Manchu transliteration pipeline. Fully static — no server, no
build step. All data stays in the browser.

## Live site

https://mic7ch1.github.io/tri-model-ocr-reviewer/

## What it does

The reviewer uploads three things and the app indexes them in-browser:

1. **Decisions CSV** — the agent's pick/substitute/artifact/defer choices, one row per
   3-way OCR disagreement.
2. **Crops folder** — the word-image PNGs (`<page>_c<col>-r<row>.png`).
3. **Source PDF** *(optional)* — annotated scan, for page-level context.

The app then auto-accepts high-confidence rows, pre-fills likely artifacts (words sitting
alone in a column with low agent confidence), and walks the reviewer through the
remaining queue with keyboard shortcuts. Decisions persist in `localStorage` keyed by
the decisions CSV's run ID — close the tab, come back, re-upload the same CSV, and the
queue resumes.

## Keyboard shortcuts

| key | action |
| --- | --- |
| `1` `2` `3` | pick CRNN / Llama / Pixtral |
| `space` or `O` | focus the override input |
| `Enter` | save override (or advance queue) |
| `A` | mark as artifact (delete) |
| `←` `→` | previous / next |
| `Esc` | blur override input |

## Output

Click **Download CSV** to save the reviewed file as `<original-stem>__reviewed.csv` —
schema is identical to the input plus four populated `human_*` columns
(`human_decision`, `human_final_token`, `human_reviewer`, `human_timestamp`). The
downstream `apply_agent_decisions.py` consumes this file directly.

## Run locally

The app loads ES modules and web fonts, so it needs to be served over HTTP (not
`file://`):

```bash
python3 -m http.server 8000
open http://localhost:8000/
```

## Stack

- Vanilla JS, single file (~1400 lines, no framework, no build).
- [PapaParse](https://www.papaparse.com/) (vendored) for CSV round-tripping.
- [PDF.js](https://mozilla.github.io/pdf.js/) (vendored under `vendor/pdfjs/`) for the
  optional source-PDF panel.
- `XM_BiaoHei` Manchu font, with Noto Sans Mongolian as a CDN fallback for codepoints
  XM_BiaoHei doesn't cover.

## License

App code is MIT. The vendored libraries keep their own licenses
(`vendor/pdfjs/LICENSE`).
