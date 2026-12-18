import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import * as resumeMod from './resume.mjs';
import { processResumeRequest, processSendRequest, processGoalRequest, processAutoResume, registerResumeRequests, registerAutoWake } from './resume.mjs';

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const interrupted = () => ({ type: 'turn/end', data: { reason: { kind: 'interrupted' } } });
const blocked = () => ({ type: 'turn/end', data: { reason: { kind: 'blocked' } } });
const aborted = cause => ({ type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: cause } } } });
const start = () => ({ type: 'turn/start', data: {} });
const end = () => ({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
const goal = (extra = {}) => ({ id: 'goal-1', revision: 7, phase: 'paused', activation: 'disarmed',
  roundsStarted: 1, maxGoalRounds: 3, ...extra });
const row = (sessionId, reason, method = null) => ({ sessionId,
  status: method ? 'resumed' : 'skipped', reason, method });
const hostProcess = `${process.pid}:${performance.timeOrigin}`;
const autoDefaults = { enabled: true, maxAgeHours: 12,
  message: 'Harness 已重启，接着上次中断的地方继续。', exclude: [] };

function fixture(t, kind = 'resume') {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'conductor-resume-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = (name) => path.join(directory, name);
  const agents = new Map(), events = new Map(), rawEvents = new Map(), goalViews = new Map(), headers = new Map();
  const calls = [], messages = [], resumes = [], edits = [], wakes = [], warnings = [], cleanups = [];
  const readyCallbacks = new Set();
  const bus = new EventEmitter(), rootFiber = { state: 0 };
  agents.list = () => [...agents.values()];
  const autoResume = kind === 'autoresume' ? { ...autoDefaults, exclude: [] } : undefined;
  const claimPattern = new RegExp(`^${kind}-request\\.${uuid}\\.processing\\.json$`);
  const claims = () => fs.readdirSync(directory).filter(name => claimPattern.test(name));
  const assertClaimed = () => {
    if (autoResume) {
      const state = JSON.parse(fs.readFileSync(file('autoresume-state.json'), 'utf8'));
      assert.ok(state.hostProcess === hostProcess || state.reload?.hostProcess === hostProcess,
        'reserve this process before any scan or submission');
      return;
    }
    assert.equal(fs.existsSync(file(`${kind}-request.json`)), false);
    assert.equal(claims().length, 1, 'claim exists before any service call');
  };
  const services = {
    sessionController: { async resolveAgent(id) {
      assertClaimed();
      calls.push(['resolve', id]);
      return agents.has(id) ? { agent: agents.get(id) }
        : { error: { code: 'session/not-found', message: 'missing fixture session' } };
    } },
    sessionQuery: { async listSessions() {
      assertClaimed();
      calls.push(['list']);
      return [...headers.values()].map(header => ({ header, title: 'fixture session' }));
    }, async readSession(id) {
      assertClaimed();
      calls.push([autoResume ? 'queryRead' : 'read', id]);
      return { events: events.get(id), inheritedEventCount: 0 };
    } },
    sessionPersistence: {
      locate(header) {
        assertClaimed();
        assert.deepEqual(header, headers.get(header.id));
        calls.push(['locate', header.id]);
        return { path: file(`${header.id}.artifact`) };
      },
      async open(id, mode, options) {
        assertClaimed();
        assert.equal(mode, 'read');
        calls.push(['rawOpen', id]);
        return {
          async read(offset, limit, readOptions) {
            assert.equal(offset, 0);
            assert.equal(limit, undefined);
            assert.equal(readOptions.signal, options.signal);
            calls.push(['rawRead', id]);
            return { events: rawEvents.get(id) };
          },
          async close() { calls.push(['rawClose', id]); },
        };
      },
    },
    agents,
    goals: { get: agent => goalViews.get(agent), resume(agent, value) {
      assertClaimed();
      resumes.push({ agent, value });
    }, edit(agent, value, changes) {
      assertClaimed();
      edits.push({ agent, value, changes });
    } },
    appReady: { onReady(callback) {
      readyCallbacks.add(callback);
      return () => readyCallbacks.delete(callback);
    } },
  };
  const ctx = { root: { fiber: rootFiber }, on: (event, callback) => bus.on(event, callback),
    get: name => services[name],
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    effect(setup) { cleanups.push(setup()); } };
  t.after(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
  const add = (id, history = autoResume ? [start()] : [start(), interrupted()]) => {
    const agent = { id, status: 'idle', inbox: { hasPending: false },
      wakeDriver() { assertClaimed(); wakes.push(id); this.status = 'running'; },
      followup(message) { assertClaimed(); messages.push({ id, message }); } };
    agents.set(id, agent);
    const raw = autoResume ? history.map(event => ({ time: Date.now(), ...event })) : history;
    rawEvents.set(id, raw);
    const lastTurn = raw.findLast(event => event.type === 'turn/start' || event.type === 'turn/end');
    events.set(id, autoResume && lastTurn?.type === 'turn/start'
      ? [...raw, { ...interrupted(), time: raw.at(-1).time }] : [...raw]);
    if (autoResume) fs.writeFileSync(file(`${id}.artifact`), '');
    headers.set(id, { id, createdAt: Date.now() });
    return agent;
  };
  const write = (request) => fs.writeFileSync(file(`${kind}-request.json`), JSON.stringify(request));
  const saved = () => JSON.parse(fs.readFileSync(file(`${kind}-result.json`), 'utf8'));
  const verify = (result) => {
    for (const key of ['requestedAt', 'completedAt']) {
      assert.equal(typeof result[key], 'string');
      assert.equal(new Date(result[key]).toISOString(), result[key]);
    }
    assert.ok(Date.parse(result.completedAt) >= Date.parse(result.requestedAt));
    assert.deepEqual(saved(), result);
    assert.equal(claims().length, 0);
    assert.equal(fs.existsSync(file(`${kind}-request.json`)), false);
    return result;
  };
  const processRequest = kind === 'goal' ? processGoalRequest : kind === 'send' ? processSendRequest : processResumeRequest;
  const run = async (request) => { write(request); return verify(await processRequest({ ctx, directory })); };
  const artifact = id => file(`${id}.artifact`);
  const modified = (id, time) => fs.utimesSync(artifact(id), time / 1000, time / 1000);
  return { ctx, directory, file, artifact, modified, agents, events, rawEvents, goalViews, headers, services, calls, messages, resumes, edits, wakes, warnings,
    autoResume, bus, rootFiber, readyCallbacks, ready: () => { for (const callback of readyCallbacks) callback(); },
    cleanups, claims, add, write, saved, verify, run };
}

test('resume: absent request is a no-op, including orphaned claims', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.file('resume-request.12345678-1234-4234-8234-123456789abc.processing.json'), '{"sessions":["old"]}');
  assert.equal(await processResumeRequest(f), undefined);
  assert.equal(f.calls.length, 0);
  assert.equal(f.claims().length, 1);
  assert.equal(fs.existsSync(f.file('resume-result.json')), false);
});

test('resume: paused, blocked and disarmed active goals resume with their ID/revision', async (t) => {
  const f = fixture(t);
  for (const phase of ['paused', 'blocked', 'active']) {
    const agent = f.add(phase);
    agent.inbox.hasPending = true;
    f.goalViews.set(agent, goal({ phase }));
  }
  const result = await f.run({ sessions: ['paused', 'blocked', 'active'], message: '继续目标' });
  assert.equal(result.status, 'processed');
  assert.deepEqual(result.sessions, ['paused', 'blocked', 'active'].map(id => row(id, 'goal_resumed', 'goal')));
  assert.deepEqual(f.resumes, ['paused', 'blocked', 'active'].map(id => ({ agent: f.agents.get(id),
    value: { id: 'goal-1', revision: 7 } })));
  assert.deepEqual(f.messages, []);
  assert.deepEqual(f.wakes, []);
});

test('resume: a named session whose active goal was disarmed is rearmed while running or after a completed turn, without a prompt', async (t) => {
  const f = fixture(t);
  const running = f.add('running');
  running.status = 'running';
  f.goalViews.set(running, goal({ phase: 'active', roundsStarted: 2, maxGoalRounds: 10 }));
  f.goalViews.set(f.add('complete', [start(), end()]), goal({ phase: 'active', roundsStarted: 2, maxGoalRounds: 10 }));
  f.goalViews.set(f.add('exhausted', [start(), end()]), goal({ phase: 'active', roundsStarted: 10, maxGoalRounds: 10 }));
  f.goalViews.set(f.add('paused', [start(), end()]), goal({ phase: 'paused' }));
  const result = await f.run({ sessions: ['running', 'complete', 'exhausted', 'paused'] });
  assert.deepEqual(result.sessions, [row('running', 'goal_resumed', 'goal'), row('complete', 'goal_resumed', 'goal'),
    row('exhausted', 'not_interrupted'), row('paused', 'not_interrupted')]);
  assert.deepEqual(f.resumes.map((r) => r.agent), [f.agents.get('running'), f.agents.get('complete')]);
  assert.deepEqual(f.messages, []);
});

test('resume: a turn rejected as blocked after a restart resumes a disarmed goal but never sends a prompt', async (t) => {
  const f = fixture(t);
  const agent = f.add('goal', [start(), interrupted(), start(), blocked()]);
  agent.inbox.hasPending = true;
  f.goalViews.set(agent, goal({ phase: 'active' }));
  f.add('plain', [start(), interrupted(), start(), blocked()]);
  const result = await f.run({ sessions: ['goal', 'plain'] });
  assert.deepEqual(result.sessions, [row('goal', 'goal_resumed', 'goal'), row('plain', 'not_interrupted')]);
  assert.equal(f.resumes.length, 1);
  assert.deepEqual(f.messages, []);
  assert.deepEqual(f.wakes, []);
});

test('resume: blocked pending inbox wakes once without adding messages or changing the inbox', async (t) => {
  const f = fixture(t), agent = f.add('A', [start(), blocked()]);
  const inbox = agent.inbox = Object.freeze({ hasPending: true });
  const result = await f.run({ sessions: ['A', 'A'], message: 'Do not send this prompt' });
  assert.deepEqual(result.sessions, [row('A', 'pending_inbox_woken', 'inbox')]);
  assert.deepEqual(f.wakes, ['A']);
  assert.equal(agent.inbox, inbox);
  assert.equal(agent.inbox.hasPending, true);
  assert.deepEqual(f.messages, []);
  assert.deepEqual(f.resumes, []);
  assert.equal(await processResumeRequest(f), undefined);
  assert.deepEqual(f.wakes, ['A']);
});

test('resume: blocked without pending input keeps the original skip reason', async (t) => {
  const f = fixture(t), agent = f.add('A', [start(), blocked()]);
  delete agent.wakeDriver;
  assert.deepEqual((await f.run({ sessions: ['A'] })).sessions, [row('A', 'not_interrupted')]);
  assert.deepEqual(f.wakes, []);
  assert.deepEqual(f.messages, []);
  assert.deepEqual(f.resumes, []);
});

test('resume: running blocked sessions with pending input never wake, including during a history read', async (t) => {
  for (const duringRead of [false, true]) await t.test(duringRead ? 'during read' : 'already running', async (t) => {
    const f = fixture(t), agent = f.add('A', [start(), blocked()]);
    agent.inbox.hasPending = true;
    if (duringRead) {
      const read = f.services.sessionQuery.readSession;
      f.services.sessionQuery.readSession = async (id) => {
        const result = await read(id);
        agent.status = 'running';
        return result;
      };
    } else agent.status = 'running';
    assert.deepEqual((await f.run({ sessions: ['A'] })).sessions, [row('A', 'running')]);
    assert.deepEqual(f.wakes, []);
    assert.deepEqual(f.messages, []);
    assert.deepEqual(f.resumes, []);
  });
});

test('resume: unavailable agents or inbox interfaces and failed wakes skip without stopping the batch', async (t) => {
  const errors = { agent: /status/, inbox: /hasPending/, pending: /hasPending/,
    wake: /wakeDriver/, failure: /wake failed/ };
  for (const stage of Object.keys(errors)) await t.test(stage, async (t) => {
    const f = fixture(t), agent = f.add('A', [start(), blocked()]);
    agent.inbox.hasPending = true;
    f.add('B', [start(), blocked()]).inbox.hasPending = true;
    if (stage === 'agent') {
      const resolve = f.services.sessionController.resolveAgent;
      f.services.sessionController.resolveAgent = async (id) => id === 'A' ? {} : resolve(id);
    }
    if (stage === 'inbox') delete agent.inbox;
    if (stage === 'pending') delete agent.inbox.hasPending;
    if (stage === 'wake') delete agent.wakeDriver;
    if (stage === 'failure') agent.wakeDriver = () => { throw new Error('wake failed'); };
    const result = await f.run({ sessions: ['A', 'B'] });
    assert.match(result.sessions[0].error, errors[stage]);
    assert.deepEqual(result.sessions, [{ sessionId: 'A', status: 'skipped', reason: 'error',
      method: ['wake', 'failure'].includes(stage) ? 'inbox' : null, error: result.sessions[0].error },
    row('B', 'pending_inbox_woken', 'inbox')]);
    assert.deepEqual(f.wakes, ['B']);
    assert.deepEqual(f.messages, []);
    assert.deepEqual(f.resumes, []);
  });
});

test('resume: missing, armed, completed and exhausted goals submit default/custom messages', async (t) => {
  for (const [label, view, message] of [
    ['missing', undefined, undefined], ['armed', goal({ phase: 'active', activation: 'armed' }), '接着做😀'],
    ['completed', goal({ phase: 'complete' }), ''], ['exhausted', goal({ roundsStarted: 3 }), '继续'],
    ['over-budget', goal({ roundsStarted: 4 }), '继续'],
  ]) await t.test(label, async (t) => {
    const f = fixture(t), agent = f.add('A');
    agent.inbox.hasPending = true;
    if (view) f.goalViews.set(agent, view);
    else delete f.services.goals;
    const result = await f.run({ sessions: ['A'], ...(message === undefined ? {} : { message }) });
    assert.deepEqual(result.sessions, [row('A', 'message_submitted', 'message')]);
    assert.equal(f.messages.length, 1);
    const sent = f.messages[0].message;
    assert.match(sent.id, new RegExp(`^${uuid}$`));
    assert.deepEqual(sent, { id: sent.id, role: 'user', content: [{ type: 'text', text: message ?? '继续' }],
      source: { kind: 'user', via: 'codex-conductor' } });
    assert.deepEqual(f.resumes, []);
    assert.deepEqual(f.wakes, []);
  });
});

test('resume: missing, running and non-interrupted sessions skip without sending', async (t) => {
  const f = fixture(t);
  f.add('running').status = 'running';
  f.add('complete', [start(), end()]);
  f.add('new-complete', [start(), interrupted(), start(), end(), { type: 'message', data: {} }]);
  f.add('open', [start(), interrupted(), start()]);
  f.add('empty', []);
  for (const agent of f.agents.values()) agent.inbox.hasPending = true;
  const result = await f.run({ sessions: ['missing', 'running', 'complete', 'new-complete', 'open', 'empty'] });
  assert.deepEqual(result.sessions, [row('missing', 'not_found'), row('running', 'running'),
    ...['complete', 'new-complete', 'open', 'empty'].map(id => row(id, 'not_interrupted'))]);
  assert.equal(f.calls.some(([kind, id]) => kind === 'read' && ['missing', 'running'].includes(id)), false);
  assert.deepEqual(f.messages, []);
  assert.deepEqual(f.resumes, []);
  assert.deepEqual(f.wakes, []);
});

test('resume: cold loader closes an interrupted turn before history is queried', async (t) => {
  const f = fixture(t);
  const agent = { status: 'idle', followup: message => f.messages.push(message) };
  f.events.set('cold', [start()]);
  f.services.sessionController.resolveAgent = async (id) => {
    assert.equal(id, 'cold');
    assert.equal(f.claims().length, 1);
    f.agents.set(id, agent);
    f.events.get(id).push(interrupted());
    return { agent };
  };
  assert.deepEqual((await f.run({ sessions: ['cold'] })).sessions, [row('cold', 'message_submitted', 'message')]);
  assert.deepEqual(f.calls, [['read', 'cold']]);
  assert.equal(f.messages.length, 1);
});

test('resume: rechecks running status and agent identity after asynchronous history reads', async (t) => {
  for (const change of ['running', 'replace', 'remove']) await t.test(change, async (t) => {
    const f = fixture(t), agent = f.add('A');
    f.goalViews.set(agent, goal());
    f.services.sessionQuery.readSession = async () => {
      await Promise.resolve();
      if (change === 'running') agent.status = 'running';
      else if (change === 'replace') f.agents.set('A', { ...agent });
      else f.agents.delete('A');
      return { events: [interrupted()], inheritedEventCount: 0 };
    };
    assert.deepEqual((await f.run({ sessions: ['A'] })).sessions,
      [row('A', change === 'running' ? 'running' : 'session_changed')]);
    assert.deepEqual(f.messages, []);
    assert.deepEqual(f.resumes, []);
  });
});

test('resume: validates the entire batch before service calls, including newline IDs and Unicode limits', async (t) => {
  const invalid = [null, [], {}, { sessions: 'A' }, { sessions: null }, { sessions: Array(21).fill('A') },
    ...['', 'A\n', 'A\r\n', 'A B', '../A', '中文', 'a'.repeat(101), 1, null, {}]
      .map(id => ({ sessions: ['A', id] })),
    ...[null, 1, {}, [], '😀'.repeat(2001)].map(message => ({ sessions: ['A'], message }))];
  const f = fixture(t);
  f.add('A');
  for (const request of invalid) {
    const result = await f.run(request);
    assert.equal(result.status, 'rejected', JSON.stringify(request));
    assert.deepEqual(result.sessions, []);
    assert.equal(typeof result.error, 'string');
    assert.ok(result.error.length > 0);
  }
  fs.writeFileSync(f.file('resume-request.json'), '{bad json');
  const malformed = f.verify(await processResumeRequest(f));
  assert.equal(malformed.status, 'rejected');
  assert.deepEqual(malformed.sessions, []);
  assert.ok(malformed.error);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.messages, []);
  assert.deepEqual(f.resumes, []);
});

test('resume: accepts empty batch, twenty IDs, 100-character IDs and 2000 Unicode code points', async (t) => {
  const f = fixture(t);
  const empty = await f.run({ sessions: [] });
  assert.equal(empty.status, 'processed');
  assert.deepEqual(empty.sessions, []);
  assert.deepEqual(f.calls, []);
  const ids = ['Az09_-'.repeat(16) + 'abcd', ...Array.from({ length: 19 }, (_, i) => `S_${i}`)];
  for (const id of ids) f.add(id);
  const message = '😀'.repeat(1999) + '中';
  const result = await f.run({ sessions: ids, message });
  assert.equal(result.status, 'processed');
  assert.deepEqual(result.sessions, ids.map(id => row(id, 'message_submitted', 'message')));
  assert.equal(f.messages.length, 20);
  assert.ok(f.messages.every(({ message: sent }) => sent.content[0].text === message));
  assert.equal(new Set(f.messages.map(({ message: sent }) => sent.id)).size, 20);
});

