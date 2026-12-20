#!/usr/bin/env node
// Report over AD4M DevTools exports: which RPC calls, how slow, which code.
// Usage: node scripts/rpc-report.mjs <export.json>... --out <dir> [--label <name>] [--sourcemaps <dir>]
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { SourceMap } from 'node:module';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// SDK entry points. Bundles minify class names but keep method names.
const SDK_FN = /(^|\.)(PerspectiveProxy|Ad4mModel|AgentClient)\.|\.(getFlow|findAll|findOne|getSubjectProxy|ensureSDNASubjectClass)$/;
// Frames that are transport, tooling or engine internals, never the app.
const SKIP_FRAME = /page-inject|node_modules|\._(send|request|onOpen|flushWatch)\b|<anonymous>|^new Promise|^(Array|Promise|Object\.(fromEntries|entries))\.|<computed>/;

// Original source paths that belong to the SDK.
const SDK_SRC = /@coasys\/ad4m|ad4m\/core\/src|node_modules\/@coasys\//;

const SECRET_KEY = /token|authorization|jwt|password|secret|cookie/i;

// ---------- small helpers ----------
const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] : 0);
const sorted = (a) => [...a].sort((x, y) => x - y);
const stable = (v) =>
  JSON.stringify(v, (k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]]))
      : x,
  );
const redact = (v) =>
  v && typeof v === 'object'
    ? Array.isArray(v)
      ? v.map(redact)
      : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_KEY.test(k) ? '[redacted]' : redact(x)]))
    : v;

