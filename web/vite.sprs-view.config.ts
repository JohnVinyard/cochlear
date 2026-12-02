/**
 * Builds <sprs-view> into one classic script, for other pages to load (see
 * codec/web-component/README.md): `yarn build-sprs-view`.
 *
 * The app loads the codec's AudioWorklet as a separate file
 * (`worklet.ts?worker&url`); here it's compiled and inlined, as a `blob:` URL,
 * so the bundle is one file (plus the decoder's .wasm, beside it).
 */
import { build as esbuild } from 'esbuild';
import { copyFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const OUT = fileURLToPath(new URL('../codec/web-component/', import.meta.url));
const WASM = fileURLToPath(new URL('./public/codec/cochlea_codec.wasm', import.meta.url));
const INLINE = '\0inline-worklet:';

const inlineWorklet = (): Plugin => ({
    name: 'inline-worklet',
    enforce: 'pre',
    async resolveId(source, importer) {
        if (!source.endsWith('?worker&url')) return null;
        const resolved = await this.resolve(source.slice(0, -'?worker&url'.length), importer, { skipSelf: true });
        return resolved && INLINE + resolved.id;
    },
    async load(id) {
        if (!id.startsWith(INLINE)) return null;
        const result = await esbuild({
            entryPoints: [id.slice(INLINE.length)],
            bundle: true,
            write: false,
            format: 'iife',
            minify: true,
            target: 'es2022',
        });
        const code = result.outputFiles[0]!.text;
        return `export default URL.createObjectURL(new Blob([${JSON.stringify(code)}], { type: 'text/javascript' }));`;
    },
});

const copyWasm = (): Plugin => ({
    name: 'copy-wasm',
    closeBundle() {
        if (!existsSync(WASM)) throw new Error(`${WASM} is missing: run \`yarn build-codec\` first`);
        copyFileSync(WASM, `${OUT}cochlea_codec.wasm`);
    },
});

export default defineConfig({
    plugins: [inlineWorklet(), copyWasm()],
    publicDir: false,
    build: {
        outDir: OUT,
        // keep the README and demo page that live there
        emptyOutDir: false,
        target: 'es2022',
        sourcemap: true,
        lib: {
            entry: fileURLToPath(new URL('./src/elements/sprs-view.bundle.ts', import.meta.url)),
            name: 'SprsView',
            formats: ['iife'],
            fileName: () => 'sprs-view.js',
        },
    },
});
