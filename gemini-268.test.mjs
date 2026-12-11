import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { geminiWrite, leaseAgyAccount, LEASE } from './gemini.mjs';

const cfg = { command: 'fake-agy', model: 'fake', timeoutSeconds: 30, taskBriefGuard: 'off' };
const conductor = { list: async () => ({ jobs: [], total: 0 }) };
const args = (cwd, output = 'chapter.md') => ({ cwd, output, sources: ['notes.md'], prompt: 'Write a short chapter using the supplied source.' });
function fixture(t) {
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), 'gemini-268-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(path.join(cwd, 'notes.md'), 'source');
  const children = [];
  const launch = () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() { return true; } });
    child.stdin.resume();
    children.push(child);
    return child;
  };
  return { cwd, children, launch, options: { taskBriefGuard: 'off', stateDirectory: path.join(cwd, 'state') } };
}
function done(child, code = 0) {
  child.stdout.write(JSON.stringify({ event: 'result', result: { status: code ? 'FAILED' : 'SUCCESS' } }) + '\n');
  child.stdout.end();
  child.stderr.end();
  child.emit('close', code);
}

test('271 A1: late taskkill failure releases output only after tree confirmation', { skip: process.platform !== 'win32' }, async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] });
  const handles = [];
  const mock = ctx.mock.method(childProcess, 'spawn', () => {
    const handle = new EventEmitter();
    handles.push(handle);
    return handle;
  });
  syncBuiltinESMExports();
  ctx.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const harness = fixture(ctx);
  const controller = new AbortController();
  const pending = geminiWrite(cfg, args(harness.cwd), conductor, { ...harness.options, signal: controller.signal }, harness.launch);
  await new Promise(setImmediate);
  const child = harness.children[0];
  child.pid = 2147483646;
  const output = path.join(harness.cwd, 'chapter.md');
  writeFileSync(output, 'partial');
  controller.abort();
  done(child, 1);
  handles[0].emit('close', 128);
  ctx.mock.timers.tick(5000);
  const receipt = await pending;
  assert.equal(receipt.cleanup_pending, true);
  assert.equal(readFileSync(output, 'utf8'), 'partial');
  assert.equal(handles.length, 2);
  handles[1].emit('close', 2);
  ctx.mock.timers.tick(5000);
  handles[2].emit('close', 1);
  ctx.mock.timers.tick(60000);
  assert.equal(readFileSync(output, 'utf8'), 'partial');
  handles[3].emit('close', 0);
  assert.equal(await receipt.cleanup_done, true);
  assert.equal(receipt.rolled_back, true);
  const next = geminiWrite(cfg, args(harness.cwd), conductor, harness.options, harness.launch);
  await new Promise(setImmediate);
  assert.equal(harness.children.length, 2);
  done(harness.children[1], 1);
  await next;
});

test('268: overlapping real output paths cannot erase a completed writer', async (t) => {
  const h = fixture(t);
  const sub = path.join(h.cwd, 'sub');
  mkdirSync(sub);
  writeFileSync(path.join(sub, 'notes.md'), 'source');
  const first = geminiWrite(cfg, args(h.cwd, 'sub/chapter.md'), conductor, h.options, h.launch);
  const second = geminiWrite(cfg, args(sub), conductor, h.options, h.launch);
  await new Promise(setImmediate);
  const launched = h.children.length;
  const output = path.join(sub, 'chapter.md');
  writeFileSync(output, 'first completed result');
  done(h.children[0]);
  assert.equal((await first).status, 'completed');
  if (h.children[1]) done(h.children[1], 1);
  const refused = await second;
  assert.equal(launched, 1, 'same real output must have exactly one writer');
  assert.equal(refused.status, 'failed');
  assert.match(refused.error, /output.*占用/);
  assert.equal(refused.rolled_back, false);
  assert.equal(readFileSync(output, 'utf8'), 'first completed result');
});

for (const reason of ['cancellation', 'timeout']) test(`268: unconfirmed ${reason} retains output until late close and rollback`, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const h = fixture(t);
  const output = path.join(h.cwd, 'chapter.md');
  writeFileSync(output, 'original');
  const controller = new AbortController();
  const pending = geminiWrite(cfg, { ...args(h.cwd), overwrite: true }, conductor,
    { ...h.options, signal: controller.signal }, h.launch);
  await new Promise(setImmediate);
  writeFileSync(output, 'partial');
  if (reason === 'cancellation') controller.abort();
  else { now = 30_000; t.mock.timers.tick(30_000); }
  t.mock.timers.tick(5000);
  const result = await pending;
  try {
    assert.equal(result.cleanup_pending, true, 'rollback must wait for confirmed termination');
    assert.equal(result.timeout_kind, reason === 'timeout' ? 'total' : null);
    assert.match(result.error, /清理未确认/);
    assert.equal(result.rolled_back, false);
    assert.equal(readFileSync(output, 'utf8'), 'partial');
    const blockedCall = geminiWrite(cfg, { ...args(h.cwd), overwrite: true }, conductor, h.options, h.launch);
    await new Promise(setImmediate);
    if (h.children[1]) done(h.children[1], 1);
    const blocked = await blockedCall;
    assert.match(blocked.error, /output.*占用/);
    writeFileSync(output, 'late surviving process write');
  } finally {
    done(h.children[0], 1);
  }
  await result.cleanup_done;
  assert.equal(readFileSync(output, 'utf8'), 'original');
  assert.equal(typeof result.draft_path, 'string');
  assert.equal(readFileSync(result.draft_path, 'utf8'), 'late surviving process write');
  const next = geminiWrite(cfg, { ...args(h.cwd), overwrite: true }, conductor, h.options, h.launch);
  await new Promise(setImmediate);
  writeFileSync(output, 'next completed result');
  done(h.children.at(-1));
  assert.equal((await next).status, 'completed');
});