test('resume: parallel claimers deduplicate IDs, atomically publish once and never replay', async (t) => {
  const f = fixture(t);
  f.add('A'); f.add('B');
  const previous = { old: true };
  fs.writeFileSync(f.file('resume-result.json'), JSON.stringify(previous));
  const rename = fs.renameSync;
  let publications = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.file('resume-result.json')) {
      assert.notEqual(from, to);
      assert.equal(path.dirname(from), f.directory);
      assert.deepEqual(f.saved(), previous);
      assert.equal(f.claims().length, 1);
      assert.equal(JSON.parse(fs.readFileSync(from, 'utf8')).status, 'processed');
      publications++;
    }
    return rename(from, to);
  });
  f.write({ sessions: ['A', 'A', 'B', 'B'] });
  const results = await Promise.all([processResumeRequest(f), processResumeRequest(f)]);
  assert.equal(results.filter(value => value === undefined).length, 1);
  const result = f.verify(results.find(Boolean));
  assert.deepEqual(result.sessions, ['A', 'B'].map(id => row(id, 'message_submitted', 'message')));
  assert.equal(publications, 1);
  assert.deepEqual(f.calls, [['resolve', 'A'], ['read', 'A'], ['resolve', 'B'], ['read', 'B']]);
  assert.equal(await processResumeRequest(f), undefined);
  assert.equal(f.messages.length, 2);
  assert.deepEqual(f.saved(), result);
});

test('resume: service failures skip with attempted method and never fall back after a failed send', async (t) => {
  for (const stage of ['lookup', 'resolve', 'resolve-error', 'read', 'identity', 'goal-get', 'goal', 'message']) {
    await t.test(stage, async (t) => {
      const f = fixture(t), agent = f.add('A');
      const fail = () => { throw new Error(`failed ${stage}`); };
      if (stage === 'lookup') f.ctx.get = fail;
      if (stage === 'resolve') f.services.sessionController.resolveAgent = fail;
      if (stage === 'resolve-error') f.services.sessionController.resolveAgent = async () =>
        ({ error: { code: 'session/unavailable', message: `failed ${stage}` } });
      if (stage === 'read') f.services.sessionQuery.readSession = fail;
      if (stage === 'identity') f.agents.get = fail;
      if (stage === 'goal-get') f.services.goals.get = fail;
      if (stage === 'goal') {
        f.goalViews.set(agent, goal());
        f.services.goals.resume = (...args) => { f.resumes.push(args); fail(); };
      }
      if (stage === 'message') agent.followup = (...args) => { f.messages.push(args); fail(); };
      const result = await f.run({ sessions: ['A'] });
      assert.equal(result.status, 'processed');
      assert.deepEqual(result.sessions, [{ sessionId: 'A', status: 'skipped', reason: 'error',
        method: ['goal', 'message'].includes(stage) ? stage : null, error: `failed ${stage}` }]);
      assert.equal(f.messages.length, stage === 'message' ? 1 : 0);
      assert.equal(f.resumes.length, stage === 'goal' ? 1 : 0);
    });
  }
});

test('resume: one service failure does not prevent later sessions from being processed', async (t) => {
  const f = fixture(t), agent = f.add('A');
  f.add('B');
  agent.followup = () => { throw new Error('A failed'); };
  const result = await f.run({ sessions: ['A', 'B'] });
  assert.equal(result.sessions[0].reason, 'error');
  assert.deepEqual(result.sessions[1], row('B', 'message_submitted', 'message'));
  assert.deepEqual(f.messages.map(value => value.id), ['B']);
});

test('resume: failed result write/rename preserves claim and previous result without replay', async (t) => {
  for (const operation of ['writeFileSync', 'renameSync']) await t.test(operation, async (t) => {
    const f = fixture(t);
    f.add('A');
    const previous = { old: true };
    fs.writeFileSync(f.file('resume-result.json'), JSON.stringify(previous));
    f.write({ sessions: ['A'] });
    const original = fs[operation];
    const mock = t.mock.method(fs, operation, (...args) => {
      const target = operation === 'renameSync' ? args[1] : args[0];
      if (path.basename(target).startsWith('resume-result.')) throw new Error('result disk failure');
      return original(...args);
    });
    await assert.rejects(processResumeRequest(f), /result disk failure/);
    mock.mock.restore();
    assert.equal(f.claims().length, 1);
    assert.equal(JSON.parse(fs.readFileSync(f.file(f.claims()[0]), 'utf8')).sessions[0], 'A');
    assert.deepEqual(f.saved(), previous);
    assert.equal(await processResumeRequest(f), undefined);
    assert.equal(f.messages.length, 1);
    assert.equal(f.claims().length, 1);
  });
});

test('send: completed idle sessions receive exact user text and source without exposing the message', async (t) => {
  for (const [name, message] of [['custom text', '  新任务😀\n保留空白  '], ['4000 Unicode code points', '😀'.repeat(4000)]]) {
    await t.test(name, async (t) => {
      const f = fixture(t, 'send'), agent = f.add('A', [start(), end()]);
      f.goalViews.set(agent, goal());
      const result = await f.run({ sessionId: 'A', message });
      assert.deepEqual(result, { requestedAt: result.requestedAt, sessionId: 'A', status: 'sent',
        reason: 'message_submitted', message_id: f.messages[0].message.id,
        delivery_state: 'submitted', completedAt: result.completedAt });
      assert.equal(f.messages.length, 1);
      const sent = f.messages[0].message;
      assert.match(sent.id, new RegExp(`^${uuid}$`));
      assert.deepEqual(sent, { id: sent.id, role: 'user', content: [{ type: 'text', text: message }],
        source: { kind: 'user', via: 'codex-conductor' } });
      assert.deepEqual(f.calls, [['resolve', 'A'], ['read', 'A']]);
      assert.deepEqual(f.resumes, []);
      assert.deepEqual(f.wakes, []);
      assert.equal(fs.readFileSync(f.file('send-result.json'), 'utf8').includes(message), false);
      assert.equal(JSON.stringify(f.warnings).includes(message), false);
      assert.equal(await processSendRequest(f), undefined);
      assert.equal(f.messages.length, 1);
      assert.equal(fs.existsSync(f.file('resume-result.json')), false);
    });
  }
});

test('send: running sessions skip before reading history or submitting', async (t) => {
  const f = fixture(t, 'send');
  f.add('A', [start(), end()]).status = 'running';
  const result = await f.run({ sessionId: 'A', message: 'Next task' });
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'running');
  assert.deepEqual(f.calls, [['resolve', 'A']]);
  assert.deepEqual(f.messages, []);
});

test('send: idle and queued delivery with a live log skip readSession', async (t) => {
  const setup = fixture(t, 'send');
  const agent = setup.add('A', [start(), end()]);
  agent.session = { log: setup.events.get('A') };
  const idle = await setup.run({ sessionId: 'A', message: 'Next task' });
  assert.equal(idle.reason, 'message_submitted');

  agent.status = 'running';
  agent.session.log.push(start(), { type: 'tool/call', data: { name: 'ask_user_question', callId: 'q' } });
  const queued = await setup.run({ sessionId: 'A', message: 'Wrap up', whenRunning: 'queue' });
  assert.equal(queued.reason, 'message_queued');
  assert.equal(queued.waiting, 'user_question');
  assert.equal(setup.messages.length, 2);
  assert.deepEqual(setup.calls, [['resolve', 'A'], ['resolve', 'A']]);
});

for (const change of ['aborted', 'replaced', 'removed']) {
  test(`send: skips delivery with a live log when the agent is ${change}`, async (context) => {
    const setup = fixture(context, 'send');
    const agent = setup.add('A', [start(), end()]);
    agent.session = { log: setup.events.get('A') };
    if (change === 'aborted') agent.lifetimeSignal = AbortSignal.abort();

    const pending = setup.run({ sessionId: 'A', message: 'Next task' });
    if (change === 'replaced') setup.agents.set('A', { ...agent });
    if (change === 'removed') setup.agents.delete('A');

    const result = await pending;
    assert.equal(result.reason, 'session_changed');
    assert.equal(result.status, 'skipped');
    assert.deepEqual(setup.messages, []);
    assert.deepEqual(setup.calls, [['resolve', 'A']]);
  });
}

test('send: whenRunning queue submits once to a running session, including one that starts running mid-read', async (t) => {
  for (const when of ['before', 'after']) await t.test(when, async (t) => {
    const f = fixture(t, 'send'), agent = f.add('A', [start(), end()]);
    if (when === 'before') agent.status = 'running';
    else f.services.sessionQuery.readSession = async () => { await Promise.resolve(); agent.status = 'running'; return { events: [end()] }; };
    const result = await f.run({ sessionId: 'A', message: 'Wrap up', whenRunning: 'queue' });
    assert.equal(result.status, 'sent');
    assert.equal(result.reason, 'message_queued');
    assert.equal(f.messages.length, 1);
    assert.deepEqual(f.messages[0].message.content, [{ type: 'text', text: 'Wrap up' }]);
    assert.deepEqual(f.messages[0].message.source, { kind: 'user', via: 'codex-conductor' });
  });
  const f = fixture(t, 'send'), agent = f.add('A', [start(), end()]);
  agent.status = 'running';
  f.services.sessionQuery.readSession = async () => { f.agents.set('A', { ...agent }); return { events: [end()] }; };
  const replaced = await f.run({ sessionId: 'A', message: 'Wrap up', whenRunning: 'queue' });
  assert.equal(replaced.reason, 'session_changed');
  assert.deepEqual(f.messages, []);
});

test('send: rejects missing fields, batches, empty messages, invalid IDs and overlong Unicode before service calls', async (t) => {
  const f = fixture(t, 'send');
  f.add('A');
  const invalid = [null, [], {}, 'request', { sessionId: 'A' }, { message: 'Next task' },
    { sessions: ['A'], message: 'Next task' }, { sessionId: 'A', sessions: [], message: 'Next task' },
    ...['steer', true, null, ''].map(whenRunning => ({ sessionId: 'A', message: 'Next task', whenRunning })),
    ...['', 'A\n', '../A', 'a'.repeat(101), ['A'], null, 1].map(sessionId => ({ sessionId, message: 'Next task' })),
    ...['', ' \t\n', null, 1, [], {}, 'a'.repeat(4001), '😀'.repeat(4001)]
      .map(message => ({ sessionId: 'A', message }))];
  for (const request of invalid) {
    const result = await f.run(request);
    assert.equal(result.status, 'skipped', JSON.stringify(request));
    assert.equal(result.reason, 'invalid_request');
    assert.ok(result.error);
  }
  const privateText = 'private malformed message';
  fs.writeFileSync(f.file('send-request.json'), `{"sessionId":"A","message":"${privateText}" invalid`);
  const malformed = f.verify(await processSendRequest(f));
  assert.equal(malformed.status, 'skipped');
  assert.equal(malformed.reason, 'invalid_request');
  assert.equal(fs.readFileSync(f.file('send-result.json'), 'utf8').includes(privateText), false);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.messages, []);
});

test('send: unavailable agents and interfaces skip without throwing or exposing host error text', async (t) => {
  for (const stage of ['not-found', 'agent', 'controller', 'resolve', 'query', 'read', 'agents', 'followup', 'failure']) {
    await t.test(stage, async (t) => {
      const f = fixture(t, 'send'), agent = f.add('A', [start(), end()]);
      const message = 'private host error message';
      if (stage === 'not-found') f.agents.delete('A');
      if (stage === 'agent') f.services.sessionController.resolveAgent = async () => ({});
      if (stage === 'controller') delete f.services.sessionController;
      if (stage === 'resolve') delete f.services.sessionController.resolveAgent;
      if (stage === 'query') delete f.services.sessionQuery;
      if (stage === 'read') delete f.services.sessionQuery.readSession;
      if (stage === 'agents') delete f.services.agents;
      if (stage === 'followup') delete agent.followup;
      if (stage === 'failure') agent.followup = () => { throw new Error(message); };
      const result = await f.run({ sessionId: 'A', message });
      assert.equal(result.sessionId, 'A');
      assert.equal(result.status, 'skipped');
      assert.equal(result.reason, 'error');
      assert.ok(result.error);
      assert.equal(fs.readFileSync(f.file('send-result.json'), 'utf8').includes(message), false);
      assert.equal(JSON.stringify(f.warnings).includes(message), false);
      assert.deepEqual(f.messages, []);
    });
  }
});

test('send: rechecks running status and agent identity after asynchronous history reads', async (t) => {
  for (const change of ['running', 'replace', 'remove']) await t.test(change, async (t) => {
    const f = fixture(t, 'send'), agent = f.add('A', [start(), end()]);
    f.services.sessionQuery.readSession = async () => {
      await Promise.resolve();
      if (change === 'running') agent.status = 'running';
      else if (change === 'replace') f.agents.set('A', { ...agent });
      else f.agents.delete('A');
      return { events: [end()] };
    };
    const result = await f.run({ sessionId: 'A', message: 'Next task' });
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, change === 'running' ? 'running' : 'session_changed');
    assert.deepEqual(f.messages, []);
  });
});

test('send: parallel claimers submit once and never replay a claimed request', async (t) => {
  const f = fixture(t, 'send');
  f.add('A', [start(), end()]);
  f.write({ sessionId: 'A', message: 'Next task' });
  const results = await Promise.all([processSendRequest(f), processSendRequest(f)]);
  assert.equal(results.filter(value => value === undefined).length, 1);
  assert.equal(f.verify(results.find(Boolean)).status, 'sent');
  assert.equal(await processSendRequest(f), undefined);
  assert.equal(f.messages.length, 1);
});

function watchFixture(t, f, failure = false) {
  const watcher = new EventEmitter();
  watcher.close = t.mock.fn();
  let notify;
  const watch = t.mock.method(fs, 'watch', (directory, options, callback) => {
    assert.equal(directory, f.directory);
    assert.equal(options.persistent, false);
    if (failure) throw new Error('watch unavailable');
    notify = callback;
    return watcher;
  });
  const check = registerResumeRequests(f);
  assert.equal(typeof check, 'function');
  assert.equal(watch.mock.callCount(), 1);
  return { watcher, check, notify: (...args) => notify(...args),
    dispose: () => f.cleanups.splice(0).forEach(cleanup => cleanup()) };
}

test('resume watcher: another gate rejection with pending input does not retry the wake', async (t) => {
  const f = fixture(t), agent = f.add('A', [start(), blocked()]);
  agent.inbox.hasPending = true;
  const wake = agent.wakeDriver;
  agent.wakeDriver = function () {
    wake.call(this);
    f.events.get('A').push(start(), blocked());
    this.status = 'idle';
  };
  f.write({ sessions: ['A'] });
  const w = watchFixture(t, f);
  await w.check();
  assert.deepEqual(f.saved().sessions, [row('A', 'pending_inbox_woken', 'inbox')]);
  await w.notify('change', 'resume-result.json');
  await w.notify('rename', null);
  await w.check();
  assert.deepEqual(f.wakes, ['A']);
  assert.deepEqual(f.messages, []);
  assert.deepEqual(f.resumes, []);
});

test('resume watcher: startup checks once and filename/null notifications process requests serially', async (t) => {
  const f = fixture(t);
  f.add('A'); f.add('B');
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const reading = new Promise(resolve => { entered = resolve; });
  const read = f.services.sessionQuery.readSession;
  f.services.sessionQuery.readSession = async (id) => {
    if (id === 'A') { entered(); await gate; }
    return read(id);
  };
  f.write({ sessions: ['A'] });
  const w = watchFixture(t, f);
  await reading; // Initial check starts without manually invoking check().
  const queued = w.notify('change', 'resume-request.json');
  const nameless = w.notify('rename', null);
  assert.equal(f.calls.length, 1);
  release();
  await Promise.all([queued, nameless, w.check()]);
  f.verify(f.saved());
  assert.equal(f.messages.length, 1);
  f.write({ sessions: ['B'] });
  await w.notify('change', 'resume-result.json');
  assert.equal(f.messages.length, 1);
  assert.equal(fs.existsSync(f.file('resume-request.json')), true);
  await w.notify('rename', Buffer.from('resume-request.json'));
  await w.check();
  assert.deepEqual(f.saved().sessions, [row('B', 'message_submitted', 'message')]);
  assert.equal(f.messages.length, 2);
  w.dispose();
  assert.equal(w.watcher.close.mock.callCount(), 1);
});

test('resume watcher: disposal suppresses queued initial checks and later notifications', async (t) => {
  const f = fixture(t);
  f.add('A');
  f.write({ sessions: ['A'] });
  const w = watchFixture(t, f);
  const pending = w.notify('change', 'resume-request.json');
  w.dispose();
  await pending;
  await w.notify('rename', null);
  await w.check();
  assert.deepEqual(f.calls, []);
  assert.equal(fs.existsSync(f.file('resume-request.json')), true);
  assert.equal(w.watcher.close.mock.callCount(), 1);
});

test('resume watcher: creation/error failures warn while initial and explicit checks remain usable', async (t) => {
  for (const failure of ['creation', 'event']) await t.test(failure, async (t) => {
    const f = fixture(t);
    f.add('A'); f.add('B');
    f.write({ sessions: ['A'] });
    const w = watchFixture(t, f, failure === 'creation');
    if (failure === 'event') w.watcher.emit('error', new Error('watch unavailable'));
    await w.check();
    assert.deepEqual(f.saved().sessions, [row('A', 'message_submitted', 'message')]);
    assert.ok(f.warnings.some(message => message.includes('watch unavailable')));
    if (failure === 'event') assert.equal(w.watcher.close.mock.callCount(), 1);
    f.write({ sessions: ['B'] });
    await w.check();
    assert.deepEqual(f.saved().sessions, [row('B', 'message_submitted', 'message')]);
  });
});

test('send watcher: startup and filename notifications share one watcher that closes on unload', async (t) => {
  const f = fixture(t, 'send');
  for (const id of ['A', 'B', 'C']) f.add(id, [start(), end()]);
  f.write({ sessionId: 'A', message: 'First task' });
  const w = watchFixture(t, f);
  await w.check();
  assert.equal(f.saved().status, 'sent');
  assert.deepEqual(f.messages.map(value => value.id), ['A']);
  f.write({ sessionId: 'B', message: 'Second task' });
  await w.notify('change', 'send-result.json');
  assert.equal(f.messages.length, 1);
  await w.notify('rename', Buffer.from('send-request.json'));
  f.verify(f.saved());
  assert.deepEqual(f.messages.map(value => value.id), ['A', 'B']);
  f.write({ sessionId: 'C', message: 'After unload' });
  const queued = w.notify('change', 'send-request.json');
  w.dispose();
  await queued;
  await w.notify('rename', null);
  assert.equal(w.watcher.close.mock.callCount(), 1);
  assert.equal(fs.existsSync(f.file('send-request.json')), true);
  assert.equal(f.messages.length, 2);
});

