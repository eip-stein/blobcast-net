import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'

export default defineConfig({
  root: 'src/watcher',
  // Single self-contained index.html: on IPFS this makes partial loads impossible —
  // any gateway that can serve the page has the entire app.
  plugins: [viteSingleFile()],
  // Relative asset paths so the build works under IPFS gateway /ipfs/<CID>/ prefixes.
  base: './',
  // kzg-wasm locates its .wasm file via `new URL('../wasm/kzg.wasm', import.meta.url)`
  // relative to its OWN module file. esbuild's dep pre-bundler concatenates it into
  // .vite/deps/kzg-wasm.js, which changes what import.meta.url points at and breaks
  // that relative lookup (the wasm 404s and Vite's SPA fallback serves index.html
  // instead, which fails WebAssembly.instantiate with a bogus magic number). Excluding
  // it from pre-bundling keeps it served from its real path in node_modules, where the
  // relative URL still resolves to the actual .wasm file.
  optimizeDeps: { exclude: ['kzg-wasm'] },
  // Watcher is a single static page; no framework plugins needed.
  server: {
    port: 5173,
    // Escape hatch for beacon/blobscan endpoints without CORS headers:
    // uncomment and point the watcher's beacon URL at /beacon instead.
    // proxy: {
    //   '/beacon': {
    //     target: 'https://ethereum-sepolia-beacon-api.publicnode.com',
    //     changeOrigin: true,
    //     rewrite: (path) => path.replace(/^\/beacon/, ''),
    //   },
    // },
  },
  build: { outDir: '../../dist', emptyOutDir: true },
})