// Last line of defence: strip query strings, tokens and auth values from any text we print.
export function clean(text) {
  return String(text)
    .replace(/\b((?:https?|wss?|chrome-extension):\/\/[^\s)"'`?#]*)[?#][^\s)"'`]*/g, '$1')
    .replace(/\b(token|access_token|auth\w*|authorization|jwt|bearer)(["']?\s*[=:]\s*["']?)[^\s&"',)}]+/gi, '$1$2[redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, '[redacted]');
}

// ---------- reading one export ----------
const methodOf = (o) => o.requestBody?.type || o.path || o.operationName || 'unknown';
const endOf = (o) => o.endTime ?? (o.duration != null ? o.startTime + o.duration : undefined);

// resolve (optional): ({ rawFile, line, col }) => { src, line } | null, from makeResolver.
export function parseFrames(stack = '', resolve) {
  const lines = stack.split('\n').map((l) => l.trim());
  const frames = [];
  let asyncBreak = -1;
  for (const l of lines) {
    if (l.startsWith('--- async')) {
      if (asyncBreak < 0) asyncBreak = frames.length;
      continue;
    }
    const m = /^at (?:async )?(?:(.*?) \()?(.*?)(?::(\d+):(\d+))?\)?$/.exec(l);
    if (!m) continue;
    const [, rawFn = '', loc, line, col] = m;
    const fn = rawFn.replace(/ \[as \w+\]$/, '');
    // rawFile keeps the build hash: the source map lookup needs the real name.
    const rawFile = loc.replace(/\?.*$/, '').split('/').pop();
    const file = rawFile.replace(/-[A-Za-z0-9_-]{8}(\.m?js)$/, '$1');
    const frame = { fn, loc, file, rawFile, line, label: `${rawFn || '(anonymous)'} (${file}${line ? ':' + line : ''})` };
    const orig = resolve && line ? resolve({ rawFile, line: +line, col: +col }) : null;
    if (orig) {
      frame.mapped = true;
      frame.src = orig.src;
      frame.fn = orig.fn || `${orig.src.split('/').pop()}:${orig.line}`;
      frame.label = `${orig.fn ? orig.fn + ' ' : ''}(${orig.src}:${orig.line})`;
    }
    frames.push(frame);
  }
  return { frames, asyncBreak };
}

// Reads the .map files under dir (found once, cached). The returned function maps a bundle
// position to its original source, line and enclosing function, or returns null when no map
// covers it.
export function makeResolver(dir) {
  const files = new Map();
  for (const f of readdirSync(dir, { recursive: true })) {
    if (String(f).endsWith('.map')) files.set(basename(String(f)), join(dir, String(f)));
  }
  const maps = new Map();
  const load = (name) => {
    if (!maps.has(name)) {
      let sm = null;
      try { if (files.has(name)) sm = new SourceMap(JSON.parse(readFileSync(files.get(name), 'utf8'))); } catch { /* bad map: treat as missing */ }
      maps.set(name, sm);
    }
    return maps.get(name);
  };
  return ({ rawFile, line, col }) => {
    const sm = load(rawFile + '.map');
    const e = sm?.findEntry(line - 1, Math.max(0, col - 1));
    if (!e || !e.originalSource) return null;
    // Drop scheme prefixes, leading ../ and a package manager's store path, so the label stays
    // the same across builds and dependency pins.
    const src = e.originalSource
      .replace(/^(webpack|vite|rollup):\/\/[^/]*\//, '')
      .replace(/^.*\/node_modules\//, 'node_modules/')
      .replace(/^(\.{0,2}\/)+/, '');
    const i = sm.payload.sources.findIndex((s) => e.originalSource.endsWith(s.replace(/^(\.{0,2}\/)+/, '')));
    return { src, line: e.originalLine + 1, fn: enclosingFunction(sm.payload.sourcesContent?.[i], e.originalLine) };
  };
}

// The name of the named function or method that holds line `at` (0-based) of `text`, or ''.
// A frame's map position is a call site, where the map's own name is the callee; the source text
// names the caller. Unnamed callbacks (`(x) => …`) are passed over to the function around them.
const FUNCTION_START = /^\s*(?:export\s+)?(?:default\s+)?(?:static\s+)?(?:async\s+)?(?:function\s*\*?\s*([A-Za-z_$][\w$]*)|(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]*)?\{|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>))/;
const NOT_A_NAME = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return']);
export function enclosingFunction(text, at) {
  if (!text) return '';
  const lines = text.split('\n');
  for (let i = Math.min(at, lines.length - 1); i >= 0; i--) {
    const m = FUNCTION_START.exec(lines[i]);
    const name = m && (m[1] || m[2] || m[3]);
    if (name && !NOT_A_NAME.has(name)) return name;
  }
  return '';
}

// Returns { caller, sdk }. Caller is the first app frame; sdk is the SDK function in the stack.
// A frame resolved by a source map is an SDK frame when its source path is in the SDK;
// other frames use the SDK_FN name list.
export function callerOf(stack, resolve) {
  const { frames, asyncBreak } = parseFrames(stack, resolve);
  if (!frames.length) return { caller: '(no stack)', sdk: '' };
  const isSdk = (f) => (f.mapped ? SDK_SRC.test(f.src) : SDK_FN.test(f.fn));
  // Frames after the "--- async" marker are the transport send; use them only if nothing else exists.
  const head = asyncBreak > 0 ? frames.slice(0, asyncBreak) : frames;
  const sdkAt = head.map(isSdk).lastIndexOf(true);
  const sdkFn = sdkAt >= 0 ? head[sdkAt].fn : (frames.find(isSdk)?.fn ?? '');
  // Bundles minify class names (yx.getFlow). Keep the class only when it is a known SDK name.
  const sdk = /^(PerspectiveProxy|Ad4mModel|AgentClient)\./.test(sdkFn) ? sdkFn : sdkFn.split('.').pop();
  const skip = (f) => SKIP_FRAME.test(f.label) || SKIP_FRAME.test(f.loc) || (f.mapped && /node_modules/.test(f.src) && !SDK_SRC.test(f.src));
  const app = head.slice(sdkAt + 1).find((f) => !skip(f));
  return { caller: (app || frames[0]).label, sdk };
}

export function analyse(data, resolve) {
  const calls = (data.operations || [])
    .filter((o) => o.type === 'request' && typeof o.startTime === 'number')
    .map((o) => {
      const end = endOf(o);
      const { caller, sdk } = callerOf(o.stackTrace, resolve);
      return {
        method: methodOf(o),
        start: o.startTime,
        end,
        ms: end != null ? end - o.startTime : undefined,
        error: !!(o.errors && o.errors.length) || o.statusCode >= 400,
        params: redact(o.requestBody?.params ?? o.variables ?? o.query ?? null),
        response: o.response,
        sent: o.requestBytes || 0,
        received: o.totalResponseBytes ?? o.responseBytes ?? 0,
        caller,
        sdk,
      };
    })
    .sort((a, b) => a.start - b.start);
  const t0 = calls.length ? calls[0].start : 0;
  const t1 = calls.reduce((m, c) => Math.max(m, c.end ?? c.start), t0);
  const done = calls.filter((c) => c.ms != null);
  const lat = sorted(done.map((c) => c.ms));
  // Calls without an end time stay in flight until the end of the window.
  const inFlightAt = (t) => calls.filter((c) => c.start <= t && (c.end ?? t1 + 1) > t).length;
  let peak = 0;
  for (const c of calls) peak = Math.max(peak, inFlightAt(c.start));

  const buckets = [];
  for (let s = 0; s <= Math.floor((t1 - t0) / 1000); s++) {
    const inB = calls.filter((c) => c.start >= t0 + s * 1000 && c.start < t0 + (s + 1) * 1000);
    buckets.push({ sec: s, started: inB.length, inFlight: inFlightAt(t0 + s * 1000), p95: pct(sorted(inB.filter((c) => c.ms != null).map((c) => c.ms)), 0.95) });
  }

  const byMethod = {};
  for (const c of calls) (byMethod[c.method] ||= []).push(c);

  const groups = new Map();
  for (const c of calls) {
    const key = c.method + ' ' + stable(c.params);
    (groups.get(key) || groups.set(key, []).get(key)).push(c);
  }
  const repeats = [...groups.values()]
    .filter((g) => g.length > 1)
    .map((g) => ({ method: g[0].method, params: g[0].params, count: g.length, identical: mostCommon(g.map((c) => stable(c.response))) }))
    .sort((a, b) => b.count - a.count);

  const callers = groupCallers(calls);
  const lateFrom = t0 + (t1 - t0) * 0.75;
  const late = calls.filter((c) => c.start >= lateFrom);

  return {
    calls, t0, t1, wall: t1 - t0, peak, lat, byMethod, buckets, repeats, callers,
    late, lateCallers: groupCallers(late), lateFrom,
    errors: calls.filter((c) => c.error).length,
    unfinished: calls.length - done.length,
    sent: calls.reduce((n, c) => n + c.sent, 0),
    received: calls.reduce((n, c) => n + c.received, 0),
    repeatedCalls: repeats.reduce((n, r) => n + r.count - 1, 0),
  };
}

function mostCommon(list) {
  const n = {};
  for (const x of list) n[x] = (n[x] || 0) + 1;
  return Math.max(...Object.values(n));
}

function groupCallers(calls) {
  const m = new Map();
  for (const c of calls) {
    const g = m.get(c.caller) || m.set(c.caller, { caller: c.caller, count: 0, methods: {}, sdk: {} }).get(c.caller);
    g.count++;
    g.methods[c.method] = (g.methods[c.method] || 0) + 1;
    if (c.sdk) g.sdk[c.sdk] = (g.sdk[c.sdk] || 0) + 1;
  }
  return [...m.values()].sort((a, b) => b.count - a.count);
}

// ---------- rendering ----------
const top = (o, n = 4) =>
  Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} ×${v}`).join(', ');
const ms = (n) => `${Math.round(n)} ms`;
const cell = (s) => String(s).replace(/\|/g, '\\|');
const short = (v, n = 90) => { const s = JSON.stringify(v) ?? ''; return s.length > n ? s.slice(0, n) + '…' : s; };

function callerRows(list, n) {
  return list.slice(0, n).map((g) => `| ${g.count} | \`${cell(g.caller)}\` | ${cell(top(g.methods))} | ${cell(top(g.sdk, 2))} |`);
}
const callerHead = ['| Calls | Caller (first app frame) | Methods | SDK function |', '|---:|---|---|---|'];

