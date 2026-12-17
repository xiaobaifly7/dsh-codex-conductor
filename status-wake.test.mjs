// node --test --test-timeout=60000 status-wake.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply as applyPlugin } from './index.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createWakeHarness(t, { config = {} } = {}) {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'conductor-status-wake-'));
  const bus = new EventEmitter();
  const tools = {};
  const warnings = [];
  const cancelCalls = [];
  const updateQueueCalls = [];
  const bgReadCalls = [];
  const bgWaiters = new Map(); // bgId -> Set<onSettled>
  const bgJobs = new Map(); // bgId -> record
  const notices = []; // delivered tool-jobs completion notices
  const runnerWaiters = new Map(); // jobId -> [{ resolve, reject }]
  const settledJobs = new Map(); // jobId -> final payload
  const execControllers = [];
  let closed = false;
  let nextRunnerId = 0;
  let nextBgId = 0;

  const makeAgent = (id) => {
    const inbox = {
      nextStep: [],
      nextTurn: [],
      get hasPending() { return this.nextStep.length > 0 || this.nextTurn.length > 0; },
      remove(itemId) {
        for (const list of [this.nextTurn, this.nextStep]) {
          const i = list.findIndex((m) => m.id === itemId);
          if (i >= 0) {
            const [removed] = list.splice(i, 1);
            bus.emit('agent/inbox/discarded', { agent, message: removed });
            return true;
          }
        }
        return false;
      },
    };
    const agent = {
      id,
      status: 'running',
      inbox,
      session: { id, header: { cwd: 'F:\\work\\proj' }, log: [] },
      followup(message) {
        inbox.nextTurn.push(message);
        bus.emit('agent/inbox/inserted', { agent, message });
      },
      steer(message) {
        inbox.nextStep.push(message);
        bus.emit('agent/inbox/inserted', { agent, message });
      },
      inject(message) {
        inbox.nextStep.push(message);
        bus.emit('agent/inbox/inserted', { agent, message });
      },
      wakeDriver() {},
    };
    return agent;
  };

  const agent1 = makeAgent('S1');
  const agent2 = makeAgent('S2');
  const agents = new Map([[agent1.id, agent1], [agent2.id, agent2]]);

  const sessionController = {
    async updateQueue(request) {
      updateQueueCalls.push(request);
      const agent = agents.get(request.sessionId);
      if (!agent) throw new Error('session/not-found');
      const idx = agent.inbox.nextTurn.findIndex((m) => m.id === request.itemId);
      if (idx < 0) throw new Error('session/queue-item-not-found');
      if (request.action.kind === 'steer') {
        const [message] = agent.inbox.nextTurn.splice(idx, 1);
        bus.emit('agent/inbox/discarded', { agent, message });
        agent.steer(message);
      }
      return { accepted: true };
    },
  };

  const jobs = {
    list(owner) {
      return [...bgJobs.values()]
        .filter((j) => owner === undefined || j.owner === owner)
        .map((j) => ({ id: j.id, kind: j.kind, label: j.label, owner: j.owner, status: j.status, progress: j.progress }));
    },
    start(spec) {
      const id = `bg-${++nextBgId}`;
      const record = {
        id,
        kind: spec.kind,
        label: spec.label,
        owner: spec.owner,
        status: 'running',
        progress: undefined,
        result: undefined,
        killed: false,
      };
      bgJobs.set(id, record);
      bgWaiters.set(id, new Set());
      const handle = {
        updateProgress(text) { record.progress = text; },
        append() {},
      };
      const running = spec.run(handle);
      record.running = running;
      const settle = (status, result) => {
        if (record.status !== 'running') return;
        record.status = status;
        record.result = result;
        const waiters = bgWaiters.get(id);
        const awaited = waiters.size > 0;
        for (const fn of [...waiters]) fn();
        // Faithful mirror of dsh-tool-jobs settlement delivery: deliver once iff !awaited and not tearing down.
        if (!awaited && !closed) {
          const ownerAgent = agents.get(record.owner);
          const notice = {
            id: `notice-${id}`,
            role: 'user',
            content: [{ type: 'text', text: `background job ${id} (${record.kind}: ${record.label}) finished [status: ${status}]. Output:\n${result}` }],
            source: { kind: 'tool-jobs', form: 'notice', summary: `${record.label} ${status}` },
          };
          notices.push({ jobId: id, owner: record.owner, notice });
          ownerAgent?.inject(notice);
        }
      };
      Promise.resolve(running.done).then(
        (outcome) => settle(outcome?.status ?? 'completed', outcome?.result ?? ''),
        (error) => settle('failed', String(error)),
      );
      return id;
    },
    wait(id, timeoutMs, caller, signal) {
      const record = bgJobs.get(id);
      if (!record || record.owner !== caller) return Promise.reject(new Error(`job ${id} not found`));
      if (record.status !== 'running') {
        return Promise.resolve({ id: record.id, status: record.status, progress: record.progress });
      }
      if (signal?.aborted) {
        const err = new Error('wait aborted');
        err.name = 'AbortError';
        return Promise.reject(err);
      }
      return new Promise((resolve, reject) => {
        const waiters = bgWaiters.get(id);
        let timer;
        const cleanup = () => {
          clearTimeout(timer);
          waiters.delete(onSettled);
          signal?.removeEventListener('abort', onAbort);
        };
        const onSettled = () => {
          cleanup();
          resolve({ id: record.id, status: record.status, progress: record.progress });
        };
        const onAbort = () => {
          cleanup();
          const err = new Error('wait aborted');
          err.name = 'AbortError';
          reject(err);
        };
        timer = setTimeout(() => {
          cleanup();
          resolve({ id: record.id, status: record.status, progress: record.progress });
        }, timeoutMs);
        timer.unref?.();
        waiters.add(onSettled);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
    read(id, caller) {
      bgReadCalls.push({ id, caller });
      const record = bgJobs.get(id);
      if (!record || record.owner !== caller) throw new Error(`job ${id} not found`);
      return { result: record.result, job: record };
    },
    kill(id) {
      const record = bgJobs.get(id);
      if (record) {
        record.killed = true;
        record.running?.cancel?.();
      }
    },
  };

  const run = (_cfg, argv, options = {}) => {
    if (closed) return Promise.reject(new Error('harness closed'));
    if (argv[0] === 'start') {
      return Promise.resolve({ job_id: `J${++nextRunnerId}`, status: 'running', started_at: Math.floor(Date.now() / 1000) });
    }
    if (argv[0] === 'cancel') {
      cancelCalls.push(argv[1]);
      return Promise.resolve({ job_id: argv[1], status: 'cancelled' });
    }
    if (argv[0] === 'status') {
      const jobId = argv[1];
      if (settledJobs.has(jobId)) return Promise.resolve(settledJobs.get(jobId));
      if (options.signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        return Promise.reject(err);
      }
      return new Promise((resolve, reject) => {
        const entry = { resolve, reject };
        const list = runnerWaiters.get(jobId) ?? [];
        list.push(entry);
        runnerWaiters.set(jobId, list);
        options.signal?.addEventListener('abort', () => {
          const idx = list.indexOf(entry);
          if (idx >= 0) list.splice(idx, 1);
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      });
    }
    return Promise.resolve({ jobs: [], total: 0 });
  };

  const ctx = {
    tools: { register: (tool) => { tools[tool.name] = tool; }, guard() {} },
    on(event, listener) {
      bus.on(event, listener);
      return () => { bus.off(event, listener); };
    },
    get(name) {
      return { jobs, agents, sessionController }[name];
    },
    logger: {
      warn: (text) => warnings.push(text),
      info() {},
    },
  };

  applyPlugin(ctx, {
    stateDir,
    workspaces: ['F:\\work\\proj'],
    closeoutGuard: false,
    autoVerify: 'off',
    continueFreshAboveTokens: 0,
    ...config,
  }, run);

  const settleRunnerJob = (jobId, value = {}) => {
    const list = runnerWaiters.get(jobId) ?? [];
    runnerWaiters.set(jobId, []);
    const payload = {
      job_id: jobId,
      status: 'completed',
      execution_status: 'completed',
      report_status: 'valid',
      review_status: 'ok',
      duration_s: 5,
      context: { owner: 'S1', acceptance: ['done'] },
      structured: {
        summary: `finished ${jobId}`,
        criteria: [{ index: 1, criterion: 'done', status: 'met', evidence: 'ok' }],
        files_changed: [],
        deviations: [],
        unresolved: [],
        blockers: [],
      },
      ...value,
    };
    settledJobs.set(jobId, payload);
    for (const waiter of list) waiter.resolve(payload);
  };

  const startJob = async (task = 'inspect workspace status for wake test') => {
    const res = await tools.codex_run.execute(
      { task, acceptance: ['done'], write: false, wait_seconds: 0 },
      { agent: agent1 },
    );
    return res.job_id;
  };

  const waitStatus = (args, agent = agent1) => {
    const ac = new AbortController();
    execControllers.push(ac);
    return tools.codex_status.execute(args, { agent, signal: ac.signal });
  };

  t.after(() => {
    closed = true;
    for (const ac of execControllers) ac.abort();
    for (const list of runnerWaiters.values()) {
      for (const waiter of list) waiter.reject(new Error('harness closed'));
    }
    runnerWaiters.clear();
    rmSync(stateDir, { recursive: true, force: true });
  });

  return {
    tools,
    stateDir,
    warnings,
    cancelCalls,
    updateQueueCalls,
    bgReadCalls,
    bgJobs,
    bgWaiters,
    notices,
    agent1,
    agent2,
    startJob,
    waitStatus,
    settleRunnerJob,
    renderStatus: (args, value) => tools.codex_status.output.render(args, value).map((p) => p.text).join('\n'),
  };
}

test('human steer wakes single-job and multi-job codex_status within 3s without cancelling background jobs', async (t) => {
  const h = createWakeHarness(t);
  const j1 = await h.startJob('long running readonly task one');
  const j2 = await h.startJob('long running readonly task two');

  // Single-job wait
  const t0 = Date.now();
  const singleWait = h.waitStatus({ job_id: j1, wait_seconds: 60 });
  singleWait.catch(() => {});
  await delay(50);
  h.agent1.steer({
    id: 'msg-steer-1',
    role: 'user',
    content: [{ type: 'text', text: '先停一下，告诉我进展' }],
    source: { kind: 'user', rpcId: 'rpc-steer-1', principal: { kind: 'owner' } },
  });
  const singleRes = await Promise.race([
    singleWait,
    delay(1500).then(() => { throw new Error('single codex_status did not wake within 1.5s'); }),
  ]);
  const singleElapsed = Date.now() - t0;
  assert.ok(singleElapsed < 3000, `expected <3000ms, got ${singleElapsed}ms`);
  assert.equal(singleRes.status, 'yielded_to_user');
  assert.equal(singleRes.job_id, j1);
  assert.deepEqual(singleRes.job_ids, [j1]);
  const singleText = h.renderStatus({ job_id: j1, wait_seconds: 60 }, singleRes);
  assert.ok(
    singleText.includes(`用户发来新消息，先回应用户；以下任务仍在后台运行，不要取消或重派，回应后再用 codex_status 续等：${j1}`),
    `unexpected receipt: ${singleText}`,
  );
  assert.deepEqual(h.cancelCalls, []);
  assert.deepEqual(h.bgReadCalls, []);
  assert.equal([...h.bgJobs.values()].every((j) => j.status === 'running' && !j.killed), true);

  // Clear consumed steer message before testing multi-job wait
  h.agent1.inbox.nextStep.length = 0;

  // Multi-job wait
  const t1 = Date.now();
  const multiWait = h.waitStatus({ job_id: j1, job_ids: [j2], wait_seconds: 60 });
  multiWait.catch(() => {});
  await delay(50);
  h.agent1.steer({
    id: 'msg-steer-2',
    role: 'user',
    content: [{ type: 'text', text: '再问个问题' }],
    source: { kind: 'user' },
  });
  const multiRes = await Promise.race([
    multiWait,
    delay(1500).then(() => { throw new Error('multi codex_status did not wake within 1.5s'); }),
  ]);
  const multiElapsed = Date.now() - t1;
  assert.ok(multiElapsed < 3000, `expected <3000ms, got ${multiElapsed}ms`);
  assert.equal(multiRes.status, 'yielded_to_user');
  assert.deepEqual(multiRes.job_ids, [j1, j2]);
  const multiText = h.renderStatus({ job_id: j1, job_ids: [j2], wait_seconds: 60 }, multiRes);
  assert.ok(
    multiText.includes(`用户发来新消息，先回应用户；以下任务仍在后台运行，不要取消或重派，回应后再用 codex_status 续等：${j1}、${j2}`),
    `unexpected multi receipt: ${multiText}`,
  );
  assert.deepEqual(h.cancelCalls, []);
  assert.deepEqual(h.bgReadCalls, []);
});

test('queued next-turn human message is promoted to steer via sessionController.updateQueue before returning', async (t) => {
  const h = createWakeHarness(t);
  const j1 = await h.startJob('long running readonly task queue');

  const waitPromise = h.waitStatus({ job_id: j1, wait_seconds: 60 });
  waitPromise.catch(() => {});
  await delay(50);
  h.agent1.followup({
    id: 'msg-queue-1',
    role: 'user',
    content: [{ type: 'text', text: '普通 Enter 排队消息' }],
    source: { kind: 'user', rpcId: 'rpc-queue-1', clientTimeZone: 'Asia/Shanghai', principal: { kind: 'owner' } },
  });
  const res = await Promise.race([
    waitPromise,
    delay(1500).then(() => { throw new Error('codex_status did not wake on queued message within 1.5s'); }),
  ]);

  assert.equal(res.status, 'yielded_to_user');
  assert.deepEqual(res.job_ids, [j1]);
  assert.deepEqual(h.updateQueueCalls, [
    { sessionId: 'S1', itemId: 'msg-queue-1', action: { kind: 'steer' } },
  ]);
  assert.equal(h.agent1.inbox.nextTurn.length, 0);
  assert.equal(h.agent1.inbox.nextStep.some((m) => m.id === 'msg-queue-1'), true);
  assert.deepEqual(h.cancelCalls, []);
});

test('statusWake="steer" ignores queued next-turn messages and wakes only on steer', async (t) => {
  const h = createWakeHarness(t, { config: { statusWake: 'steer' } });
  const loaded = JSON.parse(readFileSync(path.join(h.stateDir, 'loaded.json'), 'utf8'));
  assert.equal(loaded.statusWake, 'steer');
  assert.equal(h.warnings.some((w) => w.includes('statusWake')), false);

  const j1 = await h.startJob('long running readonly task steer-only');
  let settled = false;
  const waitPromise = h.waitStatus({ job_id: j1, wait_seconds: 60 })
    .then((res) => { settled = true; return res; });
  waitPromise.catch(() => {});
  await delay(40);

  // Queued next-turn message must NOT wake or call updateQueue
  h.agent1.followup({
    id: 'msg-queue-ignored',
    role: 'user',
    content: [{ type: 'text', text: '排队等本轮结束再看' }],
    source: { kind: 'user', rpcId: 'rpc-q-2' },
  });
  await delay(180);
  assert.equal(settled, false, 'queued message must not wake when statusWake="steer"');
  assert.deepEqual(h.updateQueueCalls, []);

  // Steer message MUST wake
  h.agent1.steer({
    id: 'msg-steer-accepted',
    role: 'user',
    content: [{ type: 'text', text: '现在插话' }],
    source: { kind: 'user', rpcId: 'rpc-s-2' },
  });
  const res = await Promise.race([
    waitPromise,
    delay(1500).then(() => { throw new Error('codex_status did not wake on steer under statusWake="steer"'); }),
  ]);
  assert.equal(res.status, 'yielded_to_user');
  assert.deepEqual(h.updateQueueCalls, []);
});

test('statusWake="off" preserves exact legacy behavior and invalid statusWake warns and defaults to any', async (t) => {
  const hOff = createWakeHarness(t, { config: { statusWake: 'off' } });
  const loadedOff = JSON.parse(readFileSync(path.join(hOff.stateDir, 'loaded.json'), 'utf8'));
  assert.equal(loadedOff.statusWake, 'off');
  assert.equal(hOff.warnings.some((w) => w.includes('statusWake')), false);

  const j1 = await hOff.startJob('long running readonly task off');
  let settled = false;
  const waitPromise = hOff.waitStatus({ job_id: j1, wait_seconds: 60 })
    .then((res) => { settled = true; return res; });
  waitPromise.catch(() => {});
  await delay(40);

  hOff.agent1.followup({
    id: 'msg-off-q',
    role: 'user',
    content: [{ type: 'text', text: '排队' }],
    source: { kind: 'user', rpcId: 'rpc-off-q' },
  });
  hOff.agent1.steer({
    id: 'msg-off-s',
    role: 'user',
    content: [{ type: 'text', text: '插话' }],
    source: { kind: 'user', rpcId: 'rpc-off-s' },
  });
  await delay(180);
  assert.equal(settled, false, 'statusWake="off" must not wake on queued or steered messages');
  assert.deepEqual(hOff.updateQueueCalls, []);

  // Finish job normally -> returns normal completed result
  hOff.settleRunnerJob(j1);
  const res = await Promise.race([
    waitPromise,
    delay(1500).then(() => { throw new Error('statusWake="off" did not resolve when job finished'); }),
  ]);
  assert.equal(res.status, 'completed');
  assert.equal(res.job_id, j1);

  // Invalid config value warns and falls back to 'any'
  const hInvalid = createWakeHarness(t, { config: { statusWake: 'invalid-mode' } });
  const loadedInvalid = JSON.parse(readFileSync(path.join(hInvalid.stateDir, 'loaded.json'), 'utf8'));
  assert.equal(loadedInvalid.statusWake, 'any');
  assert.equal(hInvalid.warnings.some((w) => w.includes('statusWake')), true);
});

test('non-human messages (plugin notices, auto-resume, handover, subagent, tool-jobs, unknown source) never wake', async (t) => {
  const h = createWakeHarness(t);
  const j1 = await h.startJob('long running readonly task non-human');
  let settled = false;
  const waitPromise = h.waitStatus({ job_id: j1, wait_seconds: 60 })
    .then((res) => { settled = true; return res; });
  waitPromise.catch(() => {});
  await delay(40);

  const nonHumanMessages = [
    { target: 'steer', msg: { id: 'nh-plugin', role: 'user', content: [{ type: 'text', text: '[codex-conductor] 内部提醒' }], source: { kind: 'plugin:codex-conductor' } } },
    { target: 'followup', msg: { id: 'nh-autoresume', role: 'user', content: [{ type: 'text', text: 'Harness 已重启，接着上次中断的地方继续。' }], source: { kind: 'user', via: 'codex-conductor-auto-resume' } } },
    { target: 'followup', msg: { id: 'nh-resume', role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'user', via: 'codex-conductor' } } },
    { target: 'followup', msg: { id: 'nh-handover-sum', role: 'user', content: [{ type: 'text', text: '写交接摘要' }], source: { kind: 'user', via: 'codex-conductor-handover-summary' } } },
    { target: 'followup', msg: { id: 'nh-handover-rpc', role: 'user', content: [{ type: 'text', text: '[codex-conductor 交接] 本会话接手工作' }], source: { kind: 'user', rpcId: 'handover-123' } } },
    { target: 'steer', msg: { id: 'nh-subagent', role: 'user', content: [{ type: 'text', text: 'subagent done' }], source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'sub-1' } } },
    { target: 'steer', msg: { id: 'nh-relay', role: 'user', content: [{ type: 'text', text: 'Agent worker sent a message' }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 'sub-2' } } },
    { target: 'inject', msg: { id: 'nh-verify', role: 'user', content: [{ type: 'text', text: 'background job bg-99 finished' }], source: { kind: 'tool-jobs', form: 'notice' } } },
    { target: 'steer', msg: { id: 'nh-question-reply', role: 'user', content: [{ type: 'text', text: 'auto answered' }], source: { kind: 'user-question-reply', callId: 'c1', outcome: 'answered' } } },
    { target: 'steer', msg: { id: 'nh-no-source', role: 'user', content: [{ type: 'text', text: 'no source' }] } },
    { target: 'followup', msg: { id: 'nh-unknown-field', role: 'user', content: [{ type: 'text', text: 'plugin custom' }], source: { kind: 'user', automatedBy: 'external' } } },
  ];
  for (const { target, msg } of nonHumanMessages) h.agent1[target](msg);

  await delay(180);
  assert.equal(settled, false, 'non-human messages must never wake codex_status');
  assert.deepEqual(h.updateQueueCalls, []);

  // Positive control: genuine human message DOES wake
  h.agent1.steer({
    id: 'human-after-noise',
    role: 'user',
    content: [{ type: 'text', text: '真人发话' }],
    source: { kind: 'user', rpcId: 'rpc-human-1', principal: { kind: 'owner' } },
  });
  const res = await Promise.race([
    waitPromise,
    delay(1500).then(() => { throw new Error('genuine human steer did not wake after non-human messages'); }),
  ]);
  assert.equal(res.status, 'yielded_to_user');
  assert.deepEqual(res.job_ids, [j1]);
});

test('a human “另开对话” steer is handled by the plugin and does not wake codex_status', async (t) => {
  const h = createWakeHarness(t);
  const j1 = await h.startJob('long running readonly task plain derive');
  let settled = false;
  const waitPromise = h.waitStatus({ job_id: j1, wait_seconds: 60 }).then((res) => { settled = true; return res; });
  waitPromise.catch(() => {});
  await delay(40);
  h.agent1.steer({ id: 'plain-derive-1', role: 'user', content: [{ type: 'text', text: '另开对话，补登录超时单测' }], source: { kind: 'user', rpcId: 'mobile:cm-9' } });
  await delay(180);
  assert.equal(settled, false, 'the trigger is not addressed to the waiting planner');
  h.agent1.steer({ id: 'human-after-trigger', role: 'user', content: [{ type: 'text', text: '真人发话' }], source: { kind: 'user', rpcId: 'rpc-human-2' } });
  const res = await Promise.race([waitPromise, delay(1500).then(() => { throw new Error('genuine human steer did not wake'); })]);
  assert.equal(res.status, 'yielded_to_user');
});

test('messages from another session never wake this session codex_status', async (t) => {
  const h = createWakeHarness(t);
  const j1 = await h.startJob('long running readonly task session-isolation');
  let settled = false;
  const waitPromise = h.waitStatus({ job_id: j1, wait_seconds: 60 })
    .then((res) => { settled = true; return res; });
  waitPromise.catch(() => {});
  await delay(40);

  // Another session (S2) receives both steer and queued human messages
  h.agent2.steer({
    id: 'other-steer',
    role: 'user',
    content: [{ type: 'text', text: '别的会话插话' }],
    source: { kind: 'user', rpcId: 'rpc-s2-steer' },
  });
  h.agent2.followup({
    id: 'other-queue',
    role: 'user',
    content: [{ type: 'text', text: '别的会话排队' }],
    source: { kind: 'user', rpcId: 'rpc-s2-queue' },
  });

  await delay(180);
  assert.equal(settled, false, 'other session message must not wake S1');
  assert.deepEqual(h.updateQueueCalls, []);

  // Own session (S1) human message DOES wake
  h.agent1.steer({
    id: 'own-steer',
    role: 'user',
    content: [{ type: 'text', text: '本会话插话' }],
    source: { kind: 'user', rpcId: 'rpc-s1-steer' },
  });
  const res = await Promise.race([
    waitPromise,
    delay(1500).then(() => { throw new Error('own session human steer did not wake S1'); }),
  ]);
  assert.equal(res.status, 'yielded_to_user');
  assert.deepEqual(res.job_ids, [j1]);
});

test('after yielded_to_user, background job finishes later and completion notice is delivered once without loss or duplication', async (t) => {
  const h = createWakeHarness(t);
  const j1 = await h.startJob('long running readonly task completion-after-yield');
  const [bgRecord] = [...h.bgJobs.values()];
  assert.ok(bgRecord, 'background job should be registered');

  const waitPromise = h.waitStatus({ job_id: j1, wait_seconds: 60 });
  waitPromise.catch(() => {});
  await delay(50);
  assert.equal(h.bgWaiters.get(bgRecord.id).size, 1, 'codex_status should be waiting on bg job');

  h.agent1.steer({
    id: 'msg-yield-then-finish',
    role: 'user',
    content: [{ type: 'text', text: '先回答我个问题' }],
    source: { kind: 'user', rpcId: 'rpc-yield-finish' },
  });
  const yielded = await Promise.race([
    waitPromise,
    delay(1500).then(() => { throw new Error('codex_status did not yield within 1.5s'); }),
  ]);
  assert.equal(yielded.status, 'yielded_to_user');
  assert.deepEqual(h.cancelCalls, []);
  assert.deepEqual(h.bgReadCalls, [], 'yielding must not consume bg.jobs.read()');
  assert.equal(h.bgWaiters.get(bgRecord.id).size, 0, 'yielding must detach bg waiter so settlement is not marked awaited');
  assert.equal(bgRecord.status, 'running');
  assert.equal(h.notices.length, 0);

  // Now the underlying runner job finishes while the planner is talking to the user
  h.settleRunnerJob(j1);
  for (let i = 0; i < 40 && h.notices.length === 0; i++) await delay(25);

  assert.equal(bgRecord.status, 'completed');
  assert.equal(h.notices.length, 1, 'completion notice must be delivered exactly once');
  assert.equal(h.notices[0].owner, 'S1');
  assert.match(h.notices[0].notice.content[0].text, new RegExp(`finished ${j1}`));

  // Wait a bit more to confirm no duplicate delivery
  await delay(100);
  assert.equal(h.notices.length, 1, 'completion notice must not be duplicated');
});