for (const alias of [false, true]) test(`send watcher: a module reload preserves delivery order and the newer receipt${alias ? ' through a directory alias' : ''}`, async (context) => {
  const host = fixture(context, 'send');
  const reloaded = await import(`./resume.mjs?send-reload=${path.basename(host.directory)}`);
  const agent = host.add('session-send');
  agent.status = 'running';
  agent.session = { log: [] };
  const deliveries = [];
  agent.followup = message => deliveries.push({ sequence: Number(message.content[0].text), id: message.id });
  const claimed = Promise.withResolvers(), release = Promise.withResolvers();
  host.services.sessionController.resolveAgent = async () => {
    claimed.resolve();
    return release.promise;
  };
  host.write({ sessionId: agent.id, message: '1', whenRunning: 'queue' });
  const old = watchFixture(context, host);
  await claimed.promise;
  old.dispose();
  host.services.sessionController.resolveAgent = async () => ({ agent });
  host.write({ sessionId: agent.id, message: '2', whenRunning: 'queue' });
  const directory = alias ? `${host.directory}-alias` : host.directory;
  if (alias) {
    fs.symlinkSync(host.directory, directory, 'junction');
    context.after(() => fs.unlinkSync(directory));
  }
  const check = reloaded.registerResumeRequests({ ...host, directory });
  await new Promise(setImmediate);
  release.resolve({ agent });
  await Promise.all([old.check(), check()]);
  const receipt = host.verify(host.saved());
  assert.deepEqual({
    order: deliveries.map(entry => entry.sequence),
    lastReceipt: deliveries.find(entry => entry.id === receipt.message_id)?.sequence,
  }, { order: [1, 2], lastReceipt: 2 });
  assert.equal(receipt.reason, 'message_queued');
});

test('send watcher: unloading while waiting for a previous claim leaves the next request untouched', async (context) => {
  const host = fixture(context, 'send');
  const first = host.add('A'), second = host.add('B');
  first.session = second.session = { log: [] };
  const delivered = [];
  first.followup = () => delivered.push(first.id);
  second.followup = () => delivered.push(second.id);
  const claimed = Promise.withResolvers(), release = Promise.withResolvers();
  host.services.sessionController.resolveAgent = async id => {
    if (id === first.id) { claimed.resolve(); await release.promise; }
    return { agent: host.agents.get(id) };
  };
  host.write({ sessionId: first.id, message: '1' });
  const sending = processSendRequest(host);
  await claimed.promise;
  host.write({ sessionId: second.id, message: '2' });
  const waiting = watchFixture(context, host);
  await new Promise(setImmediate);
  waiting.dispose();
  release.resolve();
  await Promise.all([sending, waiting.check()]);
  assert.deepEqual(delivered, ['A']);
  assert.equal(fs.existsSync(host.file('send-request.json')), true);
  assert.equal(host.saved().sessionId, 'A');
});

test('goal: objective, round budget or both edit active, paused and blocked goals with the current ID/revision', async (t) => {
  const f = fixture(t, 'goal'), agent = f.add('session-edit');
  const changes = [{ objective: '完成当前任务' }, { maxGoalRounds: 1 },
    { objective: '更新后的任务', maxGoalRounds: Number.MAX_SAFE_INTEGER }];
  for (const [i, phase] of ['active', 'paused', 'blocked'].entries()) {
    const current = goal({ phase, id: `goal-current-${i}`, revision: 21 + i });
    f.goalViews.set(agent, current);
    const result = await f.run({ sessionId: 'session-edit', ...changes[i] });
    assert.equal(result.sessionId, 'session-edit');
    assert.equal(result.status, 'edited');
    assert.equal(result.reason, 'edited');
    assert.deepEqual(Object.keys(result).sort(), ['completedAt', 'reason', 'requestedAt', 'sessionId', 'status']);
    assert.deepEqual(f.edits.at(-1), { agent, value: { id: current.id, revision: current.revision }, changes: changes[i] });
  }
  assert.deepEqual(f.calls, Array.from({ length: 3 }, () => ['resolve', 'session-edit']));
  assert.deepEqual(f.messages, []);
  assert.deepEqual(f.resumes, []);
});

test('goal: requires at least one change, a nonempty objective and a positive safe-integer budget', async (t) => {
  const f = fixture(t, 'goal');
  f.goalViews.set(f.add('session-edit'), goal());
  const invalid = [null, [], {}, { sessionId: 'session-edit' },
    ...['', ' ', null, 1, [], {}].map(objective => ({ sessionId: 'session-edit', objective, maxGoalRounds: 2 })),
    ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, '3', true].map(maxGoalRounds =>
      ({ sessionId: 'session-edit', objective: 'valid objective', maxGoalRounds })),
    ...['', '../session-edit', 'bad\nid', 'x'.repeat(101), null].map(sessionId => ({ sessionId, maxGoalRounds: 2 }))];
  for (const request of invalid) {
    const result = await f.run(request);
    assert.equal(result.status, 'skipped', JSON.stringify(request));
    assert.equal(result.reason, 'invalid_request');
    assert.ok(result.error);
  }
  fs.writeFileSync(f.file('goal-request.json'), '{broken');
  assert.equal(f.verify(await processGoalRequest(f)).reason, 'invalid_request');
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.edits, []);
});

test('goal: missing sessions, absent/complete goals and host failures report distinct reasons', async (t) => {
  for (const stage of ['missing', 'no-goal', 'complete', 'controller', 'resolve', 'get', 'edit']) {
    await t.test(stage, async (t) => {
      const f = fixture(t, 'goal'), agent = f.add('session-edit');
      f.goalViews.set(agent, goal({ phase: stage === 'complete' ? 'complete' : 'paused' }));
      if (stage === 'missing') f.agents.delete('session-edit');
      if (stage === 'no-goal') f.goalViews.delete(agent);
      if (stage === 'controller') delete f.services.sessionController;
      if (stage === 'resolve') f.services.sessionController.resolveAgent = async () => ({ error: { code: 'host-failed' } });
      if (stage === 'get' || stage === 'edit') f.services.goals[stage] = () => { throw new Error('private host text'); };
      const result = await f.run({ sessionId: 'session-edit', maxGoalRounds: 4 });
      assert.equal(result.status, 'skipped');
      assert.equal(result.reason, stage === 'missing' ? 'session_not_found'
        : ['no-goal', 'complete'].includes(stage) ? 'no_active_goal' : 'error');
      if (result.reason === 'error') assert.ok(result.error);
      assert.deepEqual(f.edits, []);
      assert.deepEqual(f.messages, []);
    });
  }
});

test('goal watcher: startup, notifications and tmp+rename consume once through the shared watcher', async (t) => {
  const f = fixture(t, 'goal');
  for (const id of ['session-A', 'session-B', 'session-C']) f.goalViews.set(f.add(id), goal());
  f.write({ sessionId: 'session-A', objective: 'First objective' });
  const w = watchFixture(t, f);
  await w.check();
  f.verify(f.saved());
  assert.equal(f.edits.length, 1);
  f.write({ sessionId: 'session-B', maxGoalRounds: 5 });
  await w.notify('change', 'goal-result.json');
  assert.equal(f.edits.length, 1);
  await w.notify('change', 'goal-request.json');
  f.verify(f.saved());
  const temporary = f.file('goal-request.json.tmp');
  fs.writeFileSync(temporary, JSON.stringify({ sessionId: 'session-C', objective: 'Renamed objective' }));
  await w.notify('change', 'goal-request.json.tmp');
  assert.equal(f.edits.length, 2);
  fs.renameSync(temporary, f.file('goal-request.json'));
  await w.notify('rename', Buffer.from('goal-request.json'));
  f.verify(f.saved());
  await w.notify('rename', null);
  await w.check();
  assert.equal(await processGoalRequest(f), undefined);
  assert.deepEqual(f.edits.map(({ agent }) => agent), ['session-A', 'session-B', 'session-C'].map(id => f.agents.get(id)));
  w.dispose();
  assert.equal(w.watcher.close.mock.callCount(), 1);
});

test('goal: concurrent consumers and a failed result publication never replay an edit', async (t) => {
  for (const failure of [false, true]) await t.test(failure ? 'publish failure' : 'parallel claim', async (t) => {
    const f = fixture(t, 'goal');
    f.goalViews.set(f.add('session-edit'), goal());
    f.write({ sessionId: 'session-edit', maxGoalRounds: 4 });
    if (failure) {
      const rename = fs.renameSync;
      t.mock.method(fs, 'renameSync', (from, to) => {
        if (to === f.file('goal-result.json')) throw new Error('result publication failed');
        return rename(from, to);
      });
      await assert.rejects(processGoalRequest(f), /result publication failed/);
      assert.equal(f.claims().length, 1);
    } else {
      const results = await Promise.all([processGoalRequest(f), processGoalRequest(f)]);
      assert.equal(results.filter(Boolean).length, 1);
      f.verify(results.find(Boolean));
    }
    assert.equal(await processGoalRequest(f), undefined);
    assert.equal(f.edits.length, 1);
  });
});

for (const mode of ['auto', 'named', 'reload']) test(`${mode} resume: a throwing log position getter cannot block goals.resume`, async t => {
  const f = mode === 'reload' ? reloadFixture(t) : fixture(t, mode === 'auto' ? 'autoresume' : 'resume');
  const old = mode === 'reload' && f.load();
  const agent = old ? f.begin('goal') : f.add('session-goal', [start(), end()]);
  // Earlier recovery checks can read the log. Only the offset read after goal selection fails.
  f.services.goals.get = () => {
    if (mode === 'named') Object.defineProperty(agent, 'session', { get() { throw new Error('session unavailable'); } });
    else agent.session = { get log() { throw new Error('log unavailable'); } };
    return goal({ phase: 'active' });
  };
  if (old) {
    old.unloading();
    f.finish(agent);
    old.dispose();
    const active = f.load();
    f.advance(20_000);
    await active.check();
  } else if (mode === 'auto') await processAutoResume(f);
  else await f.run({ sessions: [agent.id] });
  const result = f.saved();
  assert.equal(result.status, 'processed');
  assert.deepEqual(result.sessions.map(({ basis, ...entry }) => entry), [row(agent.id, 'goal_resumed', 'goal')]);
  assert.deepEqual(f.resumes, [{ agent, value: { id: 'goal-1', revision: 7 } }]);
  assert.deepEqual(f.messages, []);
});

test('plannerFallback native goals.resume permits parent lookup but keeps prior replies out of refusal confirmation', async t => {
  const { apply } = await import('./index.mjs');
  const f = fixture(t, 'autoresume');
  const ownerMessage = () => ({ type: 'user/message', time: Date.now(), data: {
    role: 'user', source: { kind: 'user', principal: { kind: 'owner' } }, content: [{ type: 'text', text: '修订原文' }],
  } });
  for (const finish of [interrupted, end]) {
    const agent = f.add(`session-${finish.name}`, [start(), ownerMessage(), finish()]);
    agent.model = 'deepseek-chat';
    agent.session = { header: { id: agent.id, cwd: f.directory }, log: f.events.get(agent.id) };
    f.goalViews.set(agent, goal({ phase: 'active' }));
  }
  const unknown = f.add('session-unknown', [start(), ownerMessage(), end()]);
  unknown.model = 'deepseek-chat';
  f.goalViews.set(unknown, goal({ phase: 'active' }));
  f.services.goals.get = agent => {
    if (agent === unknown) agent.session = { get log() { throw new Error('log unavailable'); } };
    return f.goalViews.get(agent);
  };
  const tools = new Map();
  let queries = 0;
  apply({ tools: { register: def => tools.set(def.name, def), get: name => tools.get(name), guard() {} },
    on() {}, get: name => name === 'agents' ? f.agents : undefined },
  { stateDir: f.directory, workspaces: [f.directory], plannerFallback: 'guarded', worktree: { perJob: true } },
  async (_cfg, argv) => {
    if (argv[0] === 'list') return { status: 'completed', jobs: [], total: 0 };
    assert.equal(argv[0], 'status');
    queries++;
    throw new Error('reached parent lookup');
  });
  const inspect = agent => tools.get('codex_planner_fallback').execute({ action: 'inspect', job_id: 'J1' }, { agent });
  await processAutoResume(f);
  unknown.session = { header: { id: unknown.id, cwd: f.directory }, log: f.events.get(unknown.id) };
  assert.deepEqual(f.messages, []);
  for (const agent of f.agents.values()) {
    agent.session.log.push(start());
    await assert.rejects(inspect(agent), /reached parent lookup/);
    assert.equal(resumeMod.plannerOwnerEvent(agent), undefined);
    const reply = ownerMessage();
    agent.session.log.push(reply);
    assert.equal(resumeMod.plannerOwnerEvent(agent), reply);
  }
  assert.equal(f.resumes.length, 3);
  assert.equal(queries, 3);
  // A fresh reply can arrive before the first inspect after recovery.
  registerResumeRequests(f);
  const session = unknown.session;
  unknown.session = undefined;
  resumeMod.resumeGoal({ resume() {} }, unknown, goal());
  unknown.session = session;
  session.id = unknown.id;
  const fresh = ownerMessage();
  session.log.push(fresh);
  f.bus.emit('session/event', session, fresh);
  assert.equal(resumeMod.plannerOwnerEvent(unknown), fresh);
  await assert.rejects(inspect(unknown), /reached parent lookup/);
});

test('auto resume: raw interrupted is a manual stop; only error, unterminated and disarmed active work resume', async (t) => {
  const f = fixture(t, 'autoresume');
  for (const [name, history] of [['interrupted', [start(), interrupted()]],
    ['error', [start(), { type: 'turn/end', data: { reason: { kind: 'error' } } }]],
    ['unterminated', [start()]], ['completed', [start(), end()]], ['disarmed', [start(), end()]],
    ['armed', [start(), interrupted()]], ['exhausted', [start(), interrupted()]]]) {
    const agent = f.add(`session-${name}`, history);
    if (name === 'disarmed' || name === 'armed') f.goalViews.set(agent, goal({ phase: 'active', activation: name }));
    if (name === 'exhausted') f.goalViews.set(agent, goal({ phase: 'active', roundsStarted: 3 }));
  }
  const result = await processAutoResume(f);
  const expected = [row('session-interrupted', 'interrupted_without_shutdown_marker'), row('session-error', 'message_submitted', 'message'),
    row('session-unterminated', 'message_submitted', 'message'), row('session-completed', 'not_interrupted'),
    row('session-disarmed', 'goal_resumed', 'goal'), row('session-armed', 'native_goal_driver'), row('session-exhausted', 'goal_round_limit')];
  assert.deepEqual(result.sessions.map(({ basis, ...entry }) => entry), expected);
  assert.equal(result.status, 'processed');
  assert.deepEqual(f.saved(), result);
  assert.deepEqual(f.messages.map(({ id, message }) => ({ id, role: message.role, text: message.content[0].text })),
    ['error', 'unterminated'].map(name => ({ id: `session-${name}`, role: 'user', text: autoDefaults.message })));
  assert.deepEqual(f.resumes, [{ agent: f.agents.get('session-disarmed'), value: { id: 'goal-1', revision: 7 } }]);
  assert.deepEqual(result.sessions.map(entry => entry.basis.lastTurn), ['interrupted', 'error', 'unterminated', 'completed', 'completed', 'interrupted', 'interrupted']);
  for (const entry of result.sessions) {
    assert.equal(entry.basis.updatedAt, fs.statSync(f.artifact(entry.sessionId)).mtimeMs);
    assert.deepEqual(f.calls.filter(([, id]) => id === entry.sessionId).map(([operation]) => operation),
      ['locate', 'rawOpen', 'rawRead', 'rawClose', 'resolve', 'queryRead']);
  }
  const open = result.sessions.find(entry => entry.sessionId === 'session-unterminated');
  assert.equal(open.basis.lastTurn, 'unterminated');
  assert.equal(open.basis.loadedLastTurn, 'interrupted', 'synthetic query endings must not turn a raw open turn into a user stop');
  assert.equal(f.rawEvents.get('session-unterminated').at(-1).type, 'turn/start');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file('autoresume-state.json'), 'utf8')),
    { hostProcess: `${process.pid}:${performance.timeOrigin}`, resumed: expected.filter(entry => entry.status === 'resumed').map(entry => entry.sessionId) });
});

test('auto resume: metadata mtime filters old sessions before any raw/query read or resolve', async (t) => {
  const f = fixture(t, 'autoresume');
  const now = Date.now(), old = now - 13 * 3600_000;
  f.add('session-old', [{ ...start(), time: now }]);
  f.modified('session-old', old);
  f.add('session-fresh', [{ ...start(), time: performance.timeOrigin - 60_000 }]);
  f.modified('session-fresh', now);
  f.headers.get('session-fresh').createdAt = old;
  f.add('session-empty-old', []);
  f.modified('session-empty-old', old);
  f.add('session-empty-fresh', []);
  // 宿主启动时补写的记录让文件看起来是新的；上次运行里最后的事件早于窗口，照样算太旧。
  f.add('session-seeded', [{ ...start(), time: old }, { type: 'turn/end', time: old + 1, data: { reason: { kind: 'error' } } },
    { type: 'session/end-seed', time: performance.timeOrigin + 1, data: {} }]);
  f.modified('session-seeded', now);
  const result = await processAutoResume(f);
  assert.deepEqual(result.sessions.map(({ sessionId, reason }) => [sessionId, reason]), [
    ['session-old', 'too_old'], ['session-fresh', 'message_submitted'],
    ['session-empty-old', 'too_old'], ['session-empty-fresh', 'not_interrupted'], ['session-seeded', 'too_old']]);
  assert.equal(result.sessions[4].basis.lastActiveAt, old + 1);
  assert.equal(f.messages.some(({ id }) => id === 'session-seeded'), false);
  for (const entry of result.sessions) assert.equal(entry.basis.updatedAt, fs.statSync(f.artifact(entry.sessionId)).mtimeMs);
  for (const id of ['session-old', 'session-empty-old']) {
    assert.deepEqual(f.calls.filter(([, sessionId]) => sessionId === id), [['locate', id]],
      'old metadata prevents persistence.open/read and query.readSession even with recent header/history');
  }
  assert.equal(result.sessions[1].basis.lastTurn, 'unterminated');
  assert.equal(result.sessions[1].basis.loadedLastTurn, 'interrupted');
  assert.deepEqual(f.calls.filter(([op]) => op === 'resolve').map(([, id]) => id), ['session-fresh', 'session-empty-fresh']);
  assert.deepEqual(f.messages.map(({ id }) => id), ['session-fresh']);
});

