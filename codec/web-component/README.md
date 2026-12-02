# `<sprs-view>`, standalone

An experimental viewer for cochlea codec (`.sprs`) documents that draws their
nested structure, as a treemap (boxes within boxes) or a layered graph
(roots at the top, leaves toward the bottom). It's a plain custom element:
no framework. The source is `web/src/elements/sprs-view.ts`, whose header
documents its attributes, properties, methods and events.

This directory holds the build, for pages outside the web app:

| | |
|---|---|
| `sprs-view.js` | The element, with the decoder's AudioWorklet inlined: one classic script |
| `cochlea_codec.wasm` | The decoder, loaded from beside the script |
| `index.html` | A demo page that uses only the bundle |

Build it (after `yarn build-codec`, which builds the `.wasm`) with

```bash
yarn build-sprs-view
```

## Using it from another page

Like `<audio-view>` from [web-components](https://github.com/JohnVinyard/web-components),
load the script, pinned to a tag, and use the element:

```html
<script src="https://cdn.jsdelivr.net/gh/JohnVinyard/cochlear@<tag>/codec/web-component/sprs-view.js"></script>

<sprs-view src="https://example.com/song.sprs" mode="graph" max-depth="2"></sprs-view>
```

jsDelivr serves files from a public GitHub repo at a tag, so the build has to
be committed there. Anywhere else that serves the two files side by side
works too; or set `wasm-src` to the decoder's URL.

The page needs to be able to fetch the document and the audio it refers to
(CORS), and the AudioWorklet is loaded from a `blob:` URL, which a strict
Content-Security-Policy would have to allow (`worker-src blob:` / `script-src blob:`).

Colors follow the CSS custom properties the web app uses, when they're set
on the page: `--fg`, `--muted`, `--accent`, `--panel`, `--border`, `--bg`,
`--danger`.
