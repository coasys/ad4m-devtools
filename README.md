# AD4M DevTools

Chrome DevTools extension for real-time debugging of AD4M applications.

## Architecture

This is a pnpm monorepo with two packages:

- **`packages/extension`** — Chrome DevTools panel (Preact + Vite)
- **`packages/bridge`** — WebSocket-first instrumentation bridge

The extension reads from `window.__AD4M_DEVTOOLS__` state exposed by the bridge.

Current bridge behavior on this branch:

- WS-RPC request/response pairing (`id` correlation)
- WebSocket event tracking (including subscription updates)
- Multi-response subscription aggregation
- Response period and byte metrics
- Socket/frame counters and totals
- Call stack capture on websocket operations/events

The bridge supports two runtime modes:

1. Integrated mode: app/SDK calls `initDevToolsBridge(client)`
2. External mode: extension injects page-world websocket monitor via `initExternalWebSocketDevTools()`

## Development

```bash
pnpm install
pnpm build
```

## Testing

```bash
pnpm test          # workspace unit tests
pnpm test:e2e      # build + Playwright integration tests
pnpm test:all      # unit + e2e
```

### Extension

```bash
cd packages/extension
pnpm dev  # watch mode
```

Load the `packages/extension/dist` directory as an unpacked Chrome extension.

The extension injects `page-inject.js` into the page world to instrument `window.WebSocket` directly when needed.

### Bridge Integration

The bridge package exports `initDevToolsBridge()` which should be called from `Ad4mClient`'s constructor:

```typescript
import { initDevToolsBridge } from '@ad4m-devtools/bridge';

// In Ad4mClient constructor:
initDevToolsBridge(this);
```

For extension-only fallback instrumentation in page context:

```typescript
import { initExternalWebSocketDevTools } from '@ad4m-devtools/bridge';

initExternalWebSocketDevTools();
```

## Report from an export

The extension's "Export" button writes a JSON file. A nightly run gets the same JSON from `window.__AD4M_DEVTOOLS__.getState()` after it injects `packages/extension/dist/page-inject.js`. Turn one or more exports into a report:

```bash
node scripts/rpc-report.mjs tab1.json tab2.json --out report/ [--label name] [--sourcemaps dist/]
```

The command needs Node 20 or later and has no dependencies. It writes two files:

- `rpc-report.md`: for each export, totals, latency over time (per second), calls by method, repeated calls (same method and parameters), callers (first app frame of the recorded stack, plus the SDK function) and calls from the last 25 % of the window. With several exports it adds a total.
- `rpc-metrics.json`: the numbers for a performance history, as `{"metrics": [{"metric", "value", "unit", "better", "params": {"export"}}]}` (the input format of ad4m's `scripts/perf/record`). The metrics are `rpc.calls`, `rpc.peak_in_flight`, `rpc.p95_ms`, `rpc.max_ms`, `rpc.repeated_calls`, `rpc.wall_ms`, `rpc.errors` and `rpc.method.<method>.calls`, each once per export (`params.export` is its label) and once with `export: "total"` when there are several. Every number is better lower. The label of an export is its file base name. `--label` names a single export; with several, each keeps its file name, so a history series per export stays put when the set of files changes.

Add `--sourcemaps <dir>` to name the original source in the caller column (for example `readAnnotations (src/nativeShapes.ts:113)` instead of `r9 (index.js:8372)`). The function name comes from the source text the map holds (`sourcesContent`): the nearest named function or method that starts at or above the line, passing over unnamed callbacks. The map's own name at the position is not used: a stack frame's position is a call site, and the map's name there is the function it calls. A path through a package manager's store is cut to `node_modules/…`, so the label stays the same across dependency pins. `<dir>` is the folder of the built app, for example `dist/` of we-web. The app must be built with source maps (`vite build --sourcemap`). For each frame, the command finds `<script file name>.map` in `<dir>` or a subfolder and maps line and column with Node's `SourceMap`. A frame whose original source is in the SDK (`@coasys/ad4m`, `ad4m/core/src`) fills the SDK column. Other `node_modules` frames are skipped. A frame with no map keeps the minified name, and the name list finds the SDK function. The label has no build hash.

The report removes query strings, tokens and authorization values from all output. Run its tests with `node --test scripts/`.

## Branches

- **`main`** — WebSocket-first bridge + external injection support

## License

MIT