test('auto resume: paused and blocked goals stay untouched for every last turn; active goals honor activation and budget', async (t) => {
  const f = fixture(t, 'autoresume');
  const endings = { interrupted: interrupted(), completed: end(), blocked: blocked(),
    error: { type: 'turn/end', data: { reason: { kind: 'error' } } }, unterminated: start() };
  const cases = [
    ['paused', goal({ phase: 'paused' }), 'goal_paused'],
    ['blocked', goal({ phase: 'blocked' }), 'goal_blocked'],
    ['active', goal({ phase: 'active' }), 'goal_resumed'],
    ['armed', goal({ phase: 'active', activation: 'armed' }), 'native_goal_driver'],
    ['exhausted', goal({ phase: 'active', roundsStarted: 3 }), 'goal_round_limit'],
    ['complete', goal({ phase: 'complete' }), null],
  ];
  const expected = [];
  for (const [phase, view, reason] of cases) for (const [ending, event] of Object.entries(endings)) {
    const id = `session-${phase}-${ending}`;
    const agent = f.add(id, [start(), event]);
    agent.inbox.hasPending = true;
    f.goalViews.set(agent, view);
    expected.push(row(id, reason ?? (['error', 'unterminated'].includes(ending) ? 'message_submitted'
      : ending === 'interrupted' ? 'interrupted_without_shutdown_marker' : 'not_interrupted'),
    phase === 'active' ? 'goal' : phase === 'complete' && ['error', 'unterminated'].includes(ending) ? 'message' : null));
  }
  const result = await processAutoResume(f);
  assert.deepEqual(result.sessions.map(({ basis, ...entry }) => entry), expected);
  assert.deepEqual(f.resumes.map(({ agent }) => agent), Object.keys(endings).map(ending => f.agents.get(`session-active-${ending}`)));
  assert.deepEqual(f.messages.map(({ id }) => id), ['session-complete-error', 'session-complete-unterminated']);
  assert.deepEqual(f.wakes, [], 'paused/blocked goals must not wake even a pending inbox');
});

test('auto resume: shutdown pending permits interrupted/disposed/parent recovery but never user stops or paused/blocked goals', async (t) => {
  const endings = [
    ['interrupted', interrupted(), 'interrupted_without_shutdown_marker', 'message_submitted'],
    ['completed', end(), 'not_interrupted', 'not_interrupted'],
    ['error', { type: 'turn/end', data: { reason: { kind: 'error' } } }, 'message_submitted', 'message_submitted'],
    ['unterminated', start(), 'message_submitted', 'message_submitted'],
    ['user', aborted('user'), 'user_stopped', 'user_stopped'],
    ['disposed', aborted('disposed'), 'interrupted_without_shutdown_marker', 'message_submitted'],
    ['parent', aborted('parent'), 'interrupted_without_shutdown_marker', 'message_submitted'],
    ['other', aborted('other'), 'interrupted_without_shutdown_marker', 'interrupted_without_shutdown_marker'],
  ];
  const phases = [
    ['none', undefined, null], ['complete', goal({ phase: 'complete' }), null],
    ['paused', goal({ phase: 'paused' }), 'goal_paused'], ['blocked', goal({ phase: 'blocked' }), 'goal_blocked'],
    ['active', goal({ phase: 'active' }), 'goal_resumed'],
    ['armed', goal({ phase: 'active', activation: 'armed' }), 'native_goal_driver'],
    ['exhausted', goal({ phase: 'active', roundsStarted: 3 }), 'goal_round_limit'],
  ];
  for (const pending of [false, true]) await t.test(pending ? 'previous shutdown pending' : 'no shutdown marker', async (t) => {
    const f = fixture(t, 'autoresume');
    const expected = [], bases = [], pendingIds = [];
    for (const [phase, view, goalReason] of phases) for (const [ending, event, withoutMarker, withMarker] of endings) {
      const id = `session-${phase}-${ending}`;
      const agent = f.add(id, [start(), event]);
      agent.inbox.hasPending = true;
      if (view) f.goalViews.set(agent, view);
      if (pending) pendingIds.push(id);
      const reason = ending === 'user' ? 'user_stopped' : goalReason ?? (pending ? withMarker : withoutMarker);
      expected.push(row(id, reason, reason === 'goal_resumed' ? 'goal' : reason === 'message_submitted' ? 'message' : null));
      const lastTurn = ending === 'unterminated' ? 'unterminated' : event.data.reason.kind;
      bases.push({ lastTurn, loadedLastTurn: ending === 'unterminated' ? 'interrupted' : lastTurn,
        cancelCause: event.data.reason?.reason?.kind ?? null, shutdownPending: pending,
        goalPhase: view?.phase ?? null, goalActivation: view?.activation ?? null });
    }
    f.add('session-not-in-pending', [start(), interrupted()]);
    expected.push(row('session-not-in-pending', 'interrupted_without_shutdown_marker'));
    bases.push({ lastTurn: 'interrupted', loadedLastTurn: 'interrupted', cancelCause: null,
      shutdownPending: false, goalPhase: null, goalActivation: null });
    fs.writeFileSync(f.file('autoresume-state.json'), JSON.stringify({ hostProcess: 'previous-host:1', resumed: [], pending: pendingIds }));
    const result = await processAutoResume(f);
    assert.deepEqual(result.sessions.map(({ basis, ...entry }) => entry), expected);
    assert.deepEqual(result.sessions.map(({ basis: { updatedAt, agentStatus, ...basis } }) => basis), bases);
    assert.deepEqual(f.messages.map(({ id }) => id), expected.filter(entry => entry.method === 'message').map(entry => entry.sessionId));
    assert.deepEqual(f.resumes.map(({ agent }) => agent.id), expected.filter(entry => entry.method === 'goal').map(entry => entry.sessionId));
    assert.deepEqual(f.wakes, []);
    assert.deepEqual(f.saved(), result);
  });
});

test('auto resume: an eligible raw turn still submits a message when resolved history becomes blocked with pending inbox', async (t) => {
  const f = fixture(t, 'autoresume');
  const endings = [['error', { type: 'turn/end', data: { reason: { kind: 'error' } } }],
    ['unterminated', start()], ['interrupted', interrupted()], ['disposed', aborted('disposed')], ['parent', aborted('parent')]];
  for (const [name, event] of endings) {
    const id = `session-${name}`;
    f.add(id, [start(), event]).inbox.hasPending = true;
    f.events.set(id, [start(), blocked()]);
  }
  fs.writeFileSync(f.file('autoresume-state.json'), JSON.stringify({ hostProcess: 'previous-host:1', resumed: [],
    pending: ['session-interrupted', 'session-disposed', 'session-parent'] }));
  const result = await processAutoResume(f);
  assert.deepEqual(result.sessions.map(({ basis, ...entry }) => entry),
    endings.map(([name]) => row(`session-${name}`, 'message_submitted', 'message')));
  assert.deepEqual(result.sessions.map(({ basis }) => [basis.lastTurn, basis.loadedLastTurn, basis.cancelCause, basis.shutdownPending]), [
    ['error', 'blocked', null, false], ['unterminated', 'blocked', null, false], ['interrupted', 'blocked', null, true],
    ['aborted', 'blocked', 'disposed', true], ['aborted', 'blocked', 'parent', true]]);
  assert.deepEqual(f.messages.map(({ id }) => id), endings.map(([name]) => `session-${name}`));
  assert.deepEqual(f.resumes, []);
  assert.deepEqual(f.wakes, []);
});

test('auto resume: raw handles close on success, failed reads and failed host resolution', async (t) => {
  for (const failure of ['none', 'raw-read', 'resolve']) await t.test(failure, async (t) => {
    const f = fixture(t, 'autoresume');
    f.add('session-handle');
    const open = f.services.sessionPersistence.open;
    f.services.sessionPersistence.open = async (...args) => {
      const handle = await open(...args);
      const read = handle.read;
      handle.read = async (...args) => {
        const result = await read(...args);
        if (failure === 'raw-read') throw new Error('raw read failed');
        return result;
      };
      return handle;
    };
    if (failure === 'resolve') f.services.sessionController.resolveAgent = async () => { throw new Error('resolve failed'); };
    const result = await processAutoResume(f);
    assert.equal(result.sessions[0].reason, failure === 'none' ? 'message_submitted' : 'error');
    assert.equal(f.calls.filter(([op]) => op === 'rawClose').length, 1);
    if (failure !== 'none') {
      assert.deepEqual(f.messages, []);
      assert.deepEqual(f.resumes, []);
    }
  });
});

test('auto resume: excluded, fork and running sessions are skipped without loading history', async (t) => {
  const f = fixture(t, 'autoresume');
  f.add('session-excluded');
  f.add('fork-session-child');
  f.add('session-running').status = 'running';
  f.autoResume.exclude.push('session-excluded');
  const result = await processAutoResume(f);
  assert.deepEqual(result.sessions.map(({ reason }) => reason), ['excluded', 'fork', 'running']);
  assert.deepEqual(f.calls, [['list']]);
  assert.deepEqual(f.messages, []);
  assert.deepEqual(f.resumes, []);
});

test('auto resume: disabled or already aborted scanning makes no state or service calls', async (t) => {
  for (const disabled of [false, true]) await t.test(disabled ? 'disabled' : 'aborted', async (t) => {
    const f = fixture(t, 'autoresume');
    f.autoResume.enabled = !disabled;
    const controller = new AbortController();
    if (!disabled) controller.abort();
    assert.equal(await processAutoResume({ ...f, signal: controller.signal }), undefined);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(fs.readdirSync(f.directory), []);
  });
});

test('auto resume: reserves before the first await, preventing concurrent scans and module reload replay', async (t) => {
  const f = fixture(t, 'autoresume');
  f.add('session-once');
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const list = f.services.sessionQuery.listSessions;
  f.services.sessionQuery.listSessions = async () => {
    const records = await list();
    entered.resolve();
    await release.promise;
    return records;
  };
  const first = processAutoResume(f);
  t.after(() => release.resolve());
  await entered.promise;
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file('autoresume-state.json'), 'utf8')),
    { hostProcess: `${process.pid}:${performance.timeOrigin}`, resumed: [] });
  const reloaded = await import(`./resume.mjs?auto-resume-test=${path.basename(f.directory)}`);
  assert.equal(await processAutoResume(f), undefined);
  assert.equal(await reloaded.processAutoResume(f), undefined);
  assert.deepEqual(f.calls, [['list']]);
  release.resolve();
  await first;
  assert.equal(await reloaded.processAutoResume(f), undefined);
  assert.equal(f.messages.length, 1);
});

test('auto resume: publication failure cannot repeat scanning, but a different process identity can', async (t) => {
  const f = fixture(t, 'autoresume');
  f.add('session-once');
  const rename = fs.renameSync;
  const publishing = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.file('autoresume-result.json')) throw new Error('result publication failed');
    return rename(from, to);
  });
  await assert.rejects(processAutoResume(f), /result publication failed/);
  assert.equal(await processAutoResume(f), undefined);
  assert.equal(f.calls.filter(([op]) => op === 'list').length, 1);
  assert.equal(f.messages.length, 1);
  publishing.mock.restore();
  fs.writeFileSync(f.file('autoresume-state.json'), JSON.stringify({ hostProcess: `${process.pid}:${performance.timeOrigin - 1}`, resumed: ['session-once'] }));
  const result = await processAutoResume(f);
  assert.equal(result.sessions[0].status, 'resumed');
  assert.equal(f.calls.filter(([op]) => op === 'list').length, 2);
  assert.equal(f.messages.length, 2);
});

test('auto resume watcher: appReady gates scanning and repeated ready callbacks do not replay', async (t) => {
  const f = fixture(t, 'autoresume');
  f.add('session-ready');
  const w = watchFixture(t, f);
  await w.check();
  assert.deepEqual(f.calls, []);
  assert.equal(fs.existsSync(f.file('autoresume-state.json')), false);
  assert.equal(f.readyCallbacks.size, 1);
  f.ready();
  await w.check();
  assert.equal(f.messages.length, 1);
  f.ready();
  await w.notify('rename', null);
  await w.check();
  assert.equal(f.calls.filter(([op]) => op === 'list').length, 1);
  w.dispose();
  assert.equal(f.readyCallbacks.size, 0);
  assert.equal(w.watcher.close.mock.callCount(), 1);
});

test('auto resume watcher: shutdown after successful submission preserves pending against the scanner state write', async (t) => {
  const f = fixture(t, 'autoresume');
  const agent = f.add('session-shutdown-race');
  const followup = agent.followup;
  let shutdownSnapshot;
  agent.followup = function (message) {
    followup.call(this, message);
    this.status = 'running';
    queueMicrotask(() => {
      f.rootFiber.state = 5;
      f.bus.emit('internal/status', f.rootFiber);
      shutdownSnapshot = JSON.parse(fs.readFileSync(f.file('autoresume-state.json'), 'utf8'));
    });
  };
  const w = watchFixture(t, f);
  f.ready();
  await w.check();
  assert.equal(f.messages.length, 1);
  assert.deepEqual(f.saved().sessions.map(({ basis, ...entry }) => entry),
    [row(agent.id, 'message_submitted', 'message')]);
  assert.deepEqual(shutdownSnapshot, { hostProcess: `${process.pid}:${performance.timeOrigin}`, resumed: [], interrupted: true, pending: [agent.id] });
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file('autoresume-state.json'), 'utf8')), { ...shutdownSnapshot, resumed: [agent.id] },
    'the submitted session is recorded without dropping the shutdown list');
  assert.deepEqual(f.warnings, []);
});

test('auto resume watcher: root shutdown synchronously snapshots only running agents and preserves resumed IDs', async (t) => {
  const f = fixture(t, 'autoresume');
  f.add('session-running-A').status = 'running';
  f.add('session-idle');
  f.add('session-running-B').status = 'running';
  const state = { hostProcess: `${process.pid}:${performance.timeOrigin}`, resumed: ['session-already-resumed'], pending: ['stale'] };
  fs.writeFileSync(f.file('autoresume-state.json'), JSON.stringify(state));
  const list = t.mock.method(f.agents, 'list', () => [...f.agents.values()]);
  const w = watchFixture(t, f);
  await w.check();
  assert.equal(f.bus.listenerCount('internal/status'), 1);
  f.rootFiber.state = 5;
  f.bus.emit('internal/status', f.rootFiber);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file('autoresume-state.json'), 'utf8')),
    { ...state, pending: ['session-running-A', 'session-running-B'] }, 'snapshot must be written before the event handler returns');
  assert.equal(list.mock.callCount(), 1);
  assert.deepEqual(f.calls, [], 'root shutdown must not start scanning');
});

test('auto resume watcher: shutdown before scanning starts initializes current-process state instead of preserving another host', async (t) => {
  for (const previous of [undefined, { hostProcess: 'previous-host:1', resumed: ['old'], pending: ['old'] }]) {
    await t.test(previous ? 'previous host' : 'no state', async (t) => {
      const f = fixture(t, 'autoresume');
      f.add('session-running').status = 'running';
      if (previous) fs.writeFileSync(f.file('autoresume-state.json'), JSON.stringify(previous));
      const w = watchFixture(t, f);
      await w.check();
      f.rootFiber.state = 5;
      f.bus.emit('internal/status', f.rootFiber);
      assert.deepEqual(JSON.parse(fs.readFileSync(f.file('autoresume-state.json'), 'utf8')),
        { hostProcess: `${process.pid}:${performance.timeOrigin}`, resumed: [], pending: ['session-running'] });
      assert.deepEqual(f.calls, []);
    });
  }
});

test('auto resume watcher: plugin fiber changes, reload cleanup and disposed listeners never write pending', async (t) => {
  for (const existing of [false, true]) await t.test(existing ? 'existing state' : 'no state', async (t) => {
    const f = fixture(t, 'autoresume');
    f.add('session-running').status = 'running';
    const stateFile = f.file('autoresume-state.json');
    const original = JSON.stringify({ hostProcess: `${process.pid}:${performance.timeOrigin}`, resumed: ['keep'] });
    if (existing) fs.writeFileSync(stateFile, original);
    const unchanged = () => {
      assert.equal(fs.existsSync(stateFile), existing);
      if (existing) assert.equal(fs.readFileSync(stateFile, 'utf8'), original);
    };
    const list = t.mock.method(f.agents, 'list', () => assert.fail('only root shutdown may snapshot agents'));
    const w = watchFixture(t, f);
    await w.check();
    f.bus.emit('internal/status', { state: 5 });
    f.rootFiber.state = 4;
    f.bus.emit('internal/status', f.rootFiber);
    unchanged();
    w.dispose();
    unchanged();
    f.rootFiber.state = 5;
    f.bus.emit('internal/status', f.rootFiber);
    f.bus.emit('internal/status', { state: 5 });
    unchanged();
    const reloaded = watchFixture(t, f);
    await reloaded.check();
    f.bus.emit('internal/status', { state: 5 });
    reloaded.dispose();
    f.bus.emit('internal/status', f.rootFiber);
    unchanged();
    assert.equal(list.mock.callCount(), 0);
    assert.deepEqual(f.warnings, []);
    assert.deepEqual(f.calls, []);
  });
});

test('auto resume watcher: disabled configuration registers no shutdown/ready listener and never writes state', async (t) => {
  const f = fixture(t, 'autoresume');
  f.autoResume.enabled = false;
  f.add('session-running').status = 'running';
  delete f.ctx.root;
  const list = t.mock.method(f.agents, 'list', () => assert.fail('disabled auto resume must not snapshot agents'));
  const w = watchFixture(t, f);
  await w.check();
  assert.equal(f.bus.listenerCount('internal/status'), 0);
  assert.equal(f.readyCallbacks.size, 0);
  f.rootFiber.state = 5;
  f.bus.emit('internal/status', f.rootFiber);
  w.dispose();
  f.bus.emit('internal/status', f.rootFiber);
  assert.equal(fs.existsSync(f.file('autoresume-state.json')), false);
  assert.equal(list.mock.callCount(), 0);
  assert.deepEqual(f.calls, []);
});

