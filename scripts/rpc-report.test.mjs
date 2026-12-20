import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReport, analyse, callerOf, enclosingFunction, makeResolver } from './rpc-report.mjs';

const APP = 'https://we.example/assets/index-Jvjd1234.js';
let n = 0;
function op(method, start, duration, o = {}) {
  const id = String(++n); // request ids always differ
  return {
    id: n, type: 'request', startTime: start, endTime: start + duration, duration,
    requestBody: { id, type: method, params: o.params ?? {} },
    response: o.response ?? { ok: true }, requestBytes: 10, totalResponseBytes: 100,
    errors: o.errors, stackTrace: o.stack, url: 'wss://host/ws?token=abc&authorization=Bearer-secret',
  };
}
const stack = (...frames) => frames.map((f) => `    at ${f}`).join('\n');
const exp = (operations) => ({ operations, subscriptions: [], timestamp: 0 });

test('totals, peak in flight, errors, bytes, wall time', () => {
  const a = analyse(exp([op('a.x', 1000, 500), op('a.x', 1100, 500), op('b.y', 1200, 100, { errors: [{ message: 'boom' }] }), op('c.z', 3000, 10)]));
  assert.equal(a.calls.length, 4);
  assert.equal(a.peak, 3);
  assert.equal(a.errors, 1);
  assert.equal(a.wall, 2010);
  assert.equal(a.sent, 40);
  assert.equal(a.received, 400);
});

test('repeated calls ignore request ids and count identical answers', () => {
  const p = { uuid: 'u', shapes: [1] };
  const a = analyse(exp([
    op('perspective.registerShapes', 0, 5, { params: p, response: { written: [] } }),
    op('perspective.registerShapes', 1, 5, { params: { shapes: [1], uuid: 'u' }, response: { written: [] } }),
    op('perspective.registerShapes', 2, 5, { params: p, response: { written: ['x'] } }),
    op('perspective.registerShapes', 3, 5, { params: { uuid: 'other' } }),
  ]));
  assert.equal(a.repeats.length, 1);
  assert.equal(a.repeats[0].count, 3);
  assert.equal(a.repeats[0].identical, 2);
  assert.equal(a.repeatedCalls, 2);
});

test('caller skips inject, transport and SDK frames and names the SDK function', () => {
  const s = stack(
    `Hy._send (${APP}:10:1)`,
    `obj.<computed> (chrome-extension://abc/page-inject.js:815:33)`,
    `PerspectiveProxy.getFlow (${APP}:20:5)`,
    `async renderFlows (${APP}:300:7)`,
    `async Promise.all (index 0)`,
  );
  const c = callerOf(s);
  assert.equal(c.caller, 'renderFlows (index.js:300)');
  assert.equal(c.sdk, 'PerspectiveProxy.getFlow');
  assert.equal(callerOf(stack('Foo (node_modules/x/y.js:1:1)', `appFn (${APP}:5:5)`)).caller, 'appFn (index.js:5)');
  assert.equal(callerOf('').caller, '(no stack)');
});

test('callers group by first app frame', () => {
  const s = stack(`yx.getFlow (${APP}:20:5)`, `loadFlows (${APP}:300:7)`);
  const a = analyse(exp([op('perspective.queryLinks', 0, 5, { stack: s }), op('perspective.queryLinks', 1, 5, { stack: s, params: { a: 1 } }), op('x.y', 2, 5)]));
  assert.equal(a.callers[0].caller, 'loadFlows (index.js:300)');
  assert.equal(a.callers[0].count, 2);
  assert.equal(a.callers[0].sdk.getFlow, 2);
});

test('tokens, query strings and authorization values never reach the output', () => {
  const s = stack(`f (https://we.example/a.js?token=abc:1:1)`);
  const data = exp([op('perspective.queryLinks', 0, 5, { stack: s, params: { token: 'abc', authorization: 'Bearer abc', source: 'we://x?token=abc' } })]);
  const { markdown, metrics } = buildReport([{ label: 'one', data }]);
  const all = markdown + JSON.stringify(metrics);
  for (const bad of ['token=abc', 'Bearer', 'Bearer-secret', 'authorization=', '?token']) assert.ok(!all.includes(bad), bad);
  assert.ok(!/\babc\b/.test(all));
});

