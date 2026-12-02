/**
 * The entry for the standalone <sprs-view> bundle (`yarn build-sprs-view`,
 * vite.sprs-view.config.ts): a classic script that registers the element,
 * for pages outside this app, in the way <audio-view> is loaded here.
 *
 * The decoder is loaded from beside the script (cochlea_codec.wasm), unless
 * an element's `wasm-src` says otherwise.
 */
import { setDefaultWasmUrl } from '../codec/runtime';

const script = document.currentScript as HTMLScriptElement | null;
if (script?.src) setDefaultWasmUrl(new URL('cochlea_codec.wasm', script.src).href);

export { SprsView } from './sprs-view';