test('auto resume watcher: cleanup or root shutdown at every async stage prevents submission and closes raw handles', async (t) => {
  for (const stop of ['cleanup', 'root-shutdown']) for (const hasGoal of [false, true])
    for (const stage of ['before-ready', 'list', 'stat', 'raw-open', 'raw-read', 'raw-close', 'resolve', 'query-read']) {
    await t.test(`${stop} / ${hasGoal ? 'goal' : 'message'} / ${stage}`, { timeout: 5000 }, async (t) => {
      const f = fixture(t, 'autoresume');
      const agent = f.add('session-stop');
      if (hasGoal) f.goalViews.set(agent, goal({ phase: 'active' }));
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      let signal;
      const pause = async () => { entered.resolve(); await release.promise; };
      const list = f.services.sessionQuery.listSessions;
      f.services.sessionQuery.listSessions = async () => {
        const result = await list();
        if (stage === 'list') await pause();
        return result;
      };
      const stat = fs.promises.stat;
      t.mock.method(fs.promises, 'stat', async (...args) => {
        const result = await stat(...args);
        if (stage === 'stat' && args[0] === f.artifact('session-stop')) await pause();
        return result;
      });
      const open = f.services.sessionPersistence.open;
      f.services.sessionPersistence.open = async (...args) => {
        signal = args[2].signal;
        assert.ok(signal instanceof AbortSignal);
        const handle = await open(...args);
        for (const method of ['read', 'close']) {
          const original = handle[method];
          handle[method] = async (...args) => {
            const result = await original(...args);
            if (stage === `raw-${method}`) await pause();
            return result;
          };
        }
        if (stage === 'raw-open') await pause();
        return handle;
      };
      const resolve = f.services.sessionController.resolveAgent;
      f.services.sessionController.resolveAgent = async (id) => {
        const result = await resolve(id);
        if (stage === 'resolve') await pause();
        return result;
      };
      const read = f.services.sessionQuery.readSession;
      f.services.sessionQuery.readSession = async (id) => {
        const result = await read(id);
        if (stage === 'query-read') await pause();
        return result;
      };
      t.after(() => release.resolve());
      const w = watchFixture(t, f);
      if (stage !== 'before-ready') { f.ready(); await entered.promise; }
      if (stop === 'cleanup') w.dispose();
      else {
        t.mock.method(f.agents, 'list', () => {
          if (signal) assert.equal(signal.aborted, true, 'root shutdown aborts scanning before taking the pending snapshot');
          return [...f.agents.values()];
        });
        f.rootFiber.state = 5;
        f.bus.emit('internal/status', f.rootFiber);
      }
      release.resolve();
      f.ready();
      await w.check();
      assert.deepEqual(f.messages, []);
      assert.deepEqual(f.resumes, []);
      assert.equal(f.readyCallbacks.size, stop === 'cleanup' ? 0 : 1);
      if (stage === 'before-ready') assert.deepEqual(f.calls, []);
      else if (stage === 'list') {
        assert.equal(f.saved().status, 'stopped');
        assert.deepEqual(f.saved().sessions, []);
        assert.deepEqual(f.calls, [['list']]);
      } else {
        assert.equal(f.saved().sessions[0].reason, 'unloaded');
        if (['stat', 'raw-open', 'raw-read', 'raw-close'].includes(stage)) assert.equal(f.calls.some(([op]) => op === 'resolve'), false);
        if (stage === 'resolve') assert.equal(f.calls.some(([op]) => op === 'queryRead'), false);
      }
      if (signal) assert.equal(signal.aborted, true);
      assert.equal(f.calls.filter(([op]) => op === 'rawClose').length, f.calls.filter(([op]) => op === 'rawOpen').length);
      w.dispose();
    });
  }
});

test('resume watcher: root shutdown aborts only automatic scanning; manual requests remain usable until cleanup', async (t) => {
  const f = fixture(t);
  f.autoResume = { ...autoDefaults, exclude: [] };
  f.add('session-manual');
  const w = watchFixture(t, f);
  await w.check();
  f.rootFiber.state = 5;
  f.bus.emit('internal/status', f.rootFiber);
  f.ready();
  await w.check();
  assert.deepEqual(f.calls, [], 'root shutdown cancels automatic work even before the plugin cleanup');
  f.write({ sessions: ['session-manual'] });
  await w.notify('rename', 'resume-request.json');
  f.verify(f.saved());
  assert.deepEqual(f.saved().sessions, [row('session-manual', 'message_submitted', 'message')]);
  assert.equal(f.messages.length, 1);
  f.write({ sessions: ['session-manual'] });
  w.dispose();
  await w.notify('rename', 'resume-request.json');
  await w.check();
  assert.equal(f.messages.length, 1);
  assert.equal(fs.existsSync(f.file('resume-request.json')), true);
});

test('auto resume: a scan cut short by a hot reload is finished by the next instance without resubmitting', async (t) => {
  const f = fixture(t, 'autoresume');
  f.add('session-done');
  f.add('session-cut');
  f.add('session-marked', [start(), interrupted()]);
  fs.writeFileSync(f.file('autoresume-state.json'), JSON.stringify({ hostProcess: 'previous-host:1', resumed: [], pending: ['session-marked'] }));
  const state = () => JSON.parse(fs.readFileSync(f.file('autoresume-state.json'), 'utf8'));
  const hostProcess = `${process.pid}:${performance.timeOrigin}`;
  const reasons = result => result.sessions.map(({ sessionId, reason }) => [sessionId, reason]);
  const controller = new AbortController();
  const resolve = f.services.sessionController.resolveAgent;
  f.services.sessionController.resolveAgent = async (id) => {
    if (id === 'session-cut') controller.abort(); // the reload lands in the middle of the scan
    return resolve(id);
  };
  const first = await processAutoResume({ ...f, signal: controller.signal });
  assert.equal(first.status, 'stopped');
  assert.deepEqual(reasons(first), [['session-done', 'message_submitted'], ['session-cut', 'unloaded']]);
  assert.deepEqual(state(), { hostProcess, resumed: ['session-done'], previousPending: ['session-marked'], interrupted: true },
    'the shutdown list and the unfinished scan survive the reload');
  f.services.sessionController.resolveAgent = resolve;
  const second = await processAutoResume({ ...f, signal: new AbortController().signal });
  assert.equal(second.status, 'processed');
  assert.deepEqual(reasons(second),
    [['session-done', 'already_resumed'], ['session-cut', 'message_submitted'], ['session-marked', 'message_submitted']]);
  assert.deepEqual(f.messages.map(({ id }) => id), ['session-done', 'session-cut', 'session-marked'], 'each session is submitted once');
  assert.deepEqual(state(), { hostProcess, resumed: ['session-done', 'session-cut', 'session-marked'] });
  assert.equal(await processAutoResume({ ...f, signal: new AbortController().signal }), undefined, 'a finished scan is never repeated');
  assert.equal(f.messages.length, 3);
});

test('auto resume watcher: an instance loaded while the old scan is still unwinding finishes it exactly once', async (t) => {
  const f = fixture(t, 'autoresume');
  f.add('session-reload');
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const list = f.services.sessionQuery.listSessions;
  let paused = false;
  f.services.sessionQuery.listSessions = async () => {
    const records = await list();
    if (!paused) { paused = true; entered.resolve(); await release.promise; }
    return records;
  };
  t.after(() => release.resolve());
  const old = watchFixture(t, f);
  f.ready();
  await entered.promise;
  old.dispose();
  const reloaded = watchFixture(t, f);
  f.ready();
  await reloaded.check();
  assert.equal(f.messages.length, 1, 'the reloaded instance finishes the interrupted scan');
  release.resolve();
  await old.check();
  assert.equal(f.messages.length, 1, 'the unwinding old scan submits nothing');
  assert.equal(f.saved().status, 'processed', 'and leaves the finished result in place');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file('autoresume-state.json'), 'utf8')),
    { hostProcess: `${process.pid}:${performance.timeOrigin}`, resumed: ['session-reload'] });
  f.ready();
  await reloaded.check();
  assert.equal(f.calls.filter(([op]) => op === 'list').length, 2);
});

function autoWakeFixture(t, enabled = true, retired, allowed) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bus = new EventEmitter();
  const cleanups = [], wakes = [], warnings = [], infos = [], messages = [];
  const jobs = new Map();
  const session = { id: 'S1', log: [] };
  const inbox = { nextStep: [], nextTurn: [], get hasPending() { return this.nextStep.length + this.nextTurn.length > 0; } };
  const agent = { id: session.id, session, status: 'running', inbox,
    followup(message) { messages.push(message); }, steer(message) { messages.push(message); },
    wakeDriver() {
      wakes.push([...inbox.nextStep, ...inbox.nextTurn]);
      agent.status = 'running';
      turnStart();
    } };
  const agents = new Map([[agent.id, agent]]);
  const services = { agents, jobs: { list: () => [...jobs.values()] } };
  const ctx = { get: name => services[name], on: (event, fn) => bus.on(event, fn),
    effect(setup) { cleanups.push(setup()); },
    logger: { warn: text => warnings.push(text), info: text => infos.push(text) } };
  const event = value => { session.log.push(value); bus.emit('session/event', session, value); };
  const turnStart = () => event({ type: 'turn/start', data: {} });
  const idle = () => { agent.status = 'idle'; bus.emit('agent/status', { agent, status: 'idle' }); };
  const endTurn = (kind = 'blocked', becomeIdle = true) => {
    event({ type: 'turn/end', data: { reason: { kind } } });
    if (becomeIdle) idle();
  };
  let n = 0;
  const notice = ({ job = {}, source = {}, target = 'nextStep', id } = {}) => {
    const native = { id: `B${++n}`, owner: agent.id, kind: 'codex', label: `Codex J${n} · test`, status: 'completed', ...job };
    jobs.set(native.id, native);
    const message = { id: id ?? `notice-${n}`, role: 'user', content: [{ type: 'text', text: `background job ${native.id} (codex: ${native.label}) finished` }],
      source: { kind: 'tool-jobs', form: 'notice', ...source } };
    inbox[target].push(message);
    bus.emit('agent/inbox/inserted', { agent, message });
    return message;
  };
  const dispose = () => { for (const cleanup of cleanups.splice(0)) cleanup(); };
  t.after(dispose);
  registerAutoWake({ ctx, enabled, ...(retired ? { retired } : {}), ...(allowed ? { allowed } : {}) });
  return { agent, inbox, agents, services, bus, session, wakes, warnings, infos, messages, notice, event, idle, endTurn, dispose,
    tick: ms => t.mock.timers.tick(ms) };
}

test('auto wake: a delivered conductor notice followed by blocked waits for idle and preserves the inbox', t => {
  const f = autoWakeFixture(t);
  const notice = f.notice();
  f.endTurn('blocked', false);
  f.tick(10_000);
  assert.deepEqual(f.wakes, [], 'turn/end still owns the running driver');
  f.idle();
  f.tick(999);
  assert.equal(f.wakes.length, 0);
  f.tick(1);
  assert.deepEqual(f.wakes, [[notice]]);
  assert.deepEqual(f.inbox.nextStep, [notice]);
  assert.deepEqual(f.messages, []);
  assert.match(f.infos[0], /自动唤醒 1\/2/);
});

test('auto wake: repeated blocked turns and restored notices exhaust two increasing retries without resetting the batch', t => {
  const f = autoWakeFixture(t);
  const notice = f.notice();
  f.endTurn();
  f.tick(1000);
  f.bus.emit('agent/inbox/inserted', { agent: f.agent, message: notice });
  f.notice();
  f.endTurn();
  f.tick(4999);
  assert.equal(f.wakes.length, 1);
  f.tick(1);
  assert.equal(f.wakes.length, 2);
  f.endTurn();
  assert.equal(f.warnings.filter(text => text.includes('自动唤醒已用尽')).length, 1);
  for (let i = 0; i < 5; i++) {
    f.idle();
    f.endTurn();
    f.tick(60_000);
  }
  assert.equal(f.wakes.length, 2);
  assert.equal(f.warnings.filter(text => text.includes('自动唤醒已用尽')).length, 1);
  assert.deepEqual(f.messages, []);
});

test('auto wake: a consumed batch ends retries and a later distinct notice gets its own budget', t => {
  const f = autoWakeFixture(t);
  f.notice();
  f.endTurn();
  f.tick(1000);
  f.inbox.nextStep.length = 0;
  f.endTurn();
  f.tick(60_000);
  assert.equal(f.wakes.length, 1);
  f.agent.status = 'running';
  const second = f.notice({ target: 'nextTurn' });
  f.endTurn();
  f.tick(1000);
  assert.deepEqual(f.wakes[1], [second]);
});

test('auto wake: a notice arriving while running renews exhausted retries only after the old batch is consumed', async t => {
  for (const consumed of [true, false]) await t.test(consumed ? 'consumed' : 'still pending', t => {
    const f = autoWakeFixture(t);
    const first = f.notice();
    f.endTurn();
    f.tick(1000);
    f.endTurn();
    f.tick(5000);
    f.endTurn();
    assert.equal(f.wakes.length, 2);
    f.agent.status = 'running';
    f.event({ type: 'turn/start', data: {} });
    if (consumed) f.inbox.nextStep.length = 0;
    const second = f.notice({ target: 'nextTurn' });
    f.endTurn('blocked', false);
    f.tick(60_000);
    assert.equal(f.wakes.length, 2, 'a running driver must not be woken');
    f.idle();
    f.tick(999);
    assert.equal(f.wakes.length, 2);
    f.tick(1);
    if (consumed) {
      assert.deepEqual(f.wakes[2], [second]);
      assert.match(f.infos[2], /自动唤醒 1\/2/);
      f.endTurn();
      f.tick(5000);
      assert.equal(f.wakes.length, 4, 'the new batch has both retries');
    } else {
      f.tick(60_000);
      assert.equal(f.wakes.length, 2, 'pending old notices keep the exhausted budget');
      assert.deepEqual([...f.inbox.nextStep, ...f.inbox.nextTurn], [first, second]);
    }
  });
});

test('auto wake: unrelated, unowned, unnotified and nonterminal jobs and nonblocked endings never wake', async t => {
  for (const scenario of ['foreign-kind', 'foreign-label', 'foreign-owner', 'running-job', 'other-source', 'no-notice', 'completed', 'interrupted', 'old-blocked']) {
    await t.test(scenario, t => {
      const f = autoWakeFixture(t);
      if (scenario === 'old-blocked') f.endTurn();
      if (scenario !== 'no-notice') f.notice({
        job: scenario === 'foreign-kind' ? { kind: 'shell' } : scenario === 'foreign-label' ? { label: 'other plugin' }
          : scenario === 'foreign-owner' ? { owner: 'S2' } : scenario === 'running-job' ? { status: 'running' } : {},
        source: scenario === 'other-source' ? { kind: 'user' } : {},
      });
      if (scenario !== 'old-blocked') f.endTurn(['completed', 'interrupted'].includes(scenario) ? scenario : 'blocked');
      f.tick(60_000);
      assert.equal(f.wakes.length, 0);
      assert.deepEqual(f.messages, []);
    });
  }
});

test('auto wake: consumed notices, running or replaced agents, missing services and disposal suppress scheduled wakes', async t => {
  for (const scenario of ['consumed', 'running', 'removed', 'replaced', 'missing-agents', 'missing-jobs', 'disposed-agent', 'unload']) {
    await t.test(scenario, t => {
      const f = autoWakeFixture(t);
      if (scenario === 'missing-jobs') delete f.services.jobs;
      f.notice();
      f.endTurn();
      if (scenario === 'consumed') f.inbox.nextStep.length = 0;
      if (scenario === 'running') f.agent.status = 'running';
      if (scenario === 'removed') f.agents.delete(f.agent.id);
      if (scenario === 'replaced') f.agents.set(f.agent.id, { ...f.agent });
      if (scenario === 'missing-agents') delete f.services.agents;
      if (scenario === 'disposed-agent') f.bus.emit('agent/disposed', { agent: f.agent });
      if (scenario === 'unload') f.dispose();
      assert.doesNotThrow(() => f.tick(60_000));
      assert.equal(f.wakes.length, 0);
      assert.deepEqual(f.messages, []);
      if (scenario === 'unload') {
        f.notice(); f.endTurn(); f.tick(60_000);
        assert.equal(f.wakes.length, 0, 'retired listeners cannot schedule new attempts');
      }
    });
  }
});

test('auto wake: failed wake calls are contained and still consume the finite budget', t => {
  const f = autoWakeFixture(t);
  let attempts = 0;
  f.agent.wakeDriver = () => { attempts++; throw new Error('wake unavailable'); };
  f.notice(); f.endTurn();
  assert.doesNotThrow(() => f.tick(1000));
  assert.doesNotThrow(() => f.tick(5000));
  f.tick(60_000);
  assert.equal(attempts, 2);
  assert.equal(f.warnings.filter(text => text.includes('自动唤醒失败')).length, 2);
  assert.equal(f.warnings.filter(text => text.includes('自动唤醒已用尽')).length, 1);
});

test('auto wake: a normal ending forgets only a consumed batch, so a still-queued notice is woken after a later blocked turn', async t => {
  for (const consumed of [false, true]) await t.test(consumed ? 'consumed' : 'still queued', t => {
    const f = autoWakeFixture(t);
    const notice = f.notice({ target: 'nextTurn' });
    if (consumed) f.inbox.nextTurn.splice(0, 1, { id: 'unrelated-input' });
    f.endTurn('completed');
    f.tick(60_000);
    assert.equal(f.wakes.length, 0, 'a normal ending never wakes by itself');
    f.agent.status = 'running';
    f.event({ type: 'turn/start', data: {} });
    f.endTurn();
    f.tick(1000);
    assert.deepEqual(f.wakes, consumed ? [] : [[notice]]);
    assert.deepEqual(f.messages, []);
  });
});

test('auto wake: configuration disables all automatic attempts', t => {
  const f = autoWakeFixture(t, false);
  f.notice(); f.endTurn(); f.tick(60_000);
  assert.deepEqual(f.wakes, []);
  assert.equal(f.bus.eventNames().length, 0);
});

test('auto wake: a session handed over to a successor is never woken for its old notices', t => {
  const f = autoWakeFixture(t, true, () => true);
  f.notice();
  f.endTurn();
  f.tick(60_000);
  assert.deepEqual(f.wakes, []);
});

test('fallback auto resume after a delay only resumes sessions still interrupted, skipping those resumed meanwhile, handed over, archived or stopped', async (t) => {
  const f = fixture(t, 'autoresume');
  const hostStart = Date.now() + 60_000;
  // 强杀：日志里最后一个回合只有 turn/start，没有停机名单。
  f.add('session-crash');
  // 延迟期间被 auto-continue 续上：启动后又开了回合（原始日志里看得到）。
  f.add('session-other');
  f.rawEvents.get('session-other').push({ type: 'turn/start', time: hostStart + 1, data: {} });
  // 已加载、内存日志里启动后已有新回合：不必读原始日志。
  const live = f.add('session-live');
  live.session = { log: [{ type: 'turn/start', time: hostStart + 5 }] };
  f.add('session-retired');
  f.add('session-archived');
  f.add('session-stopped', [start(), aborted('user')]);
  // 读原始日志超时：跳过并记明。
  f.add('session-huge');
  const open = f.services.sessionPersistence.open;
  f.services.sessionPersistence.open = async (id, mode, options) => id !== 'session-huge' ? open(id, mode, options) : {
    read: (_offset, _limit, readOptions) => {
      const keepAliveWhileReading = setTimeout(() => {}, 1000);
      t.after(() => clearTimeout(keepAliveWhileReading));
      return new Promise((_resolve, reject) => readOptions.signal.addEventListener('abort', () => reject(readOptions.signal.reason)));
    },
    close: async () => {} };
  const result = await processAutoResume({ ...f, autoResume: { ...f.autoResume, delaySeconds: 180 }, delayed: true, hostStart, readLimitMs: 20,
    retired: (id) => id === 'session-retired', archived: (id) => id === 'session-archived' });
  const reasons = Object.fromEntries(result.sessions.map((entry) => [entry.sessionId, `${entry.status}:${entry.reason}`]));
  assert.deepEqual(reasons, { 'session-crash': 'resumed:message_submitted', 'session-other': 'skipped:resumed_after_start',
    'session-live': 'skipped:resumed_after_start', 'session-retired': 'skipped:handed_over', 'session-archived': 'skipped:archived',
    'session-stopped': 'skipped:user_stopped', 'session-huge': 'skipped:read_timeout' });
  assert.deepEqual([result.trigger, result.delaySeconds], ['fallback', 180]);
  assert.deepEqual(f.messages.map((m) => m.id), ['session-crash']);
  assert.ok(!f.calls.some(([kind, id]) => kind === 'rawRead' && id === 'session-live'), 'a live session resumed after start is not read from disk');
  assert.deepEqual(f.saved(), result);
});

