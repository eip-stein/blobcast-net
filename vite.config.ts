import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'

export default defineConfig({
  root: 'src/watcher',
  // Single self-contained index.html: on IPFS this makes partial loads impossible —
  // any gateway that can serve the page has the entire app.
  plugins: [viteSingleFile()],
  // Relative asset paths so the build works under IPFS gateway /ipfs/<CID>/ prefixes.
  base: './',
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