function section(label, a) {
  const L = a.lat;
  const out = [`## ${label}`, ''];
  out.push('### 1. Totals', '');
  out.push(`- Calls: ${a.calls.length}`, `- Wall time (first to last call): ${ms(a.wall)}`, `- Peak calls in flight: ${a.peak}`, `- Errors: ${a.errors}`);
  if (a.unfinished) out.push(`- Calls without an end time: ${a.unfinished}`);
  out.push(`- Bytes sent / received: ${a.sent} / ${a.received}`, '');
  out.push('### 2. Latency over time', '', `Round trip: p50 ${ms(pct(L, 0.5))}, p95 ${ms(pct(L, 0.95))}, max ${ms(L[L.length - 1] ?? 0)}`, '');
  out.push('| Second | Started | In flight | p95 latency |', '|---:|---:|---:|---:|');
  for (const b of a.buckets) out.push(`| ${b.sec} | ${b.started} | ${b.inFlight} | ${ms(b.p95)} |`);
  out.push('', '### 3. Calls by method', '', '| Method | Calls | Total latency | p95 |', '|---|---:|---:|---:|');
  for (const [m, cs] of Object.entries(a.byMethod).sort((x, y) => y[1].length - x[1].length)) {
    const l = sorted(cs.filter((c) => c.ms != null).map((c) => c.ms));
    out.push(`| ${cell(m)} | ${cs.length} | ${ms(l.reduce((s, x) => s + x, 0))} | ${ms(pct(l, 0.95))} |`);
  }
  out.push('', '### 4. Repeated calls', '');
  if (!a.repeats.length) out.push('None.');
  else {
    out.push('Same method and same parameters, request ids ignored.', '', '| Count | Identical answers | Method | Parameters |', '|---:|---:|---|---|');
    for (const r of a.repeats.slice(0, 20)) out.push(`| ${r.count} | ${r.identical} | ${cell(r.method)} | \`${cell(short(r.params))}\` |`);
  }
  out.push('', '### 5. Callers', '', ...callerHead, ...callerRows(a.callers, 15));
  out.push('', '### 6. Late calls', '', `Calls started in the last 25 % of the window: ${a.late.length}`, '');
  if (a.late.length) out.push(...callerHead, ...callerRows(a.lateCallers, 10));
  return out.join('\n');
}