test('fallback auto resume waits for delaySeconds after host start; zero keeps the immediate scan', async (t) => {
  const f = fixture(t, 'autoresume');
  f.add('session-crash');
  registerResumeRequests({ ctx: f.ctx, directory: f.directory, autoResume: { ...f.autoResume, delaySeconds: 0.001 } });
  f.ready();
  assert.equal(f.calls.some(([kind]) => kind === 'list'), false, 'nothing runs inside the ready callback');
  for (let i = 0; i < 50 && !fs.existsSync(f.file('autoresume-result.json')); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(f.saved().trigger, 'fallback');
  const g = fixture(t, 'autoresume');
  g.add('session-crash');
  registerResumeRequests({ ctx: g.ctx, directory: g.directory, autoResume: { ...g.autoResume, delaySeconds: 0 } });
  g.ready();
  for (let i = 0; i < 50 && !fs.existsSync(g.file('autoresume-result.json')); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(g.saved().trigger, undefined);
  assert.deepEqual(g.messages.map((m) => m.id), ['session-crash']);
});

const timedTurn = (event, time, turn = 1) => ({ ...event, time, data: { ...event.data, turn } });

test('audit271: startup reads raw events and reuses live log', async (context) => {
  for (const delayed of [false, true]) {
    const state = fixture(context, 'autoresume');
    const agent = state.add('session-live');
    agent.session = { log: state.events.get(agent.id) };
    await processAutoResume({ ...state, delayed, hostStart: Date.now() + 60_000 });
    assert.ok(state.calls.some(([operation]) => operation === 'rawRead'));
    assert.ok(!state.calls.some(([operation]) => operation === 'queryRead'));
    assert.equal(state.messages.length, 1);
  }
});

test('audit271: startup rechecks retired and archived sessions', async (context) => {
  for (const delayed of [false, true]) {
    const fixtureState = fixture(context, 'autoresume');
    fixtureState.add('session-old');
    fixtureState.add('session-archived');
    let retired = !delayed;
    const resolve = fixtureState.services.sessionController.resolveAgent;
    fixtureState.services.sessionController.resolveAgent = async id => {
      const result = await resolve(id);
      retired = true;
      return result;
    };
    const result = await processAutoResume({ ...fixtureState, delayed, hostStart: Date.now() + 60_000,
      retired: id => id === 'session-old' && retired, archived: id => id === 'session-archived' });
    assert.deepEqual(result.sessions.map(entry => entry.reason), ['handed_over', 'archived']);
    assert.equal(fixtureState.messages.length, 0);
  }
});

function reloadFixture(t) {
  const boot = Math.ceil(performance.timeOrigin);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: boot + 720_000 });
  const f = fixture(t, 'autoresume');
  Object.assign(f.autoResume, { delaySeconds: 900, reloadDelaySeconds: 20, message: '接着当前会话继续。' });
  const stateFile = f.file('autoresume-state.json');
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const saveState = (value) => fs.writeFileSync(stateFile, JSON.stringify(value));
  const record = (agent, events) => {
    agent.session = { log: events };
    f.events.set(agent.id, events);
    f.rawEvents.set(agent.id, events);
    f.modified(agent.id, Date.now());
  };
  const begin = (id, secondsAgo = 1) => {
    const agent = f.add(`session-${id}`);
    record(agent, [timedTurn(start(), Date.now() - secondsAgo * 1000)]);
    agent.status = 'running';
    return agent;
  };
  const finish = (agent, ending = interrupted(), time = Date.now()) => {
    record(agent, [...agent.session.log, timedTurn(ending, time)]);
    agent.status = 'idle';
  };
  const load = (options = {}) => {
    const pluginFiber = { state: 0 };
    const check = registerResumeRequests({ ...f, pluginFiber, ...options });
    f.ready();
    return { check, unloading() { pluginFiber.state = 5; f.bus.emit('internal/status', pluginFiber); },
      dispose: () => f.cleanups.splice(0).forEach(cleanup => cleanup()) };
  };
  return { ...f, boot, state, saveState, begin, finish, record, load,
    advance: ms => t.mock.timers.tick(ms), reasons: () => Object.fromEntries(f.saved().sessions.map(s => [s.sessionId, s.reason])) };
}

test('reload resume snapshots only running sessions before cleanup and waits before resuming goals or sending a message', async (t) => {
  const f = reloadFixture(t);
  const old = f.load();
  const running = ['ready', 'disarmed', 'armed', 'paused'].map(id => f.begin(id));
  const [ready, disarmed, armed, paused] = running;
  f.add('session-idle', [timedTurn(start(), Date.now() - 1000), timedTurn(interrupted(), Date.now())]);
  f.goalViews.set(disarmed, goal({ phase: 'active' }));
  f.goalViews.set(armed, goal({ phase: 'active', activation: 'armed' }));
  f.goalViews.set(paused, goal());
  f.bus.emit('internal/status', { state: 5 });
  assert.equal(f.state().reload.unloadedAt, undefined, 'unrelated plugin disposal does not take a snapshot');
  old.unloading();
  assert.equal(f.state().reload.hostProcess, hostProcess);
  assert.equal(f.state().reload.unloadedAt, Date.now());
  assert.deepEqual(Object.keys(f.state().reload.pending), running.map(a => a.id));
  for (const agent of running) f.finish(agent);
  old.dispose();
  const active = f.load();
  f.advance(19_999);
  await active.check();
  assert.deepEqual(f.messages, []);
  assert.deepEqual(f.resumes, []);
  f.advance(1);
  await active.check();
  assert.deepEqual(f.messages.map(({ id, message }) => [id, message.content[0].text]), [[ready.id, f.autoResume.message]]);
  assert.deepEqual(f.resumes, [{ agent: disarmed, value: { id: 'goal-1', revision: 7 } }]);
  assert.deepEqual(f.reasons(), { 'session-ready': 'message_submitted', 'session-disarmed': 'goal_resumed',
    'session-armed': 'native_goal_driver', 'session-paused': 'goal_paused' });
  assert.deepEqual([f.saved().trigger, f.saved().delaySeconds], ['reload', 20]);
  assert.equal(f.calls.some(([kind]) => kind === 'list'), false, 'a snapshot avoids scanning other sessions');
  active.dispose();
});

test('reload resume rechecks progress, user stops, handover, archive and the interruption window', async (t) => {
  const f = reloadFixture(t);
  const old = f.load();
  const next = f.begin('next'), stopped = f.begin('stopped'), retired = f.begin('retired'), archived = f.begin('archived');
  const running = f.begin('running'), past = f.begin('past', 90), completed = f.begin('completed');
  old.dispose();
  f.finish(stopped, aborted('user'));
  f.finish(past, interrupted(), Date.now() - 60_001);
  f.finish(completed, end());
  for (const agent of [next, retired, archived]) f.finish(agent);
  let shouldSkip = false;
  const active = f.load({ retired: id => shouldSkip && id === retired.id, archived: id => shouldSkip && id === archived.id });
  f.advance(1_000);
  f.record(next, [...next.session.log, timedTurn(start(), Date.now(), 2), timedTurn(interrupted(), Date.now(), 2)]);
  shouldSkip = true;
  f.advance(19_000);
  await active.check();
  assert.deepEqual(f.reasons(), { 'session-next': 'resumed_after_reload', 'session-stopped': 'user_stopped',
    'session-retired': 'handed_over', 'session-archived': 'archived', [running.id]: 'running',
    'session-past': 'interruption_outside_reload_window', 'session-completed': 'not_interrupted' });
  assert.deepEqual(f.messages, []);
  active.dispose();
});

test('0.9.304: reload resume recovers turns aborted by disposed or parent while keeping user stops skipped', async (t) => {
  const f = reloadFixture(t);
  const old = f.load();
  const disposed = f.begin('disposed');
  const parent = f.begin('parent');
  const goalDisposed = f.begin('goal-disposed');
  const userStop = f.begin('user-stop');
  f.goalViews.set(goalDisposed, goal({ phase: 'active' }));
  old.unloading();
  f.finish(disposed, aborted('disposed'));
  f.finish(parent, aborted('parent'));
  f.finish(goalDisposed, aborted('disposed'));
  f.finish(userStop, aborted('user'));
  old.dispose();
  const active = f.load();
  f.advance(20_000);
  await active.check();
  assert.deepEqual(f.reasons(), {
    'session-disposed': 'message_submitted',
    'session-parent': 'message_submitted',
    'session-goal-disposed': 'goal_resumed',
    'session-user-stop': 'user_stopped',
  });
  assert.deepEqual(f.messages.map(m => m.id).sort(), ['session-disposed', 'session-parent']);
  assert.deepEqual(f.resumes, [{ agent: goalDisposed, value: { id: 'goal-1', revision: 7 } }]);
  active.dispose();
});

test('reload resume leaves the startup delay and shutdown list to the first load in a new host', async (t) => {
  const f = reloadFixture(t);
  const old = f.add('session-old', [timedTurn(start(), f.boot - 2_000), timedTurn(interrupted(), f.boot - 1_000)]);
  f.modified(old.id, f.boot - 1_000);
  f.saveState({ hostProcess: 'previous-host:1', resumed: [], pending: [old.id], reload: { hostProcess: 'previous-host:1',
    unloadedAt: f.boot - 1_000, pending: { [old.id]: { at: f.boot - 1_000 } }, submitted: {} } });
  // A saved loaded.json with the same pid but predating this process cannot trigger reload recovery.
  const active = f.load({ previousLoad: { pid: process.pid, at: Math.floor(performance.timeOrigin) - 1000 } });
  f.advance(20_000);
  await active.check();
  assert.equal(fs.existsSync(f.file('autoresume-result.json')), false);
  assert.deepEqual(f.calls, []);
  f.advance(160_000);
  await active.check();
  assert.equal(f.saved().trigger, 'fallback');
  assert.deepEqual(f.messages.map(({ id }) => id), [old.id]);
  f.rootFiber.state = 5;
  f.bus.emit('internal/status', f.rootFiber);
  active.dispose();
  assert.equal(f.state().reload.unloadedAt, undefined, 'root teardown is not a hot reload');
});

test('reload resume carries unfinished nominations across another reload and never resubmits a completed nomination', async (t) => {
  const f = reloadFixture(t);
  const first = f.load();
  const done = f.begin('done'), waiting = f.begin('waiting');
  first.dispose();
  for (const agent of [done, waiting]) f.finish(agent);
  const second = f.load();
  const resolve = f.services.sessionController.resolveAgent;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.services.sessionController.resolveAgent = async (id) => {
    if (id === waiting.id) { entered.resolve(); await release.promise; }
    return resolve(id);
  };
  f.advance(20_000);
  await entered.promise;
  assert.deepEqual(f.messages.map(({ id }) => id), [done.id]);
  const next = f.begin('new-reload');
  second.dispose();
  f.finish(next);
  f.services.sessionController.resolveAgent = resolve;
  const third = f.load();
  f.advance(20_000);
  await third.check();
  release.resolve();
  await second.check();
  assert.deepEqual(f.messages.map(({ id }) => id), [done.id, waiting.id, next.id]);
  assert.deepEqual(f.reasons(), { [done.id]: 'already_resumed', [waiting.id]: 'message_submitted', [next.id]: 'message_submitted' });
  assert.deepEqual(f.state().reload.pending, {});
  third.dispose();
});

test('reload resume retries only definite rejections on the next load, never uncertain deliveries', async (context) => {
  const fixtureState = reloadFixture(context);
  const first = fixtureState.load();
  const [message, target, uncertainMessage, uncertainGoal] = ['message', 'goal', 'unknown-message', 'unknown-goal']
    .map(name => fixtureState.begin(name));
  for (const agent of [target, uncertainGoal]) fixtureState.goalViews.set(agent, goal({ phase: 'active' }));
  first.dispose();
  for (const agent of fixtureState.agents.values()) fixtureState.finish(agent);
  const { resume } = fixtureState.services.goals;
  const followup = message.followup;
  const reject = () => { throw Object.assign(new Error('rejected'), { submitted: false }); };
  message.followup = reject;
  const accept = uncertainMessage.followup;
  uncertainMessage.followup = value => { accept(value); throw new Error('ambiguous'); };
  fixtureState.services.goals.resume = (agent, reference) => {
    if (agent === target) reject();
    resume(agent, reference);
    throw new Error('ambiguous');
  };
  const second = fixtureState.load();
  fixtureState.advance(20_000);
  await second.check();
  const { pending, submitted } = fixtureState.state().reload;
  assert.deepEqual(Object.keys(pending), [message.id, target.id]);
  assert.deepEqual(Object.keys(submitted), [uncertainMessage.id, uncertainGoal.id]);
  assert.deepEqual(fixtureState.reasons(), {
    [message.id]: 'not_submitted', [target.id]: 'not_submitted',
    [uncertainMessage.id]: 'submission_unknown', [uncertainGoal.id]: 'submission_unknown',
  });
  second.dispose();
  message.followup = followup;
  uncertainMessage.followup = accept;
  fixtureState.services.goals.resume = resume;
  const state = fixtureState.state();
  delete state.reload.unloadedAt;
  fixtureState.saveState(state);
  const third = fixtureState.load();
  fixtureState.advance(20_000);
  await third.check();
  assert.deepEqual(fixtureState.messages.map(entry => entry.id), [uncertainMessage.id, message.id]);
  assert.deepEqual(fixtureState.resumes.map(entry => entry.agent.id), [uncertainGoal.id, target.id]);
  assert.deepEqual(fixtureState.state().reload.pending, {});
  third.dispose();
});

test('reload resume retains read timeouts with the original snapshot or fallback window', async (context) => {
  for (const fallback of [false, true]) await context.test(fallback ? 'fallback' : 'snapshot', async child => {
    const fixtureState = reloadFixture(child);
    const first = fixtureState.load();
    const agent = fixtureState.begin('cold', 200);
    if (fallback) fixtureState.finish(agent, interrupted(), Date.now() - 180_000);
    first.dispose();
    if (fallback) fixtureState.saveState({ hostProcess, resumed: [] });
    else fixtureState.finish(agent);
    delete agent.session;
    const { open } = fixtureState.services.sessionPersistence;
    const timeout = child.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort());
    fixtureState.services.sessionPersistence.open = async (id, mode, { signal }) => signal.throwIfAborted();
    const second = fixtureState.load();
    fixtureState.advance(20_000);
    await second.check();
    assert.equal(fixtureState.reasons()[agent.id], 'read_timeout');
    assert.deepEqual(Object.keys(fixtureState.state().reload.pending), [agent.id]);
    second.dispose();
    timeout.mock.restore();
    fixtureState.services.sessionPersistence.open = open;
    const third = fixtureState.load();
    fixtureState.advance(20_000);
    await third.check();
    assert.deepEqual(fixtureState.messages.map(entry => entry.id), [agent.id]);
    assert.deepEqual(fixtureState.state().reload.pending, {});
    third.dispose();
  });
});

test('reload resume rechecks stops, archive, handover and newer turns after a pre-submit failure', async (context) => {
  const fixtureState = reloadFixture(context);
  const first = fixtureState.load();
  const candidates = ['stopped', 'archived', 'retired', 'newer', 'alias'].map(name => fixtureState.begin(name));
  first.dispose();
  for (const agent of candidates) fixtureState.finish(agent);
  const resolve = fixtureState.services.sessionController.resolveAgent;
  fixtureState.services.sessionController.resolveAgent = async () => { throw new Error('unavailable'); };
  const second = fixtureState.load();
  fixtureState.advance(20_000);
  await second.check();
  assert.deepEqual(Object.keys(fixtureState.state().reload.pending), candidates.map(agent => agent.id));
  second.dispose();
  fixtureState.services.sessionController.resolveAgent = resolve;
  const [stopped, archived, retired, newer, alias] = candidates;
  fixtureState.finish(stopped, aborted('user'));
  fixtureState.record(newer, [...newer.session.log, timedTurn(start(), Date.now(), 2), timedTurn(interrupted(), Date.now(), 2)]);
  fixtureState.agents.set(alias.id, { ...alias, id: 'session-other' });
  const third = fixtureState.load({ archived: id => id === archived.id, retired: id => id === retired.id });
  fixtureState.advance(20_000);
  await third.check();
  assert.deepEqual(fixtureState.reasons(), { [stopped.id]: 'user_stopped', [archived.id]: 'archived',
    [retired.id]: 'handed_over', [newer.id]: 'resumed_after_reload', [alias.id]: 'session_changed' });
  assert.equal(fixtureState.messages.length + fixtureState.resumes.length, 0);
  assert.deepEqual(fixtureState.state().reload.pending, {});
  third.dispose();
});

test('reload resume checks the live claim when two instances planned the same turn', async (context) => {
  const fixtureState = reloadFixture(context);
  const first = fixtureState.load();
  const agent = fixtureState.begin('overlap');
  first.dispose();
  fixtureState.finish(agent);
  const older = fixtureState.load();
  const newer = fixtureState.load();
  fixtureState.advance(20_000);
  await older.check();
  await newer.check();
  assert.deepEqual(fixtureState.messages.map(entry => entry.id), [agent.id]);
  newer.dispose();
});

test('reload resume leaves an in-flight turn alone and restores a late rejection after disposal', async (context) => {
  const fixtureState = reloadFixture(context);
  const first = fixtureState.load();
  const agent = fixtureState.begin('late');
  first.dispose();
  fixtureState.finish(agent);
  const { followup } = agent;
  const entered = Promise.withResolvers(), delivery = Promise.withResolvers();
  agent.followup = () => { entered.resolve(); return delivery.promise; };
  const second = fixtureState.load();
  fixtureState.advance(20_000);
  await entered.promise;
  second.dispose();
  agent.followup = followup;
  const third = fixtureState.load();
  fixtureState.advance(20_000);
  await third.check();
  delivery.reject(Object.assign(new Error('rejected'), { submitted: false }));
  await second.check();
  assert.equal(fixtureState.calls.filter(([operation]) => operation === 'resolve').length, 1);
  assert.equal(fixtureState.messages.length, 0);
  assert.deepEqual(Object.keys(fixtureState.state().reload.pending), [agent.id]);
  third.dispose();
  const fourth = fixtureState.load();
  fixtureState.advance(20_000);
  await fourth.check();
  assert.deepEqual(fixtureState.messages.map(entry => entry.id), [agent.id]);
  fourth.dispose();
});