test('two exports are reported each and totalled', () => {
  const one = exp([op('a.x', 0, 10), op('a.x', 5, 10, { params: { k: 1 } })]);
  const two = exp([op('b.y', 0, 20)]);
  const { markdown, metrics } = buildReport([{ label: 'tab1', data: one }, { label: 'tab2', data: two }]);
  const value = (metric, label) => metrics.find((m) => m.metric === metric && m.params.export === label)?.value;
  assert.equal(value('rpc.calls', 'tab1'), 2);
  assert.equal(value('rpc.calls', 'tab2'), 1);
  assert.equal(value('rpc.calls', 'total'), 3);
  assert.equal(value('rpc.method.a.x.calls', 'tab1'), 2);
  assert.equal(value('rpc.max_ms', 'tab2'), 20);
  assert.deepEqual(metrics.find((m) => m.metric === 'rpc.max_ms'), { metric: 'rpc.max_ms', value: 20, unit: 'ms', better: 'lower', params: { export: 'total' } });
  assert.match(markdown, /## tab1/);
  assert.match(markdown, /## tab2/);
  assert.match(markdown, /Total over all exports/);
});

test('late calls are those in the last 25 % of the window', () => {
  const a = analyse(exp([op('a', 0, 1), op('a', 100, 1), op('b', 800, 1), op('b', 1000, 0)]));
  assert.equal(a.late.length, 2);
});

// ---------- source maps ----------
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function vlq(n) {
  let v = n < 0 ? (-n << 1) | 1 : n << 1;
  let s = '';
  do {
    let d = v & 31;
    v >>>= 5;
    if (v) d |= 32;
    s += B64[d];
  } while (v);
  return s;
}
// segments: [genCol, source, srcLine, srcCol, name] (0-based); one generated line.
function mappings(segments) {
  let prev = [0, 0, 0, 0, 0];
  return segments.map((seg) => { const s = seg.map((x, i) => vlq(x - prev[i])).join(''); prev = seg; return s; }).join(',');
}

/** Source text whose line `at` (1-based) sits in `body`, which `head` opens a few lines above. */
const sourceWith = (at, head, body) => {
  const lines = Array.from({ length: at + 2 }, () => '');
  lines[at - 4] = head;
  lines[at - 2] = '  const xs = items.map((x) => {';
  lines[at - 1] = body;
  return lines.join('\n');
};

test('source maps name the original file, line and the function that holds it; SDK sources fill the SDK column', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rpc-report-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'assets', 'index-AbC123xy.js'), 'function a(){return 1}function r9(){return a()}\n');
  writeFileSync(join(dir, 'assets', 'index-AbC123xy.js.map'), JSON.stringify({
    version: 3,
    file: 'index-AbC123xy.js',
    sources: [
      '../../node_modules/.pnpm/@coasys+ad4m@1.0.0/node_modules/@coasys/ad4m/lib/index.js',
      'webpack://we/./src/nativeShapes.ts',
    ],
    sourcesContent: [
      sourceWith(41, '  async getFlow(name) {', '    return this.get(query);'),
      sourceWith(11, 'async function readAnnotations(perspective) {', '    return perspective.get(x);'),
    ],
    // The names at the call sites are the callees (`get`), which the report must not show.
    names: ['get', 'get'],
    mappings: mappings([[0, 0, 40, 2, 0], [24, 1, 10, 4, 1]]),
  }));
  const url = 'https://we.example/assets/index-AbC123xy.js';
  const s = stack(`Hy._send (${APP}:10:1)`, `a (${url}:1:5)`, `r9 (${url}:1:30)`, `async Promise.all (index 0)`);
  // Without maps the frames keep the minified names.
  assert.equal(callerOf(s).caller, 'a (index.js:1)');
  const c = callerOf(s, makeResolver(dir));
  assert.equal(c.caller, 'readAnnotations (src/nativeShapes.ts:11)');
  assert.equal(c.sdk, 'getFlow');

  const data = exp([op('perspective.queryLinks', 0, 5, { stack: s })]);
  const { markdown } = buildReport([{ label: 'one', data }], makeResolver(dir));
  const row = markdown.split('\n').find((l) => l.includes('nativeShapes'));
  assert.match(row, /\| 1 \| `readAnnotations \(src\/nativeShapes\.ts:11\)` \| perspective\.queryLinks ×1 \| getFlow ×1 \|/);
  assert.ok(!markdown.includes('AbC123xy'));
  assert.ok(!markdown.includes('.pnpm'), 'a package store path is cut to node_modules/');
});

test('the enclosing function is the nearest named one above the line; callbacks and keywords are passed over', () => {
  const text = ['class P {', '  async getFlow(name) {', '    if (x) {', '      return xs.map((l) => {', '        call(l);'].join('\n');
  assert.equal(enclosingFunction(text, 4), 'getFlow');
  assert.equal(enclosingFunction('export const load = async (p) => {\n  go();', 1), 'load');
  assert.equal(enclosingFunction('go();', 0), '');
  assert.equal(enclosingFunction(undefined, 3), '');
});