// One export's numbers, as metric records: { metric, value, unit, better, params: { export } }.
// Every number is better lower. A method name keeps only the characters a metric segment may hold.
function metrics(label, a) {
  const values = {
    'rpc.calls': a.calls.length,
    'rpc.peak_in_flight': a.peak,
    'rpc.p95_ms': pct(a.lat, 0.95),
    'rpc.max_ms': a.lat[a.lat.length - 1] ?? 0,
    'rpc.repeated_calls': a.repeatedCalls,
    'rpc.wall_ms': a.wall,
    'rpc.errors': a.errors,
  };
  for (const [method, cs] of Object.entries(a.byMethod)) values[`rpc.method.${method.replace(/[^A-Za-z0-9_.-]/g, '_')}.calls`] = cs.length;
  return records(label, values);
}

const records = (label, values) =>
  Object.entries(values).map(([metric, value]) => ({
    metric,
    value,
    unit: metric.endsWith('_ms') ? 'ms' : 'count',
    better: 'lower',
    params: { export: label },
  }));

// inputs: [{ label, data }]. Returns { markdown, metrics }.
export function buildReport(inputs, resolve) {
  const parts = inputs.map(({ label, data }) => ({ label, a: analyse(data, resolve) }));
  const md = ['# AD4M RPC report', ''];
  const met = [];
  if (parts.length > 1) {
    const lat = sorted(parts.flatMap((p) => p.a.lat));
    md.push('## Total over all exports', '', `- Exports: ${parts.length}`, `- Calls: ${parts.reduce((n, p) => n + p.a.calls.length, 0)}`,
      `- Errors: ${parts.reduce((n, p) => n + p.a.errors, 0)}`, `- Peak calls in flight (max of one export): ${Math.max(...parts.map((p) => p.a.peak))}`,
      `- p95 / max round trip: ${ms(pct(lat, 0.95))} / ${ms(lat[lat.length - 1] ?? 0)}`,
      `- Repeated calls: ${parts.reduce((n, p) => n + p.a.repeatedCalls, 0)}`,
      `- Bytes sent / received: ${parts.reduce((n, p) => n + p.a.sent, 0)} / ${parts.reduce((n, p) => n + p.a.received, 0)}`, '');
    met.push(...records('total', {
      'rpc.calls': parts.reduce((n, p) => n + p.a.calls.length, 0),
      'rpc.peak_in_flight': Math.max(...parts.map((p) => p.a.peak)),
      'rpc.p95_ms': pct(lat, 0.95),
      'rpc.max_ms': lat[lat.length - 1] ?? 0,
      'rpc.repeated_calls': parts.reduce((n, p) => n + p.a.repeatedCalls, 0),
      'rpc.wall_ms': Math.max(...parts.map((p) => p.a.wall)),
      'rpc.errors': parts.reduce((n, p) => n + p.a.errors, 0),
    }));
  }
  for (const { label, a } of parts) {
    md.push(section(label, a), '');
    met.push(...metrics(label, a));
  }
  return { markdown: clean(md.join('\n')), metrics: met };
}

// ---------- CLI ----------
function main(argv) {
  const files = [];
  let out, label, maps;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out = argv[++i];
    else if (argv[i] === '--sourcemaps') maps = argv[++i];
    else if (argv[i] === '--label') label = argv[++i];
    else files.push(argv[i]);
  }
  if (!files.length || !out) {
    console.error('Usage: node scripts/rpc-report.mjs <export.json>... --out <dir> [--label <name>] [--sourcemaps <dir>]');
    process.exit(2);
  }
  const inputs = files.map((f) => ({
    // Several exports keep their file names: a history series per export must not move when the
    // set of files changes.
    label: label && files.length === 1 ? label : basename(f).replace(/\.json$/, ''),
    data: JSON.parse(readFileSync(f, 'utf8')),
  }));
  const { markdown, metrics: met } = buildReport(inputs, maps && makeResolver(maps));
  mkdirSync(out, { recursive: true });
  writeFileSync(`${out}/rpc-report.md`, markdown + '\n');
  writeFileSync(`${out}/rpc-metrics.json`, JSON.stringify({ metrics: met }, null, 2) + '\n');
  console.log(`Wrote ${out}/rpc-report.md and ${out}/rpc-metrics.json`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