test('reload resume does nothing when off, leaving the startup schedule alone', async (t) => {
  for (const setting of [{ reloadDelaySeconds: 0 }, { enabled: false }]) await t.test(JSON.stringify(setting), async (t) => {
    const f = reloadFixture(t);
    const state = { hostProcess, resumed: [] };
    f.saveState(state);
    f.add('session-interrupted', [timedTurn(start(), Date.now() - 2_000), timedTurn(interrupted(), Date.now() - 1_000)]);
    Object.assign(f.autoResume, setting);
    const active = f.load();
    f.advance(20_000);
    await active.check();
    active.dispose();
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.state(), state);
    assert.equal(fs.existsSync(f.file('autoresume-result.json')), false);
  });
});

test('reload resume falls back to recent interrupted rounds when a same-process legacy load had no snapshot', async (t) => {
  for (const marker of ['startup state', 'loaded.json']) await t.test(marker, async (t) => {
    const f = reloadFixture(t), now = Date.now();
    const candidate = f.add('session-recent', [timedTurn(start(), now - 2_000), timedTurn(interrupted(), now - 1_000)]);
    const stale = f.add('session-stale', [timedTurn(start(), now - 601_000), timedTurn(interrupted(), now - 600_001)]);
    const open = f.add('session-open', [timedTurn(start(), now - 2_000)]);
    for (const agent of [candidate, stale, open]) f.modified(agent.id, now);
    if (marker === 'startup state') f.saveState({ hostProcess, resumed: [] });
    else f.autoResume.delaySeconds = 0;
    const active = f.load(marker === 'loaded.json' ? { previousLoad: { pid: process.pid, at: now - 3_000 } } : undefined);
    await active.check();
    assert.deepEqual(f.messages, [], 'startup must leave post-start turns to the reload delay');
    f.advance(20_000);
    await active.check();
    assert.deepEqual(f.messages.map(({ id }) => id), [candidate.id]);
    assert.deepEqual(f.reasons(), { [candidate.id]: 'message_submitted', [stale.id]: 'interruption_outside_reload_window',
      [open.id]: 'not_interrupted' });
    active.dispose();
    // Simulate an unload that could not take a snapshot. The previous reply still has no turn/start.
    const updated = f.state();
    delete updated.reload.unloadedAt;
    f.saveState(updated);
    const next = f.load();
    f.advance(20_000);
    await next.check();
    assert.deepEqual(f.messages.map(({ id }) => id), [candidate.id]);
    assert.equal(f.reasons()[candidate.id], 'already_resumed');
    next.dispose();
  });
});

test('auto resume: a goal the user stopped is not rearmed; a cut-off turn after the stop is continued by message', async (t) => {
  const f = fixture(t, 'autoresume');
  const userStop = { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } };
  const goalResumed = { type: 'goal/change', data: { operation: 'resume' } };
  for (const [name, history] of [['cut-off', [start(), userStop, start()]], ['finished', [start(), userStop, start(), end()]],
    ['resumed-by-user', [start(), userStop, goalResumed, start(), end()]]]) {
    f.goalViews.set(f.add(`session-${name}`, history), goal({ phase: 'active' }));
  }
  const result = await processAutoResume(f);
  assert.deepEqual(result.sessions.map(({ basis, ...entry }) => entry), [row('session-cut-off', 'message_submitted', 'message'),
    row('session-finished', 'not_interrupted'), row('session-resumed-by-user', 'goal_resumed', 'goal')]);
  assert.deepEqual(result.sessions.map(entry => entry.basis.goalStoppedByUser ?? false), [true, true, false]);
  assert.deepEqual(f.messages.map(({ id }) => id), ['session-cut-off']);
  assert.deepEqual(f.resumes, [{ agent: f.agents.get('session-resumed-by-user'), value: { id: 'goal-1', revision: 7 } }]);
});


test('auto wake: pre-stop notifications stay in inbox after a human question, while a newly dispatched job wakes', async t => {
  const { createHistoryTracker } = await import('./handover.mjs');
  const tracker = createHistoryTracker({ threshold: () => 0 });
  const allowed = (agent, message) => {
    const id = /^background job (\S+)/.exec(message.content[0].text)[1];
    const job = f.services.jobs.list().find(job => job.id === id);
    return tracker.allowsAutomatic(agent, job?.startedAt);
  };
  const f = autoWakeFixture(t, true, undefined, allowed);
  f.event({ type: 'turn/end', time: 2000, data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } });
  f.event({ type: 'user/message', time: 3000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '现在怎么样' }] } });
  const old = f.notice({ job: { startedAt: 1000 } });
  f.endTurn();
  f.tick(6000);
  assert.deepEqual(f.wakes, []);
  assert.deepEqual(f.inbox.nextStep, [old]);
  f.notice({ job: { startedAt: 4000 } });
  f.endTurn();
  f.tick(1000);
  assert.equal(f.wakes.length, 1);
  // Another user stop after scheduling must cancel the wake at fire time as well.
  f.endTurn();
  f.event({ type: 'turn/end', time: 5000, data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } });
  f.tick(6000);
  assert.equal(f.wakes.length, 1);
});

// Delivery integrity regressions, scoped to keep the existing fixtures independent.
{
  const { default: test } = await import('node:test');
  const { default: assert } = await import('node:assert/strict');
  const { default: fs } = await import('node:fs');
  const { default: os } = await import('node:os');
  const { default: path } = await import('node:path');
  const { processSendRequest } = await import('./resume.mjs');

  const start = { type: 'turn/start', data: { turn: 2 } };
  const end = { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } };
  const question = { type: 'tool/call', data: { turn: 2, step: 1, callId: 'question-1',
    name: 'ask_user_question', arguments: '{"questions":[{"id":"choice","question":"Which option?"}]}' } };
  const answer = { type: 'tool/result', data: { turn: 2, step: 1,
    message: { toolCallId: 'question-1', role: 'tool', content: [{ type: 'text', text: '{"answers":[]}' }] } } };

  function fixture(t, { status = 'idle', events = [start, end], liveEvents = events, questionView } = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-resume-delivery-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const messages = [];
    const agent = { id: 'session-test', status, session: { log: liveEvents },
      followup(message) { messages.push(message); } };
    const services = {
      sessionController: { async resolveAgent() { return { agent }; } },
      sessionQuery: { async readSession() { return { events, inheritedEventCount: 0 }; } },
      agents: new Map([[agent.id, agent]]),
      ...(questionView === undefined ? {} : { sessionProjections: {
        snapshot(session, keys) {
          assert.equal(session, agent.session);
          assert.deepEqual(keys, ['userQuestions']);
          return { asOfSeq: liveEvents.length - 1, values: { userQuestions: questionView } };
        },
      } }),
    };
    return { agent, messages, async send() {
      fs.writeFileSync(path.join(directory, 'send-request.json'), JSON.stringify({
        sessionId: agent.id, message: 'Next task', whenRunning: 'queue',
      }));
      const result = await processSendRequest({ directory, ctx: { get: key => services[key] } });
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'send-result.json'), 'utf8')), result);
      assert.equal(fs.existsSync(path.join(directory, 'send-request.json')), false);
      return result;
    } };
  }

  test('send delivery: idle submission persists the exact outgoing message ID', async t => {
    const f = fixture(t);
    const result = await f.send();
    assert.equal(result.status, 'sent');
    assert.equal(result.reason, 'message_submitted');
    assert.equal(result.delivery_state, 'submitted');
    assert.equal(result.message_id, f.messages[0].id);
    assert.match(result.message_id, /^[0-9a-f-]{36}$/);
    assert.equal(f.messages.length, 1);
  });

  test('send delivery: running submission is queued, never reported as resumed', async t => {
    const f = fixture(t, { status: 'running', events: [start] });
    const result = await f.send();
    assert.equal(result.status, 'sent');
    assert.equal(result.reason, 'message_queued');
    assert.equal(result.delivery_state, 'queued');
    assert.equal(result.message_id, f.messages[0].id);
  });

  test('send delivery: outstanding ask_user_question reports waiting for the user', async t => {
    const f = fixture(t, { status: 'running', events: [start, question] });
    const result = await f.send();
    assert.equal(result.reason, 'message_queued');
    assert.equal(result.waiting, 'user_question');
    assert.equal(result.status, 'sent');
    assert.equal(result.delivery_state, 'queued');
    assert.equal(result.message_id, f.messages[0].id);
    assert.equal(f.messages[0].source.kind, 'user');
    assert.equal(f.messages[0].source.via, 'codex-conductor');
  });

  test('send delivery: current live log overrides a stale unanswered history snapshot', async t => {
    const f = fixture(t, { status: 'running', events: [start, question], liveEvents: [start, question, answer] });
    const result = await f.send();
    assert.equal(result.reason, 'message_queued');
    assert.equal(result.delivery_state, 'queued');
  });

  test('send delivery: current live log detects a question absent from the history snapshot', async t => {
    const f = fixture(t, { status: 'running', events: [start], liveEvents: [start, question] });
    const result = await f.send();
    assert.equal(result.reason, 'message_queued');
    assert.equal(result.waiting, 'user_question');
  });

  test('send delivery: earlier turns and other tools do not imply a pending user question', async t => {
    for (const events of [[start, question, end, start],
      [start, { ...question, data: { ...question.data, name: 'another_tool' } }]]) {
      const f = fixture(t, { status: 'running', events });
      const result = await f.send();
      assert.equal(result.reason, 'message_queued');
      assert.equal(result.delivery_state, 'queued');
    }
  });

  test('send delivery: failed submission publishes no successful delivery ID or state', async t => {
    const f = fixture(t);
    f.agent.followup = () => { throw new Error('private host failure'); };
    const result = await f.send();
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'error');
    assert.equal(Object.hasOwn(result, 'message_id'), false);
    assert.equal(Object.hasOwn(result, 'delivery_state'), false);
    assert.equal(JSON.stringify(result).includes('private host failure'), false);
  });

  test('send waiting: ordinary unanswered question retains the queue reason and adds a separate waiting flag', async t => {
    const f = fixture(t, { status: 'running', events: [start, question],
      questionView: { active: [], settled: [] } });
    const result = await f.send();
    assert.equal(result.reason, 'message_queued');
    assert.equal(result.waiting, 'user_question');
    assert.equal(result.status, 'sent');
    assert.equal(result.delivery_state, 'queued');
    assert.equal(result.message_id, f.messages[0].id);
  });

  for (const status of ['running', 'idle']) {
    test(`send waiting: continued question remains answerable across turn boundaries while ${status}`, async t => {
      const pending = { type: 'tool/result', data: { turn: 2, step: 1,
        message: { toolCallId: 'question-1', role: 'tool', content: [{ type: 'text', text: '{"pending":true,"callId":"question-1"}' }] } } };
      const f = fixture(t, { status, events: [start, question, pending, end, start], questionView: {
        active: [{ callId: 'question-1', questions: [{ id: 'choice', question: 'Which option?' }], state: 'continued' }],
        settled: [],
      } });
      const result = await f.send();
      assert.equal(result.waiting, 'user_question');
      assert.equal(result.status, 'sent');
      assert.equal(result.reason, status === 'running' ? 'message_queued' : 'message_submitted');
      assert.equal(result.delivery_state, status === 'running' ? 'queued' : 'submitted');
      assert.equal(result.message_id, f.messages[0].id);
    });
  }

  test('send waiting: native open question is recognized even without its call in the local log', async t => {
    const f = fixture(t, { status: 'running', events: [start], questionView: {
      active: [{ callId: 'question-1', questions: [{ id: 'choice', question: 'Which option?' }], state: 'open' }],
      settled: [],
    } });
    const result = await f.send();
    assert.equal(result.waiting, 'user_question');
    assert.equal(result.reason, 'message_queued');
  });

  test('send waiting: admitted answer clears waiting and ordinary tool results never create it', async t => {
    for (const events of [[start, question, answer], [start]]) {
      const f = fixture(t, { status: 'running', events, questionView: {
        active: [], settled: [{ callId: 'question-1', answers: [] }],
      } });
      const result = await f.send();
      assert.equal(result.reason, 'message_queued');
      assert.equal(Object.hasOwn(result, 'waiting'), false);
    }
  });
}