for (const mode of ['truncated response', 'trickling response', 'lost response']) {
  test(`268: lease rejects ${mode} within the request deadline`, async (t) => {
    const h = fixture(t);
    const pool = path.join(h.cwd, 'pool.json');
    writeFileSync(pool, '{"accounts":[]}');
    const intervals = [];
    const server = http.createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        if (mode === 'lost response') return response.destroy();
        response.writeHead(200, { 'content-type': 'application/json', 'content-length': '10000' });
        response.write('{"ok":true,');
        if (mode === 'truncated response') setTimeout(() => response.destroy(), 10);
        else intervals.push(setInterval(() => response.write(' '), 10));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { intervals.forEach(clearInterval); server.closeAllConnections(); server.close(); });
    writeFileSync(path.join(h.cwd, '.link-endpoint.json'), JSON.stringify({ url: `http://127.0.0.1:${server.address().port}` }));
    const oldTimeout = LEASE.timeoutMs;
    LEASE.timeoutMs = 40;
    t.after(() => { LEASE.timeoutMs = oldTimeout; });
    const request = leaseAgyAccount(pool, { holder: 'test', waitMs: 0 }).then(
      (lease) => ({ lease }), (error) => ({ error }));
    let timer;
    const result = await Promise.race([request, new Promise((resolve) => { timer = setTimeout(() => resolve({ pending: true }), 250); })]);
    clearTimeout(timer);
    assert.equal(result.pending, undefined, 'lease request remained pending beyond its deadline');
    assert.ok(result.error, 'a lost response must not fall back to the primary account');
    assert.match(result.error.message, /dsh-agy-link/);
    if (mode === 'truncated response') {
      const failed = await geminiWrite({ ...cfg, accountPool: pool, timeoutSeconds: 0.05 }, args(h.cwd), conductor, h.options, h.launch);
      assert.equal(failed.status, 'failed');
      assert.equal(failed.rolled_back, true);
      assert.equal(h.children.length, 0, 'the provider must not start without a confirmed lease');
      const next = geminiWrite(cfg, args(h.cwd), conductor, h.options, h.launch);
      await new Promise(setImmediate);
      writeFileSync(path.join(h.cwd, 'chapter.md'), 'next');
      done(h.children[0]);
      assert.equal((await next).status, 'completed', 'failed acquire must release output ownership');
    }
  });
}

test('268: entry keeps the cwd write lock while cleanup is unconfirmed', async (t) => {
  const h = fixture(t);
  const oldLocal = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = h.cwd;
  t.after(() => { if (oldLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = oldLocal; });
  const { apply } = await import('./index.mjs');
  const tools = {};
  const ctx = { tools: { register: (tool) => { tools[tool.name] = tool; }, guard() {} }, on() {}, logger: { warn() {} }, get() {} };
  apply(ctx, { workspaces: ['*'], stateDir: path.join(h.cwd, 'state'), closeoutGuard: false,
    autoVerify: 'off', taskBriefGuard: 'off', gemini: { command: 'C:\\fixture\\agy.exe' } },
  async () => ({ jobs: [], total: 0 }), h.launch);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const agent = { id: 'test', session: { header: { cwd: h.cwd }, log: [] } };
  const controller = new AbortController();
  const pending = tools.gemini_write.execute({ ...args(h.cwd), background: false }, { agent, signal: controller.signal });
  await new Promise(setImmediate);
  controller.abort();
  t.mock.timers.tick(5000);
  const receipt = await pending;
  try {
    assert.equal(receipt.cleanup_pending, true);
    const blockedCall = tools.gemini_write.execute({ ...args(h.cwd, 'other.md'), background: false }, { agent });
    await new Promise(setImmediate);
    if (h.children[1]) done(h.children[1], 1);
    const blocked = await blockedCall;
    assert.match(blocked.error, /同一任务目录/);
    assert.equal(h.children.length, 1);
  } finally { done(h.children[0], 1); }
  await receipt.cleanup_done;
  const next = tools.gemini_write.execute({ ...args(h.cwd), background: false }, { agent });
  await new Promise(setImmediate);
  writeFileSync(path.join(h.cwd, 'chapter.md'), 'next');
  done(h.children.at(-1));
  assert.equal((await next).status, 'completed');
});