// --- Restart queued-message ordering tests (narrowed FP1 + FP2 + invariants) ---
{
  const userMsg = (id, text = `queued-${id}`, extraSource = {}) => ({
    id, role: 'user', content: [{ type: 'text', text }],
    source: { kind: 'user', rpcId: `rpc-${id}`, ...extraSource },
  });
  const noticeMsg = (id, jobId = 'codex-1') => ({
    id, role: 'user', content: [{ type: 'text', text: `background job ${jobId} finished` }],
    source: { kind: 'tool-jobs', form: 'notice', summary: `codex ${jobId}` },
  });
  const goalMsg = (id, goalId = 'goal-1', revision = 1, round = 1) => ({
    id, role: 'user', content: [{ type: 'text', text: `goal round ${round}` }],
    source: { kind: 'goal', goalId, revision, round },
  });
  const spliced = (target, startIdx, removedCount, inserted, outcome, time = Date.now()) => ({
    type: 'agent/inbox/spliced',
    time,
    data: { target, start: startIdx, ...(removedCount ? { removedCount } : {}), inserted, ...(outcome ? { outcome } : {}) },
  });

  function makeLiveInboxAgent(bus, id, log, initialNextTurn = [], { autoClaimOnWake = true } = {}) {
    const nextTurn = [...initialNextTurn];
    const nextStep = [];
    const claimedTurns = [];
    const inboxMutations = [];
    const agent = {
      id,
      status: 'idle',
      session: { id, log },
      claimedTurns,
      inboxMutations,
      inbox: {
        get nextTurn() { return nextTurn; },
        get nextStep() { return nextStep; },
        get hasPending() { return nextTurn.length > 0 || nextStep.length > 0; },
        splice(target, startIdx, deleteCount, inserted) {
          const list = target === 'next-turn' ? nextTurn : nextStep;
          const actualStart = Math.max(0, Math.min(startIdx, list.length));
          const actualDelete = Math.max(0, Math.min(deleteCount, list.length - actualStart));
          const removed = list.splice(actualStart, actualDelete, ...inserted);
          inboxMutations.push({ op: 'splice', target, start: actualStart, removed: removed.map(m => m.id), inserted: inserted.map(m => m.id) });
          const outcome = actualDelete > 0 ? 'canceled' : undefined;
          log.push(spliced(target, actualStart, actualDelete, inserted, outcome));
          for (const msg of removed) bus.emit('agent/inbox/discarded', { agent, message: msg });
          for (const msg of inserted) bus.emit('agent/inbox/inserted', { agent, message: msg });
          return removed;
        },
        remove(messageId) {
          inboxMutations.push({ op: 'remove', id: messageId });
          for (const [target, list] of [['next-turn', nextTurn], ['next-step', nextStep]]) {
            const idx = list.findIndex(m => m.id === messageId);
            if (idx >= 0) {
              this.splice(target, idx, 1, []);
              return true;
            }
          }
          return false;
        },
        clear() {
          inboxMutations.push({ op: 'clear' });
          this.splice('next-step', 0, nextStep.length, []);
          this.splice('next-turn', 0, nextTurn.length, []);
        },
        append(target, message) {
          inboxMutations.push({ op: 'append', target, id: message.id });
          this.splice(target, Infinity, 0, [message]);
        },
        prepend(target, message) {
          inboxMutations.push({ op: 'prepend', target, id: message.id });
          this.splice(target, 0, 0, [message]);
        },
      },
      wakeDriver() {
        if (!autoClaimOnWake || this.status === 'running') return;
        this.status = 'running';
        const turnNum = (log.findLast(e => typeof e.data?.turn === 'number')?.data.turn ?? 0) + 1;
        log.push({ type: 'turn/start', time: Date.now(), data: { turn: turnNum } });
        const claimed = [];
        if (nextStep.length) claimed.push(...nextStep.splice(0, nextStep.length));
        if (nextTurn.length) {
          const first = nextTurn.shift();
          log.push(spliced('next-turn', 0, 1, []));
          claimed.push(first);
        }
        claimedTurns.push({ turn: turnNum, claimed });
      },
      followup(message) {
        const startIdx = nextTurn.length;
        nextTurn.push(message);
        log.push(spliced('next-turn', startIdx, 0, [message]));
        bus.emit('agent/inbox/inserted', { agent, message });
        this.wakeDriver();
      },
    };
    return agent;
  }

  test('restart-queue FP1: processAutoResume puts continuation ahead of pre-restart queued user messages (including non-conductor via)', async t => {
    const f = fixture(t, 'autoresume');
    const now = Date.now() - 60_000;
    const u1 = userMsg('u1', 'mobile gateway message', { via: 'mobile-gateway' });
    const u2 = userMsg('u2', 'second queued');
    const log = [
      { type: 'turn/start', time: now, data: { turn: 10 } },
      spliced('next-turn', 0, 0, [u1], undefined, now + 100),
      spliced('next-turn', 1, 0, [u2], undefined, now + 200),
      { type: 'turn/end', time: now + 500, data: { turn: 10, reason: { kind: 'interrupted' } } },
    ];
    const agent = makeLiveInboxAgent(f.bus, 'session-q1', log, [u1, u2]);
    f.agents.set('session-q1', agent);
    f.rawEvents.set('session-q1', log.slice(0, 3));
    f.events.set('session-q1', log);
    fs.writeFileSync(f.file('session-q1.artifact'), '');
    f.headers.set('session-q1', { id: 'session-q1', createdAt: now });

    const res = await processAutoResume({ ctx: f.ctx, directory: f.directory, autoResume: f.autoResume });
    assert.equal(res.sessions.find(s => s.sessionId === 'session-q1')?.status, 'resumed');
    assert.equal(agent.claimedTurns.length, 1);
    assert.equal(agent.claimedTurns[0].claimed[0].source?.via, 'codex-conductor-auto-resume');
    assert.deepEqual(agent.inbox.nextTurn.map(m => m.id), ['u1', 'u2']);
  });

  test('restart-queue FP1: processResumeRequest and processReloadResume prioritize continuation ahead of queued user messages', async t => {
    // 1. resume-request
    {
      const f = fixture(t, 'resume');
      const u1 = userMsg('u1');
      const u2 = userMsg('u2');
      const log = [
        { type: 'turn/start', time: 1000, data: { turn: 5 } },
        spliced('next-turn', 0, 0, [u1], undefined, 1100),
        spliced('next-turn', 1, 0, [u2], undefined, 1200),
        { type: 'turn/end', time: 1500, data: { turn: 5, reason: { kind: 'interrupted' } } },
      ];
      const agent = makeLiveInboxAgent(f.bus, 'session-rq', log, [u1, u2]);
      f.agents.set('session-rq', agent);
      f.events.set('session-rq', log);
      f.write({ sessions: ['session-rq'], message: '继续' });
      const res = await processResumeRequest({ ctx: f.ctx, directory: f.directory });
      assert.equal(res.sessions[0].status, 'resumed');
      assert.equal(agent.claimedTurns[0].claimed[0].source?.via, 'codex-conductor');
      assert.deepEqual(agent.inbox.nextTurn.map(m => m.id), ['u1', 'u2']);
    }

    // 2. reload resume via registerResumeRequests
    {
      const f = fixture(t, 'autoresume');
      const now = Date.now();
      const u1 = userMsg('u-rel-1');
      const u2 = userMsg('u-rel-2');
      const log = [
        { type: 'turn/start', time: now - 500, data: { turn: 7 } },
        spliced('next-turn', 0, 0, [u1], undefined, now - 400),
        spliced('next-turn', 1, 0, [u2], undefined, now - 300),
        { type: 'turn/end', time: now - 100, data: { turn: 7, reason: { kind: 'interrupted' } } },
      ];
      const agent = makeLiveInboxAgent(f.bus, 'session-rel', log, [u1, u2]);
      f.agents.set('session-rel', agent);
      f.rawEvents.set('session-rel', log);
      f.events.set('session-rel', log);
      fs.writeFileSync(f.file('autoresume-state.json'), JSON.stringify({
        hostProcess,
        resumed: [],
        reload: { hostProcess, unloadedAt: now - 50, pending: { 'session-rel': { at: now - 50, turn: 7 } }, submitted: {} },
      }));
      registerResumeRequests({
        ctx: f.ctx, directory: f.directory,
        autoResume: { ...f.autoResume, delaySeconds: 600, reloadDelaySeconds: 0.01 },
      });
      for (const cb of f.readyCallbacks) cb();
      await new Promise(r => setTimeout(r, 80));
      assert.equal(agent.claimedTurns.length, 1);
      assert.equal(agent.claimedTurns[0].claimed[0].source?.via, 'codex-conductor-auto-resume');
      assert.deepEqual(agent.inbox.nextTurn.map(m => m.id), ['u-rel-1', 'u-rel-2']);
    }
  });

  test('restart-queue FP1: processSendRequest never jumps ahead of queued user messages (business messages keep queue order)', async t => {
    // 1. Even on an interrupted idle session, send-request appends to tail (does not reorder)
    {
      const f = fixture(t, 'send');
      const u1 = userMsg('u1', 'first queued');
      const u2 = userMsg('u2', 'second queued');
      const log = [
        { type: 'turn/start', time: 1000, data: { turn: 5 } },
        spliced('next-turn', 0, 0, [u1], undefined, 1100),
        spliced('next-turn', 1, 0, [u2], undefined, 1200),
        { type: 'turn/end', time: 1500, data: { turn: 5, reason: { kind: 'interrupted' } } },
      ];
      const agent = makeLiveInboxAgent(f.bus, 'session-send-biz', log, [u1, u2]);
      f.agents.set('session-send-biz', agent);
      f.events.set('session-send-biz', log);
      f.write({ sessionId: 'session-send-biz', message: '新的业务指令' });
      const res = await processSendRequest({ ctx: f.ctx, directory: f.directory });
      assert.equal(res.status, 'sent');
      assert.equal(agent.claimedTurns[0].claimed[0].id, 'u1', 'send-request must not jump ahead of queued user messages');
      assert.deepEqual(agent.inbox.nextTurn.map(m => m.id), ['u2', res.message_id]);
    }

    // 2. Normal send-request with whenRunning: queue while running appends to tail
    {
      const f = fixture(t, 'send');
      const u1 = userMsg('u1');
      const log = [
        { type: 'turn/start', time: 1000, data: { turn: 5 } },
        spliced('next-turn', 0, 0, [u1], undefined, 1100),
      ];
      const agent = makeLiveInboxAgent(f.bus, 'session-normal', log, [u1]);
      agent.status = 'running';
      f.agents.set('session-normal', agent);
      f.events.set('session-normal', log);
      f.write({ sessionId: 'session-normal', message: 'follow-up', whenRunning: 'queue' });
      const res = await processSendRequest({ ctx: f.ctx, directory: f.directory });
      assert.equal(res.status, 'sent');
      assert.equal(res.reason, 'message_queued');
      assert.deepEqual(agent.inbox.nextTurn.map(m => m.id), ['u1', res.message_id]);
    }
  });

  test('restart-queue FP2: tool-jobs notice moves ahead of pre-restart queued user messages (including non-conductor via) and attaches continuation once', async t => {
    assert.equal(typeof resumeMod.createRestartQueueGuard, 'function', 'createRestartQueueGuard must be exported');
    const bus = new EventEmitter();
    const ctx = {
      on: (ev, fn) => { bus.on(ev, fn); return () => bus.off(ev, fn); },
      effect: () => {},
    };
    const guard = resumeMod.createRestartQueueGuard({
      continuationMessage: 'Harness 已重启，接着上次中断的地方继续。',
    });
    guard.attachLive(ctx);

    const uBridge = userMsg('u-bridge', 'from mobile gateway', { via: 'mobile-gateway' });
    const uPlain = userMsg('u-plain', 'plain web queued');
    const log = [
      { type: 'turn/start', time: 1000, data: { turn: 67 } },
      spliced('next-turn', 0, 0, [uBridge], undefined, 1100),
      spliced('next-turn', 1, 0, [uPlain], undefined, 1200),
      { type: 'turn/end', time: 1500, data: { turn: 67, reason: { kind: 'interrupted' } } },
    ];
    const agent = makeLiveInboxAgent(bus, 'session-559f', log, [uBridge, uPlain]);
    const n1 = noticeMsg('n1', 'codex-job-1');
    agent.followup(n1);

    // n1 must have moved ahead of [uBridge, uPlain] BEFORE wakeDriver claimed next-turn[0]
    assert.equal(agent.claimedTurns.length, 1);
    assert.equal(agent.claimedTurns[0].claimed[0].id, 'n1');
    assert.deepEqual(agent.inbox.nextTurn.map(m => m.id), ['u-bridge', 'u-plain']);

    // pre-step on step 1 with only tool-jobs notice prepends continuation prompt
    const decision = await guard.onPreStep(
      { agent, turn: 68, step: 1, messages: [n1] },
      async () => ({ kind: 'enter', messages: [n1] }),
    );
    assert.equal(decision.kind, 'enter');
    assert.equal(decision.messages.length, 2);
    assert.equal(decision.messages[0].source?.via, 'codex-conductor-auto-resume');
    assert.equal(decision.messages[1].id, 'n1');
  });

  test('restart-queue FP2: no double continuation when step 1 already has any continuation message (including via=codex-conductor)', async t => {
    assert.equal(typeof resumeMod.createRestartQueueGuard, 'function', 'createRestartQueueGuard must be exported');
    const bus = new EventEmitter();
    const guard = resumeMod.createRestartQueueGuard({
      continuationMessage: 'Harness 已重启，接着上次中断的地方继续。',
    });
    const u1 = userMsg('u1');
    const log = [
      { type: 'turn/start', time: 1000, data: { turn: 10 } },
      spliced('next-turn', 0, 0, [u1], undefined, 1100),
      { type: 'turn/end', time: 1500, data: { turn: 10, reason: { kind: 'interrupted' } } },
      { type: 'turn/start', time: 2000, data: { turn: 11 } },
    ];
    const agent = makeLiveInboxAgent(bus, 'session-nodup', log, [u1], { autoClaimOnWake: false });
    const n1 = noticeMsg('n1');
    const existingContinuations = [
      { id: 'c-conductor', role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'user', via: 'codex-conductor' } },
      { id: 'c-auto', role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'user', via: 'codex-conductor-auto-resume' } },
      { id: 'c-plugin', role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'plugin:dsh-client-auto-continue' } },
      goalMsg('c-goal'),
    ];
    for (const cont of existingContinuations) {
      const dec = await guard.onPreStep(
        { agent, turn: 11, step: 1, messages: [cont, n1] },
        async () => ({ kind: 'enter', messages: [cont, n1] }),
      );
      assert.deepEqual(dec.messages.map(m => m.id), [cont.id, 'n1'], `must not prepend duplicate continuation for ${cont.id}`);
    }
  });

  test('restart-queue FP2: multiple tool-jobs notices keep arrival order ahead of queued user messages; user-stopped and normal sessions untouched', async t => {
    assert.equal(typeof resumeMod.createRestartQueueGuard, 'function', 'createRestartQueueGuard must be exported');
    const bus = new EventEmitter();
    const ctx = {
      on: (ev, fn) => { bus.on(ev, fn); return () => bus.off(ev, fn); },
      effect: () => {},
    };
    const guard = resumeMod.createRestartQueueGuard({
      continuationMessage: 'Harness 已重启，接着上次中断的地方继续。',
    });
    guard.attachLive(ctx);

    // 1. Multiple notices arriving while idle/maintenance keep arrival order ahead of queued user messages
    const u1 = userMsg('u1');
    const u2 = userMsg('u2');
    const log = [
      { type: 'turn/start', time: 1000, data: { turn: 3 } },
      spliced('next-turn', 0, 0, [u1], undefined, 1100),
      spliced('next-turn', 1, 0, [u2], undefined, 1200),
      { type: 'turn/end', time: 1500, data: { turn: 3, reason: { kind: 'interrupted' } } },
    ];
    const agent = makeLiveInboxAgent(bus, 'session-multi-n', log, [u1, u2], { autoClaimOnWake: false });
    agent.followup(noticeMsg('n1', 'codex-1'));
    agent.followup(noticeMsg('n2', 'codex-2'));
    assert.deepEqual(agent.inbox.nextTurn.map(m => m.id), ['n1', 'n2', 'u1', 'u2']);

    // 2. User-stopped session: tool-jobs notice is NOT reordered
    const uStop = userMsg('u-stop');
    const stopLog = [
      { type: 'turn/start', time: 1000, data: { turn: 3 } },
      spliced('next-turn', 0, 0, [uStop], undefined, 1100),
      { type: 'turn/end', time: 1500, data: { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
    ];
    const aStop = makeLiveInboxAgent(bus, 'session-stopped', stopLog, [uStop], { autoClaimOnWake: false });
    aStop.followup(noticeMsg('n-stop', 'codex-3'));
    assert.deepEqual(aStop.inbox.nextTurn.map(m => m.id), ['u-stop', 'n-stop']);

    // 3. Post-restart fresh user message (queued AFTER interrupted turn/end): notice is NOT reordered ahead of it
    const uFresh = userMsg('u-fresh');
    const freshLog = [
      { type: 'turn/start', time: 1000, data: { turn: 82 } },
      { type: 'turn/end', time: 1500, data: { turn: 82, reason: { kind: 'interrupted' } } },
      { type: 'session/end-seed', time: 2000, data: {} },
      spliced('next-turn', 0, 0, [uFresh], undefined, 2500),
    ];
    const aFresh = makeLiveInboxAgent(bus, 'session-fresh', freshLog, [uFresh], { autoClaimOnWake: false });
    aFresh.followup(noticeMsg('n-fresh', 'codex-4'));
    assert.deepEqual(aFresh.inbox.nextTurn.map(m => m.id), ['u-fresh', 'n-fresh']);
  });

  test('restart-queue invariant: plugin never removes/clears/prepends any user message and never strips user messages from decision.messages', async t => {
    assert.equal(typeof resumeMod.createRestartQueueGuard, 'function', 'createRestartQueueGuard must be exported');
    const f = fixture(t, 'resume');
    const guard = resumeMod.createRestartQueueGuard({
      continuationMessage: 'Harness 已重启，接着上次中断的地方继续。',
    });
    const ctxWithDispose = {
      ...f.ctx,
      on: (ev, fn) => { f.bus.on(ev, fn); return () => f.bus.off(ev, fn); },
    };
    guard.attachLive(ctxWithDispose);

    const u1 = userMsg('u-inv-1', 'user one');
    const u2 = userMsg('u-inv-2', 'user two', { via: 'mobile-gateway' });
    const userIds = new Set([u1.id, u2.id]);
    const log = [
      { type: 'turn/start', time: 1000, data: { turn: 20 } },
      spliced('next-turn', 0, 0, [u1], undefined, 1100),
      spliced('next-turn', 1, 0, [u2], undefined, 1200),
      { type: 'turn/end', time: 1500, data: { turn: 20, reason: { kind: 'interrupted' } } },
    ];
    const agent = makeLiveInboxAgent(f.bus, 'session-inv', log, [u1, u2], { autoClaimOnWake: false });
    f.agents.set('session-inv', agent);
    f.events.set('session-inv', log);

    // Trigger FP2 (tool-jobs notice) and FP1 (resume-request)
    agent.followup(noticeMsg('n-inv', 'codex-inv'));
    f.write({ sessions: ['session-inv'], message: '继续' });
    await processResumeRequest({ ctx: ctxWithDispose, directory: f.directory });

    // Trigger onPreStep with a user message directly in step.messages: must pass through untouched!
    log.push({ type: 'turn/start', time: 2000, data: { turn: 21 } });
    const dec = await guard.onPreStep(
      { agent, turn: 21, step: 1, messages: [u1] },
      async () => ({ kind: 'enter', messages: [u1] }),
    );
    assert.deepEqual(dec.messages.map(m => m.id), ['u-inv-1'], 'user message must never be stripped from decision.messages');

    // Verify NO inbox mutation ever removed, cleared, or prepended a user message ID
    for (const mut of agent.inboxMutations) {
      assert.notEqual(mut.op, 'clear', 'must never call inbox.clear()');
      if (mut.op === 'remove' || mut.op === 'prepend') {
        assert.equal(userIds.has(mut.id), false, `must never ${mut.op} user message ${mut.id}`);
      }
      if (mut.op === 'splice') {
        for (const id of [...mut.removed, ...mut.inserted]) {
          assert.equal(userIds.has(id), false, `must never splice user message ${id}`);
        }
      }
    }
    // Verify no deferred-queued-messages.json file is created
    assert.equal(fs.existsSync(path.join(f.directory, 'deferred-queued-messages.json')), false);
  });

  test('restart-queue goal safety: reordering tool-jobs notice or conductor continuation never cancels or pauses a goal round attempt', async t => {
    assert.equal(typeof resumeMod.createRestartQueueGuard, 'function', 'createRestartQueueGuard must be exported');
    const f = fixture(t, 'resume');
    const ctxWithDispose = {
      ...f.ctx,
      on: (ev, fn) => { f.bus.on(ev, fn); return () => f.bus.off(ev, fn); },
    };
    const guard = resumeMod.createRestartQueueGuard({
      continuationMessage: 'Harness 已重启，接着上次中断的地方继续。',
    });
    guard.attachLive(ctxWithDispose);

    // Simulate dsh-goal-round-driver's exact attempt cancellation & pause observer
    const g1 = goalMsg('g-round-1', 'goal-42', 3, 1);
    const attempt = { goalId: 'goal-42', revision: 3, round: 1, messageId: g1.id, phase: 'queued', cancelled: false };
    let goalPaused = false;
    f.bus.on('agent/inbox/discarded', ({ message }) => {
      if (message?.source?.kind === 'goal' && message.source.goalId === attempt.goalId &&
          message.source.revision === attempt.revision && message.source.round === attempt.round) {
        attempt.cancelled = true;
      }
    });
    const checkGoalIdle = () => {
      if (attempt.cancelled) goalPaused = true;
    };

    const u1 = userMsg('u-g1');
    const log = [
      { type: 'turn/start', time: 1000, data: { turn: 9 } },
      spliced('next-turn', 0, 0, [u1], undefined, 1100),
      { type: 'turn/end', time: 1500, data: { turn: 9, reason: { kind: 'interrupted' } } },
    ];
    // Case A: goal round is already at head [g1, u1], tool-jobs notice arrives at tail
    const agent = makeLiveInboxAgent(f.bus, 'session-goal-safe', log, [g1, u1], { autoClaimOnWake: false });
    f.agents.set('session-goal-safe', agent);
    f.events.set('session-goal-safe', log);

    const n1 = noticeMsg('n-g1', 'codex-g1');
    agent.followup(n1);
    // g1 stays at index 0, n1 moves ahead of u1 -> [g1, n1, u1]
    assert.deepEqual(agent.inbox.nextTurn.map(m => m.id), ['g-round-1', 'n-g1', 'u-g1']);

    // Case B: resume-request arrives while [g1, n1, u1] are in nextTurn (no disarmed goal service entry so it uses followup)
    f.write({ sessions: ['session-goal-safe'], message: '继续' });
    const res = await processResumeRequest({ ctx: ctxWithDispose, directory: f.directory });
    assert.equal(res.sessions[0].status, 'resumed');
    // g1 MUST remain at index 0 and MUST NOT be discarded or cancelled
    assert.equal(agent.inbox.nextTurn[0].id, 'g-round-1');
    assert.ok(agent.inbox.nextTurn.findIndex(m => m.source?.via === 'codex-conductor') < agent.inbox.nextTurn.findIndex(m => m.id === 'u-g1'));

    checkGoalIdle();
    assert.equal(attempt.cancelled, false, 'goal round attempt must never be marked cancelled');
    assert.equal(goalPaused, false, 'goal must never be paused');
  });

  test('restart-queue attachLive: re-attaching after dispose keeps listener active across dependency reload', async t => {
    assert.equal(typeof resumeMod.createRestartQueueGuard, 'function', 'createRestartQueueGuard must be exported');
    const bus1 = new EventEmitter();
    const bus2 = new EventEmitter();
    const makeCtx = (bus) => ({
      on: (ev, fn) => { bus.on(ev, fn); return () => bus.off(ev, fn); },
      effect: () => {},
    });
    const guard = resumeMod.createRestartQueueGuard({
      continuationMessage: 'Harness 已重启，接着上次中断的地方继续。',
    });

    const dispose1 = guard.attachLive(makeCtx(bus1));
    dispose1();
    // Re-attach on a fresh context (simulating ctx.inject service reload)
    const dispose2 = guard.attachLive(makeCtx(bus2));
    t.after(() => dispose2());

    // Old bus1 must no longer reorder
    const uOld = userMsg('u-old');
    const logOld = [
      { type: 'turn/start', time: 1000, data: { turn: 1 } },
      spliced('next-turn', 0, 0, [uOld], undefined, 1100),
      { type: 'turn/end', time: 1500, data: { turn: 1, reason: { kind: 'interrupted' } } },
    ];
    const aOld = makeLiveInboxAgent(bus1, 'session-old-bus', logOld, [uOld], { autoClaimOnWake: false });
    aOld.followup(noticeMsg('n-old'));
    assert.deepEqual(aOld.inbox.nextTurn.map(m => m.id), ['u-old', 'n-old']);

    // New bus2 MUST actively reorder tool-jobs notice ahead of queued user message!
    const uNew = userMsg('u-new');
    const logNew = [
      { type: 'turn/start', time: 1000, data: { turn: 1 } },
      spliced('next-turn', 0, 0, [uNew], undefined, 1100),
      { type: 'turn/end', time: 1500, data: { turn: 1, reason: { kind: 'interrupted' } } },
    ];
    const aNew = makeLiveInboxAgent(bus2, 'session-new-bus', logNew, [uNew], { autoClaimOnWake: false });
    aNew.followup(noticeMsg('n-new'));
    assert.deepEqual(aNew.inbox.nextTurn.map(m => m.id), ['n-new', 'u-new']);
  });
}
