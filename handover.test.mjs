import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAliases, handOver, instructionArchivePath } from './handover.mjs';

test('audit271: revert requires safe successor state', async () => {
  for (const failLookup of [true, false]) {
    let linked = true;
    let resumed = false;
    const services = {
      sessionController: { resolveAgent: async id => id === 'new' && failLookup
        ? { error: { code: 'session/unavailable' } } : { agent: { id, status: 'idle', session: { log: [] } } } },
      goals: { get: agent => ({ id: 'goal', phase: agent.id === 'new' ? 'active' : 'paused' }),
        pause() { throw new Error('busy'); }, resume() { resumed = true; } },
    };
    const aliases = { links: () => ({ new: { from: 'old', goalPaused: 'goal' } }), unlink() { linked = false; } };
    const result = await handOver({ get: key => services[key] }, { aliases }, { revert: { from: 'old', to: 'new' } });
    assert.deepEqual([result.reason, linked, resumed], ['successor_unavailable', true, false]);
  }
});

const dir = (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-handover-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

test('aliases chain predecessors, persist across instances and never touch unrelated sessions', (t) => {
  const root = dir(t);
  const a = createAliases(root);
  assert.deepEqual(a.owners('session-A'), ['session-A']);
  a.link('session-A', 'session-B');
  a.link('session-B', 'session-C');
  // 新实例（模拟热重载或重启）读同一份文件。
  const b = createAliases(root);
  assert.deepEqual(b.owners('session-C'), ['session-C', 'session-B', 'session-A']);
  assert.deepEqual(b.owners('session-B'), ['session-B', 'session-A']);
  assert.deepEqual(b.owners('session-A'), ['session-A']);
  assert.deepEqual(b.owners('session-X'), ['session-X']);
  assert.equal(b.successor('session-A'), 'session-B');
  assert.equal(b.successor('session-C'), undefined);
  assert.equal(JSON.parse(readFileSync(path.join(root, 'handover.json'), 'utf8')).links['session-C'].from, 'session-B');
  // 一个前任只能交给一个后继；不能成环；不能自交。
  assert.throws(() => b.link('session-A', 'session-D'), /already handed over/);
  assert.throws(() => b.link('session-C', 'session-A'), /predecessor/);
  assert.throws(() => b.link('session-D', 'session-D'), /invalid/);
  assert.throws(() => b.link('session-D', 'session-B'), /already took over/);
  b.unlink('session-B', 'session-C');
  assert.deepEqual(b.owners('session-C'), ['session-C']);
  assert.throws(() => b.unlink('session-B', 'session-C'), /did not take over/);
  // 坏文件或没有目录时只按本会话处理。
  assert.deepEqual(createAliases(undefined).owners('session-A'), ['session-A']);
  assert.deepEqual(createAliases(path.join(root, 'missing')).owners('session-C'), ['session-C']);
});

test('hand-over request creates the successor, links it, pauses the old goal, delivers the brief and reports every step', async (t) => {
  const { processHandoverRequest } = await import('./handover.mjs');
  const root = dir(t);
  const aliases = createAliases(root);
  const goalsByAgent = new Map();
  const agents = new Map();
  const prompts = [];
  const created = [];
  const agent = (id, status = 'idle', header = { cwd: '/work/project', agentPreset: 'planner' }) => {
    const value = { id, status, session: { header, log: [] } };
    agents.set(id, value);
    return value;
  };
  const a = agent('session-A');
  goalsByAgent.set(a, { id: 'G1', revision: 3, phase: 'active', objective: '完成迁移', roundsStarted: 4, maxGoalRounds: 10 });
  const goals = {
    get: (x) => goalsByAgent.get(x),
    pause: (x, ref) => { assert.equal(ref.revision, goalsByAgent.get(x).revision); goalsByAgent.set(x, { ...goalsByAgent.get(x), phase: 'paused' }); },
    resume: (x) => goalsByAgent.set(x, { ...goalsByAgent.get(x), phase: 'active' }),
    create: (x, request) => goalsByAgent.set(x, { id: 'G2', revision: 1, phase: 'active', ...request }),
  };
  const ctx = { get: (name) => ({ goals, sessionController: {
    resolveAgent: async (id) => (agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found', message: 'no' } }),
    create: async (request) => { created.push(request); agent('session-B'); return { sessionId: 'session-B' }; },
    prompt: async (request) => { prompts.push(request); },
  } })[name] };
  let jobs = [
    { job_id: 'J1', execution_status: 'completed', verification_status: 'unreviewed', review_status: 'needs_attention', thread_id: 'T1', cwd: '/work/project', context: { task: '第一单\n细节' } },
    { job_id: 'J2', execution_status: 'running', verification_status: 'unreviewed', review_status: 'pending', thread_id: 'T2', cwd: '/work/project' },
  ];
  const deps = { aliases, since: 1000, deliverWaitMs: 50, sessionJobs: async () => jobs,
    pendingOf: (list) => ({ unreviewed: list.filter((j) => j.review_status === 'needs_attention').map((j) => j.job_id), needsChanges: [] }) };
  const request = async (body) => {
    writeFileSync(path.join(root, 'handover-request.json'), JSON.stringify(body));
    const result = await processHandoverRequest({ ctx, directory: root, ...deps });
    assert.deepEqual(JSON.parse(readFileSync(path.join(root, 'handover-result.json'), 'utf8')), result);
    return result;
  };
  // 有任务在跑时拒绝；正在运行的回合同样拒绝。
  assert.deepEqual([(await request({ sessionId: 'session-A' })).reason, (await request({ sessionId: 'session-A' })).running], ['jobs_running', ['J2']]);
  a.status = 'running';
  jobs = jobs.slice(0, 1);
  assert.equal((await request({ sessionId: 'session-A' })).reason, 'turn_running');
  a.status = 'idle';
  assert.equal((await request({ sessionId: 'session-X' })).reason, 'session_not_found');
  assert.equal((await request({ sessionId: 'session-A', adopt: { from: 'session-A', to: 'session-B' } })).status, 'rejected');
  const result = await request({ sessionId: 'session-A', note: '先收尾 J1' });
  assert.equal(result.status, 'handed_over');
  assert.equal(result.to, 'session-B');
  assert.deepEqual(created, [{ cwd: '/work/project', agentPreset: 'planner' }]);
  assert.deepEqual(result.steps, { session: 'created', alias: 'linked', workspace: 'unavailable', title: 'unavailable', autoContinue: 'not_installed', instructions: 'written', transcripts: 'written', predecessorGoal: 'paused', delivered: 'prompted', successorGoal: 'created' });
  assert.deepEqual(result.pending, { unreviewed: ['J1'], needsChanges: [] });
  assert.deepEqual(aliases.owners('session-B'), ['session-B', 'session-A']);
  assert.equal(goalsByAgent.get(a).phase, 'paused');
  const goalB = goalsByAgent.get(agents.get('session-B'));
  assert.deepEqual([goalB.objective, goalB.maxGoalRounds], ['完成迁移', 6]);
  const brief = readFileSync(result.briefPath, 'utf8');
  for (const part of ['session-A → session-B', '完成迁移', '已用 4 / 10 轮', '先收尾 J1', '尚未 codex_review：J1', '| J1 | completed | unreviewed | 有标记 | - | /work/project |', '任务号（job_id）用于 codex_status', '第一单'])
    assert.ok(brief.includes(part), part);
  assert.ok(!brief.includes('细节'));
  // 没有待返工任务时不列线程号。
  assert.ok(!brief.includes('的线程号：'));
  const rework = (await import('./handover.mjs')).buildBrief({ from: 'A', to: 'B', at: 'now', cwd: '/w', goal: null, since: 0, note: '',
    jobs: [{ job_id: 'J9', thread_id: 'TH9', verification_status: 'needs_changes' }], pending: { unreviewed: [], needsChanges: ['J9'] } });
  assert.match(rework, /只用于 codex_run 的 resume[\s\S]*任务 J9 的线程号：TH9/);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].sessionId, 'session-B');
  assert.match(prompts[0].content[0].text, /codex_summary[\s\S]*尚未 codex_review：J1/);
  // 已交接的会话不能再交接一次；adopt 到已有会话；revert 撤销。
  assert.deepEqual([(await request({ sessionId: 'session-A' })).reason, (await request({ sessionId: 'session-A' })).successor], ['already_handed_over', 'session-B']);
  const c = agent('session-C');
  goalsByAgent.set(c, { id: 'G3', revision: 1, phase: 'active', objective: '自己的目标' });
  const adopted = await request({ adopt: { from: 'session-B', to: 'session-C' } });
  assert.deepEqual([adopted.status, adopted.steps.session, adopted.steps.successorGoal], ['handed_over', 'adopted', 'exists']);
  assert.deepEqual(aliases.owners('session-C'), ['session-C', 'session-B', 'session-A']);
  const reverted = await request({ revert: { from: 'session-B', to: 'session-C' } });
  assert.deepEqual([reverted.status, reverted.steps], ['reverted', { alias: 'removed', successorGoal: 'paused', predecessorGoal: 'resumed' }]);
  assert.deepEqual(aliases.owners('session-C'), ['session-C']);
  assert.equal(aliases.successor('session-B'), undefined);
  // 任务记录读不到时不交接。
  deps.sessionJobs = async () => { throw new Error('wsl down'); };
  assert.deepEqual([(await request({ sessionId: 'session-C' })).reason, aliases.successor('session-C')], ['jobs_unreadable', undefined]);
});

test('history tracker counts messages incrementally, flags sessions over the threshold and writes a small status file', async (t) => {
  const { createHistoryTracker } = await import('./handover.mjs');
  const root = dir(t);
  let clock = 1_000_000;
  let threshold = 3;
  const tracker = createHistoryTracker({ directory: root, threshold: () => threshold, now: () => clock, writeEveryMs: 1000 });
  const log = [{ type: 'user/message' }, { type: 'turn/start' }, { type: 'assistant/message' }, { type: 'tool/call' }, { type: 'tool/result' }];
  const agent = { id: 'session-A', session: { log } };
  assert.deepEqual(tracker.observe(agent), { messages: 3, threshold: 3, suggest: false });
  log.push({ type: 'assistant/message' });
  assert.deepEqual(tracker.observe(agent), { messages: 4, threshold: 3, suggest: true });
  // 状态文件只含会话 ID、消息数、是否建议、阈值和时间；写入有节流，flush 立即写。
  tracker.flush();
  const file = JSON.parse(readFileSync(path.join(root, 'history-status.json'), 'utf8'));
  assert.deepEqual(Object.keys(file), ['updatedAt', 'threshold', 'sessions']);
  assert.deepEqual(file.sessions['session-A'], { messages: 4, suggest: true, at: new Date(clock).toISOString() });
  threshold = 0;
  assert.equal(tracker.observe(agent).suggest, false);
  assert.equal(tracker.observe({ id: 'session-B', session: {} }), undefined);
  // 人工消息：记下最后一条的时间和当前回合里有没有；插件代发、交接单和续跑插件的固定话术不算。
  const relay = userEvent('续接', 8_000);
  relay.data.source.via = 'codex-conductor';
  log.push({ type: 'turn/start' }, userEvent('把第三章改完', 5_000), userEvent('[codex-conductor 交接] 交接单', 6_000),
    userEvent('继续。宿主在你上一轮运行期间重启了; 从中断处继续', 7_000), relay);
  assert.deepEqual([tracker.observe(agent).lastHumanAt, tracker.observe(agent).turnHuman], [5_000, true]);
  log.push({ type: 'turn/start' });
  assert.deepEqual([tracker.observe(agent).lastHumanAt, tracker.observe(agent).turnHuman], [5_000, undefined]);
  // 新实例（重载）接着用已有的状态文件。
  clock += 2000;
  const reloaded = createHistoryTracker({ directory: root, threshold: () => 5, now: () => clock });
  assert.deepEqual(reloaded.snapshot().sessions.map((s) => s.sessionId), ['session-A']);
});

// 交接用的最小宿主：会话、目标、sessionController；log 里放 turn/start 模拟回合。
function host(t, hooks = {}, root = dir(t)) {
  const renames = [];
  const agents = new Map();
  const goalsByAgent = new Map();
  const prompts = [];
  let next = 0;
  const agent = (id, status = 'idle') => {
    const value = { id, status, session: { header: { cwd: '/work/p' }, log: [] } };
    agents.set(id, value);
    return value;
  };
  const goals = {
    get: (x) => goalsByAgent.get(x),
    pause: (x) => goalsByAgent.set(x, { ...goalsByAgent.get(x), phase: 'paused' }),
    resume: (x) => goalsByAgent.set(x, { ...goalsByAgent.get(x), phase: 'active' }),
    create: (x, request) => { hooks.goalCreate?.(x, request); goalsByAgent.set(x, { id: 'G', revision: 1, phase: 'active', ...request, ...hooks.goalPatch }); },
  };
  const ctx = { get: (name) => ({ goals, sessionQuery: hooks.readSession && { readSession: hooks.readSession }, sessionController: {
    resolveAgent: async (id) => (agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found', message: 'no' } }),
    create: async () => { const id = `session-N${++next}`; agent(id); return { sessionId: id }; },
    prompt: async (request) => { prompts.push(request); await hooks.prompt?.(request, agents.get(request.sessionId)); },
    // 与宿主一致：改名在会话日志里追加一条 session/title。
    rename: async (request) => { renames.push(request); if (hooks.renameError) throw new Error(hooks.renameError);
      agents.get(request.sessionId)?.session.log.push({ type: 'session/title', data: { title: request.title } }); },
  } })[name] };
  const aliases = createAliases(root);
  const deps = { aliases, since: 0, deliverWaitMs: 50, sessionJobs: async () => [], pendingOf: () => ({ unreviewed: [], needsChanges: [] }) };
  const request = async (body, extra = {}) => {
    const { processHandoverRequest } = await import('./handover.mjs');
    writeFileSync(path.join(root, 'handover-request.json'), JSON.stringify(body));
    return processHandoverRequest({ ctx, directory: root, ...deps, ...extra });
  };
  return { root, agent, agents, goalsByAgent, aliases, request, prompts, renames };
}

const userEvent = (text, time, kind = 'user') => ({
  type: 'user/message', time, data: { content: [{ type: 'text', text }], ...(kind ? { source: { kind } } : {}) },
});
const entriesAt = (file) => JSON.parse(readFileSync(file, 'utf8'));

test('handover retirement reverts only positively archived inactive successors', async (t) => {
  const { handoverBlocker } = await import('./handover.mjs');
  for (const scenario of ['archived', 'archived-cold', 'missing', 'idle', 'running', 'archived-running', 'unknown-status',
    'archived-unknown-status', 'resolve-error', 'resolve-throws', 'empty-result', 'no-controller', 'archive-error']) {
    await t.test(scenario, async (t) => {
      const aliases = createAliases(dir(t));
      aliases.link('A', 'B');
      const status = scenario.includes('unknown-status') ? undefined : scenario.includes('running') ? 'running' : 'idle';
      const agent = { id: 'B', status };
      const loaded = !['archived-cold', 'missing', 'resolve-error', 'resolve-throws', 'empty-result', 'no-controller'].includes(scenario);
      const ctx = { get: name => ({
        agents: new Map(loaded ? [['B', agent]] : []),
        workspaceRegistry: { get archivedSessionIds() {
          if (scenario === 'archive-error') throw new Error('registry unavailable');
          return scenario.startsWith('archived') ? ['B'] : [];
        } },
        sessionController: scenario === 'no-controller' ? undefined : { resolveAgent: async () => {
          if (scenario === 'resolve-throws') throw new Error('host unavailable');
          if (scenario === 'empty-result') return {};
          return { error: { code: scenario === 'missing' ? 'session/not-found' : 'host/unavailable' } };
        } },
      })[name] };
      const before = readFileSync(aliases.file, 'utf8');
      const allowed = ['archived', 'archived-cold'].includes(scenario);
      assert.equal(await handoverBlocker(ctx, aliases, 'A'), allowed ? undefined : 'B', scenario);
      if (!allowed) assert.equal(readFileSync(aliases.file, 'utf8'), before, 'blocked checks must preserve the handover');
      assert.deepEqual(aliases.owners('B'), allowed ? ['B'] : ['B', 'A']);
    });
  }
});

test('handover retirement checks only the successor chain', async (t) => {
  const { handoverBlocker } = await import('./handover.mjs');
  const aliases = createAliases(dir(t));
  aliases.link('A', 'B');
  aliases.link('B', 'C');
  const agents = new Map(['A', 'B', 'C'].map(id => [id, { id, status: 'idle' }]));
  const registry = { archivedSessionIds: ['B'] };
  const ctx = { get: name => ({ agents, workspaceRegistry: registry,
    sessionController: { resolveAgent: async () => ({ error: { code: 'session/not-found' } }) },
  })[name] };
  assert.equal(await handoverBlocker(ctx, aliases, 'A'), 'C', 'archived intermediate must not hide live tail');
  agents.get('B').status = 'running';
  assert.equal(await handoverBlocker(ctx, aliases, 'A'), 'B', 'active archived intermediate still blocks');
  assert.equal(await handoverBlocker(ctx, aliases, 'C'), undefined, 'active predecessor does not block the tail');
  agents.get('B').status = 'idle';
  agents.delete('B');
  registry.archivedSessionIds = ['B'];
  assert.equal(await handoverBlocker(ctx, aliases, 'A'), 'C', 'archived cold intermediate must not hide live tail');
  registry.archivedSessionIds = ['B', 'C'];
  assert.equal(await handoverBlocker(ctx, aliases, 'A'), undefined, 'all successors are positively archived');
  assert.equal(aliases.successor('A'), undefined);
  assert.equal(aliases.successor('B'), 'C', 'only the original first link is reverted');
  assert.deepEqual(aliases.owners('C'), ['C', 'B']);
  agents.get('A').status = 'running';
  assert.equal(await handoverBlocker(ctx, aliases, 'C'), undefined, 'the tail does not depend on the original activity');
  agents.get('A').status = undefined;
  assert.equal(await handoverBlocker(ctx, aliases, 'C'), undefined, 'unknown predecessor does not block the tail');
  agents.get('A').status = 'idle';
  assert.equal(await handoverBlocker(ctx, aliases, 'C'), undefined);
});

test('handover retirement rechecks the whole chain immediately before reverting', async (t) => {
  const { handoverBlocker } = await import('./handover.mjs');
  const aliases = createAliases(dir(t));
  aliases.link('A', 'B');
  aliases.link('B', 'C');
  const agents = new Map();
  let checks = 0;
  const ctx = { get: name => ({ agents, workspaceRegistry: {
    get archivedSessionIds() { return ++checks <= 2 ? ['B', 'C'] : ['C']; },
  } })[name] };
  assert.equal(await handoverBlocker(ctx, aliases, 'A'), 'B', 'unarchiving B before the final check blocks recovery');
  assert.equal(aliases.successor('A'), 'B');
});

test('handover recovery review: not-found in this host does not release a successor', async (t) => {
  const { handoverBlocker } = await import('./handover.mjs');
  const aliases = createAliases(dir(t));
  aliases.link('A', 'B');
  const ctx = { get: name => ({ agents: new Map(), workspaceRegistry: { archivedSessionIds: [] },
    sessionController: { resolveAgent: async () => ({ error: { code: 'session/not-found' } }) },
  })[name] };
  assert.equal(await handoverBlocker(ctx, aliases, 'A'), 'B');
  assert.equal(aliases.successor('A'), 'B');
});

test('handover recovery review: recovery never resolves or loads cold successors', async (t) => {
  const { handoverBlocker, readHandoverHistory } = await import('./handover.mjs');
  const root = dir(t), aliases = createAliases(root);
  aliases.link('A', 'B');
  aliases.link('X', 'Y');
  const unrelated = aliases.links().Y;
  let resolved = 0;
  const ctx = { get: name => ({ agents: new Map(), workspaceRegistry: { archivedSessionIds: ['B'] },
    sessionController: { resolveAgent: async () => { resolved++; return { agent: { id: 'B', status: 'idle' } }; } },
  })[name] };
  assert.equal(await handoverBlocker(ctx, aliases, 'A'), undefined);
  assert.equal(resolved, 0, 'recovery must not acquire a cold session or its write lock');
  assert.equal(aliases.successor('A'), undefined);
  assert.deepEqual(aliases.links().Y, unrelated);
  const history = readHandoverHistory(root);
  assert.equal(history.length, 1);
  assert.deepEqual([history[0].action, history[0].status, history[0].from, history[0].to, history[0].reason],
    ['revert', 'reverted', 'A', 'B', '后继已归档，前任恢复工作']);
  await handoverBlocker(ctx, aliases, 'A');
  assert.equal(readHandoverHistory(root).length, 1, 'already reverted links do not produce duplicate history');
});

test('handover recovery review: new task notices remain with the recovered predecessor', async (t) => {
  const { handoverBlocker, forwardRetiredNotices } = await import('./handover.mjs');
  const aliases = createAliases(dir(t));
  aliases.link('A', 'B');
  const original = { id: 'A', status: 'running' };
  const received = [];
  const successor = { id: 'B', status: 'idle', followup: m => received.push(m) };
  const ctx = { get: name => ({ agents: new Map([['A', original], ['B', successor]]),
    workspaceRegistry: { archivedSessionIds: ['B'] } })[name] };
  assert.equal(await handoverBlocker(ctx, aliases, 'A'), undefined);
  const result = await forwardRetiredNotices({ agent: original, aliases,
    messages: [{ source: { kind: 'tool-jobs', form: 'notice' }, content: [{ type: 'text', text: 'background job new-job completed' }] }],
    jobs: { list: () => [{ id: 'new-job', kind: 'codex', label: 'Codex recovered task' }] }, resolve: async () => successor });
  assert.equal(result, undefined, 'no forwarding or reject: the predecessor handles its own completion notice');
  assert.equal(received.length, 0);
});

test('a goal the user paused is not revived in the successor; the goal the automatic hand-over paused itself is rebuilt', async (t) => {
  // 用户暂停的目标：继任会话不建目标，交接单和首条消息都说明不要自行创建或推进。
  const h = host(t);
  const a = h.agent('session-A');
  h.goalsByAgent.set(a, { id: 'G1', revision: 2, phase: 'paused', objective: '用户已暂停的目标', roundsStarted: 3, maxGoalRounds: 10 });
  const kept = await h.request({ sessionId: 'session-A' });
  assert.deepEqual([kept.status, kept.steps.predecessorGoal, kept.steps.successorGoal, kept.checks.goal],
    ['handed_over', 'unchanged_paused', 'kept_paused', 'skipped:goal_not_active']);
  assert.equal(h.goalsByAgent.get(h.agents.get(kept.to)), undefined);
  assert.equal(h.goalsByAgent.get(a).phase, 'paused');
  assert.match(h.prompts[0].content[0].text, /没有在本会话重建；不要自行创建或推进它/);
  assert.doesNotMatch(h.prompts[0].content[0].text, /按交接单里的目标创建/);
  // 撤回也不替用户恢复它：只恢复交接自己暂停的目标。
  const back = await h.request({ revert: { from: 'session-A', to: kept.to } });
  assert.deepEqual([back.status, back.steps.predecessorGoal, h.goalsByAgent.get(a).phase], ['reverted', 'unchanged_paused', 'paused']);
  // 自动交接在空闲边沿先暂停了这个目标并在请求里带上它：照常在继任会话重建。
  const auto = host(t);
  writeFileSync(auto.aliases.file, '{"links":{}}');
  const b = auto.agent('session-B');
  auto.goalsByAgent.set(b, { id: 'G2', revision: 5, phase: 'paused', objective: '进行中的目标', roundsStarted: 3, maxGoalRounds: 10 });
  const rebuilt = await auto.request({ sessionId: 'session-B', origin: 'auto', pausedGoal: { id: 'G2' } });
  assert.deepEqual([rebuilt.steps.successorGoal, rebuilt.checks.goal], ['created', 'ok']);
  assert.deepEqual([auto.goalsByAgent.get(auto.agents.get(rebuilt.to)).objective, auto.goalsByAgent.get(auto.agents.get(rebuilt.to)).maxGoalRounds], ['进行中的目标', 7]);
  const undo = await auto.request({ revert: { from: 'session-B', to: rebuilt.to }, force: true });
  assert.deepEqual([undo.steps.predecessorGoal, auto.goalsByAgent.get(b).phase], ['resumed', 'active']);
  // 请求里带的是别的目标：仍按用户暂停处理。
  const other = host(t);
  writeFileSync(other.aliases.file, '{"links":{}}');
  other.goalsByAgent.set(other.agent('session-C'), { id: 'G3', revision: 1, phase: 'paused', objective: '另一个目标' });
  assert.equal((await other.request({ sessionId: 'session-C', origin: 'auto', pausedGoal: { id: 'G-other' } })).steps.successorGoal, 'kept_paused');
});

test('the first archive preserves all original human instructions and the brief points to it', async (t) => {
  const h = host(t);
  const source = h.agent('session-12345678-1234-4321-8765-123456789abc');
  const original = ['  第一条长期指令\n' + '长'.repeat(800) + '\n ', ...Array.from({ length: 13 }, (_, i) => `要求 ${i}`),
    '继续，禁止删除旧文件', 'continue keeping all backups', '继续。', '重启后的固定提示'];
  const autoResume = userEvent('重启后的固定提示', 21);
  autoResume.data.source.via = 'codex-conductor';
  source.session.log.push(...original.map((text, i) => userEvent(text, i + 1)),
    userEvent(' \n ', 20), autoResume, userEvent('[codex-conductor 交接] 自动交接单', 22, 'plugin:codex-conductor'),
    userEvent('插件消息', 23, 'plugin:example'), userEvent('系统消息', 24, 'system'), userEvent('工具通知', 25, 'tool-jobs'),
    userEvent('来源不明', 26, null), { ...userEvent('工具结果', 27), type: 'tool/result' });
  const result = await h.request({ sessionId: source.id }, { autoMessage: '重启后的固定提示' });
  const file = path.join(h.root, 'handovers', `instructions-${source.id}.json`);
  assert.equal(result.instructions.file, file);
  assert.deepEqual(entriesAt(file), original.map((text, i) => ({ text, at: new Date(i + 1).toISOString() })));
  assert.equal(result.checks.instructions, 'ok');
  const brief = readFileSync(result.briefPath, 'utf8');
  assert.ok(brief.includes(file));
  assert.match(brief, /共 18 条，时间范围 1970-01-01T00:00:00.001Z 至 1970-01-01T00:00:00.018Z。早于最近 12 条的指令仍然有效/);
  assert.match(brief, /最近的用户指令[\s\S]*要求 12/);
  assert.doesNotMatch(brief, /第一条长期指令|禁止删除旧文件|continue keeping all backups/);
});

test('case-variant chain roots get separate archives and successor read permissions', async (t) => {
  const appData = dir(t);
  const root = path.join(appData, 'dsh-codex-conductor');
  mkdirSync(root);
  const h = host(t, {}, root);
  const { apply } = await import('./index.mjs');
  const previous = process.env.LOCALAPPDATA;
  let execute;
  try {
    process.env.LOCALAPPDATA = appData;
    apply({ tools: { register() {}, guard() {} }, on(name, handler) { if (name === 'tools/execute') execute = handler; } },
      { workspaces: ['*'], plannerReads: 'products', autoVerify: 'off' },
      async (_cfg, argv) => ({ status: 'completed', owner: argv[2], paths: [] }));
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
  }
  const archive = async (id, text) => {
    h.agent(id).session.log.push(userEvent(text, 1));
    const result = await h.request({ sessionId: id });
    assert.equal(result.checks.instructions, 'ok');
    return result;
  };
  const a = await archive('ChainA', '大写链指令');
  const b = await archive('chaina', '小写链指令');
  const read = (owner, file) => execute({ name: 'read', arguments: { path: file }, agent: h.agents.get(owner) },
    async () => ({ value: 'read' }));
  assert.equal((await read(a.to, a.instructions.file)).value, 'read');
  assert.equal((await read(b.to, b.instructions.file)).value, 'read');
  assert.equal((await read(a.to, b.instructions.file)).isError, true);
  assert.equal((await read(b.to, a.instructions.file)).isError, true);
  // 前任的原文只有它自己链上的继任会话能读。
  assert.equal((await read(a.to, a.transcripts.at(-1).file)).value, 'read');
  assert.equal((await read(b.to, a.transcripts.at(-1).file)).isError, true);
  // 整个交接目录搜不得；拒绝时列出本链能读的文件，别的链的不列。
  const folder = await execute({ name: 'grep', arguments: { pattern: '指令', path: path.dirname(a.instructions.file) }, agent: h.agents.get(a.to) },
    async () => ({ value: 'read' }));
  assert.equal(folder.isError, true);
  assert.match(folder.error.message, /交接记录目录不能整体读或搜/);
  assert.ok(folder.error.message.includes(a.transcripts.at(-1).file) && folder.error.message.includes(a.instructions.file));
  assert.ok(!folder.error.message.includes(b.transcripts.at(-1).file));
  assert.notEqual(a.instructions.file.toLowerCase(), b.instructions.file.toLowerCase());
  assert.deepEqual(entriesAt(a.instructions.file).map(({ text }) => text), ['大写链指令']);
  assert.deepEqual(entriesAt(b.instructions.file).map(({ text }) => text), ['小写链指令']);
});

test('a successor appends its instructions to the same archive without duplicating its predecessors, including after a revert', async (t) => {
  const h = host(t);
  const a = h.agent('session-A');
  a.session.log.push(userEvent('重复输入的真实指令', 1));
  const first = await h.request({ sessionId: a.id });
  const b = h.agents.get(first.to);
  b.session.log.push(userEvent('重复输入的真实指令', 1), userEvent('更新', 2));
  const second = await h.request({ sessionId: b.id });
  assert.equal(second.instructions.file, first.instructions.file);
  assert.deepEqual(entriesAt(second.instructions.file).map(({ text }) => text), ['重复输入的真实指令', '重复输入的真实指令', '更新']);
  assert.equal((await h.request({ revert: { from: b.id, to: second.to } })).status, 'reverted');
  const retry = await h.request({ sessionId: b.id });
  assert.equal(retry.instructions.count, 3);
  assert.deepEqual(entriesAt(retry.instructions.file).map(({ text }) => text), ['重复输入的真实指令', '重复输入的真实指令', '更新']);
});

test('an existing chain without an archive backfills its linked predecessors in timestamp order', async (t) => {
  const h = host(t);
  h.agent('session-A').session.log.push(userEvent('原会话较晚的指令', 2));
  const b = h.agent('session-B');
  b.session.log.push(userEvent('被接管会话里较早的指令', 1));
  h.aliases.link('session-A', b.id, { instructions: { root: 'session-A', count: 0 } });
  const result = await h.request({ sessionId: b.id });
  assert.equal(result.instructions.root, 'session-A');
  assert.deepEqual(entriesAt(result.instructions.file).map(({ text }) => text), ['被接管会话里较早的指令', '原会话较晚的指令']);
});

test('an archive write failure is reported by the hand-over and self-check without preventing delivery', async (t) => {
  const h = host(t);
  const a = h.agent('session-A');
  a.session.log.push(userEvent('需要在下一次补齐的指令', 1));
  const file = instructionArchivePath(h.root, a.id);
  mkdirSync(file, { recursive: true });
  const result = await h.request({ sessionId: a.id });
  assert.equal(result.status, 'handed_over_with_issues');
  assert.match(result.steps.instructions, /^failed:.+/);
  assert.equal(result.checks.instructions, result.steps.instructions);
  assert.equal(h.aliases.successor(a.id), result.to);
  assert.match(h.prompts[0].content[0].text, /完整用户指令档案未能保存/);
  rmSync(file, { recursive: true });
  const retry = await h.request({ sessionId: result.to });
  assert.equal(retry.checks.instructions, 'ok');
  assert.deepEqual(entriesAt(retry.instructions.file).map(({ text }) => text), ['需要在下一次补齐的指令']);
});

test('the self-check detects an archive shortened after the brief is built', async (t) => {
  const h = host(t, { prompt: () => writeFileSync(instructionArchivePath(h.root, 'session-A'), '[]') });
  h.agent('session-A').session.log.push(userEvent('保留', 1));
  const result = await h.request({ sessionId: 'session-A' });
  assert.equal(result.status, 'handed_over_with_issues');
  assert.equal(result.checks.instructions, 'failed:count_below_brief');
});

test('every hand-over, adoption and revert records its origin and request time in the result, the link, the brief and the history', async (t) => {
  const { appendHandoverHistory, readHandoverHistory } = await import('./handover.mjs');
  const h = host(t);
  h.agent('session-A');
  h.agent('session-C');
  const handed = await h.request({ sessionId: 'session-A', origin: 'panel', requestedAt: '2026-11-17T01:02:03.000Z' });
  assert.deepEqual([handed.status, handed.origin, handed.requestedAt], ['handed_over', 'panel', '2026-11-17T01:02:03.000Z']);
  const link = h.aliases.links()[handed.to];
  assert.deepEqual([link.from, link.origin, link.requestedAt, link.toMessages, link.toTurns, link.delivered], ['session-A', 'panel', '2026-11-17T01:02:03.000Z', 0, 0, true]);
  assert.match(readFileSync(handed.briefPath, 'utf8'), /发起来源：panel（请求时间 2026-11-17T01:02:03.000Z）/);
  // 没带来源的请求（外部直接写文件）记为 file，请求时间取认领时刻。
  const adopted = await h.request({ adopt: { from: handed.to, to: 'session-C' } });
  assert.deepEqual([adopted.status, adopted.origin, h.aliases.links()['session-C'].origin], ['handed_over', 'file', 'file']);
  assert.ok(Date.parse(adopted.requestedAt) <= Date.parse(adopted.completedAt));
  const reverted = await h.request({ revert: { from: handed.to, to: 'session-C' }, origin: 'confirm' });
  assert.deepEqual([reverted.status, reverted.origin], ['reverted', 'confirm']);
  assert.equal((await h.request({ sessionId: 'session-A', origin: 'nobody' })).reason, 'invalid_request');
  const history = readHandoverHistory(h.root);
  assert.deepEqual(history.map((e) => [e.action, e.from, e.to, e.origin, e.status, e.reason]), [
    ['handover', 'session-A', handed.to, 'panel', 'handed_over', undefined],
    ['adopt', handed.to, 'session-C', 'file', 'handed_over', undefined],
    ['revert', handed.to, 'session-C', 'confirm', 'reverted', undefined],
    ['invalid', null, null, 'file', 'rejected', 'invalid_request']]);
  // 历史不含交接单正文，只保留最近 200 行。
  assert.ok(!readFileSync(path.join(h.root, 'handover-history.jsonl'), 'utf8').includes('交接单'));
  for (let i = 0; i < 205; i++) appendHandoverHistory(h.root, { at: String(i) });
  const lines = readFileSync(path.join(h.root, 'handover-history.jsonl'), 'utf8').trim().split('\n');
  assert.deepEqual([lines.length, JSON.parse(lines[0]).at, JSON.parse(lines.at(-1)).at], [200, '5', '204']);
});

test('a revert is refused once the successor has new turns beyond the brief, and force reverts with a parallel-session warning', async (t) => {
  const h = host(t);
  h.agent('session-A');
  const handed = await h.request({ sessionId: 'session-A' });
  const successor = h.agents.get(handed.to);
  // 交接单那一回合不算开工。
  successor.session.log.push({ type: 'turn/start' }, { type: 'user/message' }, { type: 'assistant/message' });
  const quiet = await h.request({ revert: { from: 'session-A', to: handed.to } });
  assert.equal(quiet.status, 'reverted');
  assert.equal(quiet.warning, undefined);
  assert.deepEqual(quiet.sessions.map((s) => [s.sessionId, s.state, s.newTurns]), [['session-A', 'restored', undefined], [handed.to, 'detached', 0]]);
  // 再交接一次，继任会话又跑了两个回合。
  h.agent('session-B');
  const again = await h.request({ sessionId: 'session-B' });
  h.agents.get(again.to).session.log.push({ type: 'turn/start' }, { type: 'turn/start' }, { type: 'turn/start' });
  const refused = await h.request({ revert: { from: 'session-B', to: again.to } });
  assert.deepEqual([refused.status, refused.reason, refused.newTurns], ['rejected', 'successor_active', 2]);
  assert.match(refused.message, /继任会话已有 2 个新回合，撤回会造成两个会话并行/);
  assert.equal(h.aliases.successor('session-B'), again.to, 'the link stays');
  // 继任会话正在运行时同样拒绝。
  h.agents.get(again.to).status = 'running';
  assert.equal((await h.request({ revert: { from: 'session-B', to: again.to } })).successorRunning, true);
  const forced = await h.request({ revert: { from: 'session-B', to: again.to }, force: true });
  assert.deepEqual([forced.status, forced.warning, h.aliases.successor('session-B')], ['reverted', 'parallel_sessions', undefined]);
  assert.match(forced.sessions[1].note, /请决定保留哪一个会话/);
});

// 宿主设置服务的替身：describe 给出 auto-continue 的当前值，mutate 按 set / unset 改 sessionModes。
function settingsService(modes, { installed = true, writable = true, fail } = {}) {
  const calls = [];
  return { calls, writable,
    describe: () => (installed ? [{ ns: 'other', value: {} }, { ns: 'auto-continue', value: { sessionModes: { ...modes } } }] : [{ ns: 'other', value: {} }]),
    async mutate(ns, ops) {
      calls.push([ns, ops]);
      if (fail) throw new Error(fail);
      for (const op of ops) {
        if (op.op === 'set') modes[op.path[1]] = op.value;
        else delete modes[op.path[1]];
      }
    } };
}

test('a hand-over turns the old session auto-continue off through the host settings and a revert restores the previous value', async (t) => {
  const { autoContinueFromSettings, disableAutoContinue, AUTO_CONTINUE_ENTRY } = await import('./handover.mjs');
  assert.equal(AUTO_CONTINUE_ENTRY, 'auto-continue', 'the profile entry id dsh-client-auto-continue registers and mutates');
  const h = host(t);
  // 原来没有这个键：设为 off，撤回时删掉键。
  const modes = { 'session-X': 'loop' };
  const settings = settingsService(modes);
  const probe = autoContinueFromSettings(settings);
  h.agent('session-A');
  const handed = await h.request({ sessionId: 'session-A' }, { autoContinue: probe });
  assert.deepEqual([handed.steps.autoContinue, modes], ['disabled', { 'session-X': 'loop', 'session-A': 'off' }]);
  assert.deepEqual(settings.calls[0], ['auto-continue', [{ op: 'set', path: ['sessionModes', 'session-A'], value: 'off' }]]);
  assert.deepEqual([h.aliases.links()[handed.to].autoContinue, h.aliases.links()[handed.to].autoContinuePrevious], ['disabled', null]);
  assert.equal(handed.checks.predecessorFrozen, 'ok');
  const reverted = await h.request({ revert: { from: 'session-A', to: handed.to } }, { autoContinue: probe });
  assert.deepEqual([reverted.steps.autoContinue, modes], ['restored', { 'session-X': 'loop' }]);
  assert.deepEqual(settings.calls.at(-1), ['auto-continue', [{ op: 'unset', path: ['sessionModes', 'session-A'] }]]);
  // 原来是 loop：撤回时写回 loop；其他会话的键不动。
  modes['session-A'] = 'loop';
  const again = await h.request({ sessionId: 'session-A' }, { autoContinue: probe });
  assert.equal(h.aliases.links()[again.to].autoContinuePrevious, 'loop');
  await h.request({ revert: { from: 'session-A', to: again.to } }, { autoContinue: probe });
  assert.deepEqual(modes, { 'session-X': 'loop', 'session-A': 'loop' });
  // 已经是 off、插件没装、设置服务不可写、写入失败。
  modes['session-A'] = 'off';
  assert.deepEqual(await disableAutoContinue(probe, 'session-A'), { autoContinue: 'already_off' });
  assert.deepEqual(await disableAutoContinue(autoContinueFromSettings(settingsService({}, { installed: false })), 'session-A'), { autoContinue: 'not_installed' });
  assert.deepEqual(await disableAutoContinue(autoContinueFromSettings(undefined), 'session-A'), { autoContinue: 'not_installed' });
  assert.deepEqual(await disableAutoContinue(autoContinueFromSettings(settingsService({}, { writable: false })), 'session-A'), { autoContinue: 'manual_required' });
  h.agent('session-F');
  const failing = await h.request({ sessionId: 'session-F' }, { autoContinue: autoContinueFromSettings(settingsService({}, { fail: 'busy' })) });
  assert.deepEqual([failing.steps.autoContinue, failing.status, failing.checks.predecessorFrozen],
    ['failed:busy', 'handed_over_with_issues', 'failed:autoContinue_failed:busy']);
  // 手动关闭时交接单写明。
  h.agent('session-M');
  const manual = await h.request({ sessionId: 'session-M' }, { autoContinue: autoContinueFromSettings(settingsService({}, { writable: false })) });
  assert.equal(manual.steps.autoContinue, 'manual_required');
  assert.match(readFileSync(manual.briefPath, 'utf8'), /把原会话 session-M 的“自动继续”开关关掉/);
  // disableAutoContinue: false 时完全不碰。
  h.agent('session-S');
  const before = settings.calls.length;
  const skipped = await h.request({ sessionId: 'session-S' }, { autoContinue: probe, disableAutoContinue: false });
  assert.deepEqual([skipped.steps.autoContinue, settings.calls.length], [undefined, before]);
});

test('the brief extracts human instructions and the last completed turn mechanically, filtering automated sources', async () => {
  const { sessionContext } = await import('./handover.mjs');
  const user = (text, source = { kind: 'user' }, time = 1_000) => ({ type: 'user/message', time, data: { content: [{ type: 'text', text }], ...(source ? { source } : {}) } });
  const log = [
    user('最早的要求：用中文写', null, 1),
    user('第一条要求：保留旧接口', { kind: 'user' }, 2),
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '早先的小结' }] } } },
    { type: 'turn/end', time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    user('目标续轮', { kind: 'goal', round: 3 }),
    user('插件通知', { kind: 'plugin:dsh-client-auto-continue' }),
    user('任务通知', { kind: 'tool-jobs', form: 'notice' }),
    user('继续'), user('继续。宿主在你上一轮运行期间重启了; 从中断处继续'), user('(上一步工具「x」已完成, 不要重复执行)'),
    user('[codex-conductor 交接] 本会话接手……'), user('Harness 已重启，接着上次中断的地方继续。'),
    user('继续做第三章，注意术语表', { kind: 'user' }, 5),
    user('长'.repeat(700), { kind: 'user' }, 6),
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '阶段小结：' + '进'.repeat(2000) }] } } },
    { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'thinking', text: '不可见' }] } } },
    { type: 'turn/end', time: Date.parse('2026-11-17T10:00:00Z'), data: { turn: 2, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 3 } },
    { type: 'assistant/message', data: { turn: 3, message: { content: [{ type: 'text', text: '出错前的半句' }] } } },
    { type: 'turn/end', time: Date.parse('2026-11-17T11:00:00Z'), data: { turn: 3, reason: { kind: 'error' } } },
  ];
  const context = sessionContext(log, { autoMessage: 'Harness 已重启，接着上次中断的地方继续。' });
  assert.deepEqual(context.instructions.map((m) => m.text.slice(0, 12)), ['长'.repeat(12), '继续做第三章，注意术语表', '第一条要求：保留旧接口']);
  assert.equal(context.instructions[0].text.length, 601, '600 characters plus an ellipsis');
  assert.deepEqual(context.lastTurn, { reason: 'error', at: '2026-11-17T11:00:00.000Z' });
  assert.ok(context.progress.text.startsWith('阶段小结：'));
  assert.equal(context.progress.text.length, 1501);
  // 最多 12 条，最近的在前。
  const many = Array.from({ length: 15 }, (_, i) => user(`要求 ${i}`, { kind: 'user' }, i));
  assert.deepEqual(sessionContext(many).instructions.map((m) => m.text), Array.from({ length: 12 }, (_, i) => `要求 ${14 - i}`));
  // 超过时限：放弃这两节。
  let clock = 0;
  assert.deepEqual(sessionContext(Array.from({ length: 2000 }, () => ({ type: 'tool/call' })), { now: () => (clock += 6_000) }), { timedOut: true });
  assert.deepEqual(sessionContext(undefined), { instructions: [], lastTurn: undefined, progress: undefined });
});

const briefJobs = (n) => Array.from({ length: n }, (_, i) => ({ job_id: `J${String(n - i).padStart(3, '0')}`, execution_status: i === 30 ? 'running' : 'completed',
  verification_status: 'verified', cwd: '/work/project', context: { task: `第 ${n - i} 单：${'整理'.repeat(40)}` } }));

test('the brief has every section in order, caps each section and drops whole sections by priority beyond the total limit', async () => {
  const { buildBrief, sessionContext, BRIEF_LIMIT } = await import('./handover.mjs');
  const log = [
    ...Array.from({ length: 10 }, (_, i) => ({ type: 'user/message', time: Date.parse('2026-11-17T08:00:00Z') + i, data: { source: { kind: 'user' }, content: [{ type: 'text', text: `第 ${i} 条用户要求：${'细节'.repeat(150)}` }] } })),
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: `阶段小结：${'完成'.repeat(900)}` }] } } },
    { type: 'turn/end', time: Date.parse('2026-11-17T09:00:00Z'), data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const base = { from: 'session-A', to: 'session-B', at: '2026-11-17T09:30:00.000Z', cwd: '/work/project', since: 0,
    goal: { phase: 'active', objective: `把迁移做完。${'约束'.repeat(300)}`, roundsStarted: 4, maxGoalRounds: 10 },
    jobs: briefJobs(80), pending: { unreviewed: ['J080', 'J079'], needsChanges: ['J078'] }, context: sessionContext(log), sessionRead: true };
  const brief = buildBrief({ ...base, note: '先把 J058 返工，再派第四章' });
  const titles = brief.match(/^## .*/gm);
  assert.deepEqual(titles.map((title) => title.replace(/（.*$/, '')), ['## 下一步', '## 目标', '## 最近的用户指令', '## 旧会话最后的进展', '## 待收尾', '## 任务', '## 旧会话原文', '## 接手须知']);
  assert.ok(brief.length <= BRIEF_LIMIT, String(brief.length));
  assert.match(brief, /## 下一步\n先把 J058 返工，再派第四章/);
  assert.match(brief, /目标已在本会话逐字重建，上限 6 轮（原会话状态 active，已用 4 \/ 10 轮）；以 get_goal 返回的为准/);
  assert.ok(!brief.includes('约束'.repeat(120)), 'only the first 200 characters of the goal');
  assert.equal((brief.match(/^- 2026-11-17T08:00:00\.00\dZ：第 \d 条用户要求/gm) ?? []).length, 10);
  assert.match(brief, /## 最近的用户指令[^\n]*\n以下是用户亲手输入的要求，仍然有效，除非与“下一步”或更新的指令冲突。/);
  assert.match(brief, /最后一个回合：结束原因 completed，2026-11-17T09:00:00\.000Z/);
  assert.match(brief, /session_read\(sessionId="session-A", mode="search", query="关键词"\)/);
  assert.match(brief, /有“下一步”时直接按它推进，不要为确认方向而向用户提问/);
  // 任务表只列最近 10 单非核验任务和未结束、待处理的任务，其余用 codex_jobs 查。
  assert.deepEqual(brief.match(/^\| J\d+ /gm).map((r) => r.slice(2, -1)), [...Array.from({ length: 10 }, (_, i) => `J0${80 - i}`), 'J050']);
  assert.match(brief, /共 80 单，其中核验单 0 单/);
  // 没有下一步、没有回看工具、读取日志超时。
  const plain = buildBrief({ ...base, note: '', sessionRead: false, context: { timedOut: true }, jobs: briefJobs(3), pending: { unreviewed: [], needsChanges: [] } });
  assert.match(plain, /## 下一步\n未指定；按目标继续，先完成“待收尾”。/);
  assert.match(plain, /读取旧会话日志超时，省略了“最近的用户指令”和“旧会话最后的进展”/);
  assert.ok(!plain.includes('## 最近的用户指令') && !plain.includes('session_read'));
  assert.match(plain, /codex_summary（session_id="current"）看总览/);
  // 总长度紧张：任务表先缩成未结束、待处理和最近 10 单，再从优先级最低的节开始整节省略；下一步、待收尾从不省略。
  const tight = buildBrief({ ...base, note: '下一步', limit: 6000 });
  assert.ok(tight.length <= 6000 || tight.match(/^## /gm).length === 2, String(tight.length));
  assert.match(tight, /本单超过 6000 字符，省略了：接手须知、任务/);
  assert.ok(tight.includes('## 下一步'));
  const compact = buildBrief({ ...base, note: '', limit: 12_500 });
  const rows = compact.match(/^\| J\d+ /gm) ?? [];
  assert.ok(rows.length <= 13 && rows.some((r) => r.includes('J050')), rows.join(''));
  const smallest = buildBrief({ ...base, note: 'x', limit: 100 });
  assert.deepEqual(smallest.match(/^## .*/gm).map((title) => title.replace(/（.*$/, '')), ['## 下一步', '## 待收尾', '## 旧会话原文']);
  assert.match(smallest, /本单超过 100 字符，省略了：接手须知、任务、旧会话最后的进展、最近的用户指令、目标。/);
});

test('in an extremely long brief the next step, pending close-out and archive reference still survive', async () => {
  const { buildBrief, sessionContext } = await import('./handover.mjs');
  const log = Array.from({ length: 50 }, (_, i) => ({ type: 'user/message', time: i, data: { source: { kind: 'user' }, content: [{ type: 'text', text: `要求 ${i}：${'很长'.repeat(5000)}` }] } }));
  const brief = buildBrief({ from: 'session-A', to: 'session-B', at: '2026-11-17T09:30:00.000Z', cwd: '/w', since: 0,
    goal: { phase: 'active', objective: '目标'.repeat(50_000), roundsStarted: 1, maxGoalRounds: 3 }, jobs: briefJobs(2000),
    pending: { unreviewed: ['J2000', 'J1999'], needsChanges: ['J1998'] }, context: sessionContext(log), note: `先返工 J1998。${'说明'.repeat(8000)}`,
    instructionArchive: { file: '/state/handovers/instructions-session-A.json', count: 50, first: new Date(0).toISOString(), last: new Date(49).toISOString() } });
  assert.deepEqual(brief.match(/^## .*/gm).map((title) => title.replace(/（.*$/, '')), ['## 下一步', '## 待收尾', '## 旧会话原文']);
  assert.match(brief, /## 下一步\n先返工 J1998/);
  assert.match(brief, /尚未 codex_review：J2000、J1999/);
  assert.match(brief, /needs_changes 尚未结案，最新轮次：J1998/);
  assert.ok(brief.includes('/state/handovers/instructions-session-A.json，共 50 条'));
});

test('after a hand-over the plugin checks goal, settings, jobs, delivery and the frozen predecessor, and reports issues without rolling back', async (t) => {
  const h = host(t);
  const a = h.agent('session-A');
  h.goalsByAgent.set(a, { id: 'G1', revision: 1, phase: 'active', objective: '完成迁移'.repeat(1000), roundsStarted: 4, maxGoalRounds: 10 });
  const jobsA = [{ job_id: 'J1', execution_status: 'completed', review_status: 'needs_attention' }, { job_id: 'J2', execution_status: 'completed' }];
  const deps = { sessionJobs: async (owner) => (owner === 'session-A' || h.aliases.predecessors(owner).includes('session-A') ? jobsA : []),
    pendingOf: () => ({ unreviewed: ['J1'], needsChanges: [] }) };
  const ok = await h.request({ sessionId: 'session-A' }, deps);
  assert.deepEqual([ok.status, ok.checks], ['handed_over', { goal: 'ok', settings: 'ok', jobs: 'ok', delivered: 'ok', instructions: 'ok', transcripts: 'ok', predecessorFrozen: 'ok', workspace: 'skipped:unavailable' }]);
  // 目标没有逐字接上、轮数不对、模型路由不同、新会话查不到待验收任务：如实报告，不回滚。
  const g = host(t, { goalPatch: { objective: '完成迁移', maxGoalRounds: 3 } });
  const b = g.agent('session-B');
  g.goalsByAgent.set(b, { id: 'G1', revision: 1, phase: 'active', objective: '完成迁移'.repeat(1000), roundsStarted: 4, maxGoalRounds: 10 });
  b.session.log.push({ type: 'model/selection', time: 1, data: { route: { provider: 'p', model: 'secret-model' } } });
  const issues = await g.request({ sessionId: 'session-B' }, { ...deps, sessionJobs: async (owner) => (owner === 'session-B' ? jobsA : []) });
  assert.equal(issues.status, 'handed_over_with_issues');
  assert.equal(issues.checks.goal, 'failed:objective_differs');
  assert.equal(issues.checks.settings, 'failed:differs:model');
  assert.ok(!JSON.stringify(issues.checks).includes('secret-model'), 'only the names of differing settings');
  assert.equal(issues.checks.jobs, 'failed:missing:J1');
  assert.equal(g.aliases.successor('session-B'), issues.to, 'issues alone never roll back');
  const r = host(t, { goalPatch: { maxGoalRounds: 3 } });
  const c = r.agent('session-C');
  r.goalsByAgent.set(c, { id: 'G1', revision: 1, phase: 'active', objective: '目标', roundsStarted: 4, maxGoalRounds: 10 });
  assert.equal((await r.request({ sessionId: 'session-C' })).checks.goal, 'failed:rounds_3_expected_6');
  // 原会话没有目标：goal 跳过；没有待处理任务：jobs 跳过。
  h.agent('session-D');
  const none = await h.request({ sessionId: 'session-D' });
  assert.deepEqual([none.checks.goal, none.checks.jobs], ['skipped:no_goal', 'skipped:no_open_jobs']);
});

test('a hand-over whose brief was not delivered or whose successor goal failed rolls back once; a failed rollback is reported', async (t) => {
  const undelivered = host(t, { prompt: async () => { throw new Error('offline'); } });
  const a = undelivered.agent('session-A');
  undelivered.goalsByAgent.set(a, { id: 'G1', revision: 1, phase: 'active', objective: '目标', roundsStarted: 1, maxGoalRounds: 5 });
  const rolled = await undelivered.request({ sessionId: 'session-A' });
  assert.deepEqual([rolled.status, rolled.rollback.reason, rolled.rollback.status], ['rolled_back', 'delivery_failed', 'reverted']);
  assert.equal(undelivered.aliases.successor('session-A'), undefined);
  assert.equal(undelivered.goalsByAgent.get(a).phase, 'active', 'the old goal is resumed');
  assert.deepEqual(readFileSync(path.join(undelivered.root, 'handover-history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).status), ['rolled_back']);
  // 目标建不起来：交接单那一回合还在跑也照样撤回。
  const goalless = host(t, { goalCreate: () => { throw new Error('goal service down'); }, prompt: async (_request, agent) => { agent.status = 'running'; } });
  const b = goalless.agent('session-B');
  goalless.goalsByAgent.set(b, { id: 'G1', revision: 1, phase: 'active', objective: '目标' });
  const back = await goalless.request({ sessionId: 'session-B' });
  assert.deepEqual([back.status, back.rollback.reason], ['rolled_back', 'successor_goal_failed']);
  // 回滚自身被拒（继任会话已经多跑了回合）：如实记录，不重试，保留交接。
  const stuck = host(t, { prompt: async (_request, agent) => { agent.session.log.push({ type: 'turn/start' }, { type: 'turn/start' }); throw new Error('lost'); } });
  stuck.agent('session-C');
  const failed = await stuck.request({ sessionId: 'session-C' });
  assert.deepEqual([failed.status, failed.rollback.status, failed.rollback.refused], ['handed_over_with_issues', 'rejected', 'successor_active']);
  assert.equal(failed.checks.delivered, 'failed:lost');
  assert.equal(stuck.aliases.successor('session-C'), failed.to);
});

test('auto hand-over decisions honour mode, idleness, links, cooldown, the startup delay and one automatic hand-over a day', async () => {
  const { autoHandoverStep, AUTO_HANDOVER_DEFAULTS } = await import('./handover.mjs');
  const now = Date.parse('2026-11-17T12:00:00Z');
  const hours = (n) => new Date(now - n * 3_600_000).toISOString();
  const base = { record: {}, messages: 6000, threshold: 5000, suggest: true, idle: true, retired: false, link: undefined, now, uptimeMs: 3_600_000 };
  const step = (over = {}, settings = {}) => autoHandoverStep({ ...base, ...over, settings: { ...AUTO_HANDOVER_DEFAULTS, ...settings } });
  assert.equal(AUTO_HANDOVER_DEFAULTS.mode, 'confirm');
  assert.deepEqual(step(), { remind: true, act: 'ask' });
  assert.deepEqual(step({}, { mode: 'off' }), { remind: false, act: null });
  assert.deepEqual(step({}, { mode: 'notify' }), { remind: true, act: null });
  assert.deepEqual(step({}, { mode: 'auto' }), { remind: true, act: 'auto', origin: 'auto' });
  // 任一条件不满足就不问也不交接。
  assert.deepEqual(step({ suggest: false }), { remind: false, act: null });
  assert.deepEqual(step({ retired: true }), { remind: false, act: null });
  assert.deepEqual(step({ idle: false }), { remind: true, act: null });
  // 继任会话：从交接时起涨满一个阈值才触发。
  assert.deepEqual(step({ link: { toMessages: 2000 } }), { remind: false, act: null });
  assert.deepEqual(step({ link: { toMessages: 900 } }), { remind: true, act: 'ask' });
  // 提醒只在首次和每涨 remindStepMessages 条时再来一次。
  assert.equal(step({ record: { remindedMessages: 5500 } }).remind, false);
  assert.equal(step({ record: { remindedMessages: 4000 } }).remind, true);
  // 冷却：拒绝或询问后 cooldownHours 内不再问；过了冷却可以再问。
  assert.equal(step({ record: { declinedAt: hours(11) } }).act, null);
  assert.equal(step({ record: { askedAt: hours(11) } }).act, null);
  assert.equal(step({ record: { declinedAt: hours(13) } }).act, 'ask');
  assert.equal(step({ record: { declinedAt: hours(1) } }, { cooldownHours: 0.5 }).act, 'ask');
  // auto：宿主启动后前 N 分钟不触发；同一会话 24 小时最多一次。
  assert.equal(step({ uptimeMs: 9 * 60_000 }, { mode: 'auto' }).act, null);
  assert.equal(step({ uptimeMs: 9 * 60_000 }, { mode: 'auto', startupDelayMinutes: 5 }).act, 'auto');
  assert.equal(step({ uptimeMs: 9 * 60_000 }).act, 'ask', 'the startup delay only holds back automatic hand-overs');
  assert.equal(step({ record: { autoAt: [hours(23)] } }, { mode: 'auto' }).act, null);
  assert.equal(step({ record: { autoAt: [hours(25)] } }, { mode: 'auto' }).act, 'auto');
  // 用户 quietMinutes 内亲手发过消息：auto 先不交接，过了再交接；询问不受影响；0 关闭这一条。
  assert.equal(AUTO_HANDOVER_DEFAULTS.quietMinutes, 30);
  assert.equal(step({ lastHumanAt: now - 10 * 60_000 }, { mode: 'auto' }).act, null);
  assert.equal(step({ lastHumanAt: now - 31 * 60_000 }, { mode: 'auto' }).act, 'auto');
  assert.equal(step({ lastHumanAt: now - 10 * 60_000 }).act, 'ask');
  assert.equal(step({ lastHumanAt: now - 10 * 60_000 }, { mode: 'auto', quietMinutes: 0 }).act, 'auto');
  // 用户点了停止、还没再发话：auto 不交接，提醒照常；询问不受影响；面板同意过的照常执行。
  assert.deepEqual(step({ userStopped: true }, { mode: 'auto' }), { remind: true, act: null });
  assert.equal(step({ userStopped: true }).act, 'ask');
  assert.equal(step({ userStopped: true, record: { approved: { origin: 'panel' } } }, { mode: 'auto' }).act, 'auto');
});

test('a session the user stopped is not handed over automatically until the stop is lifted', async (t) => {
  const { createAutoHandover, AUTO_HANDOVER_DEFAULTS } = await import('./handover.mjs');
  const h = host(t);
  const agent = h.agent('session-A');
  const submitted = [];
  const auto = createAutoHandover({ directory: h.root, settings: () => ({ ...AUTO_HANDOVER_DEFAULTS, mode: 'auto' }), aliases: h.aliases,
    uptime: () => 3_600_000, submit: (request) => submitted.push(request) });
  const suggestion = { sessionId: agent.id, messages: 20, threshold: 10, suggest: true };
  writeFileSync(h.aliases.file, JSON.stringify({ links: {} }));
  const held = await auto.observe(agent, { ...suggestion, userStopped: true });
  assert.deepEqual([held.act, held.blocked], [null, undefined], 'held only by the stop, not by another condition');
  assert.deepEqual(submitted, []);
  assert.equal((await auto.observe(agent, suggestion)).act, 'auto');
  assert.equal(submitted.length, 1);
});

test('the depth limit blocks automatic hand-over, appears in state and the panel, and leaves manual hand-over available', async (t) => {
  const { createAutoHandover, AUTO_HANDOVER_DEFAULTS } = await import('./handover.mjs');
  const h = host(t);
  const from = h.agent('session-A');
  const first = await h.request({ sessionId: from.id });
  const successor = h.agents.get(first.to);
  const settings = { ...AUTO_HANDOVER_DEFAULTS, mode: 'auto', maxChainDepth: 1 };
  const submitted = [];
  const auto = createAutoHandover({ directory: h.root, settings: () => settings, aliases: h.aliases, uptime: () => 3_600_000,
    submit: (request) => submitted.push(request) });
  const suggestion = { sessionId: successor.id, messages: 20, threshold: 10, suggest: true };
  const step = await auto.observe(successor, suggestion);
  assert.equal(step.act, null);
  assert.match(step.blocked, /已交接 1 次，达到自动交接上限 1 次/);
  assert.deepEqual(submitted, []);
  assert.equal(entriesAt(path.join(h.root, 'auto-handover.json')).sessions[successor.id].blocked, step.blocked);
  const { threshold, ...tracked } = suggestion;
  assert.equal(auto.snapshot([tracked], threshold).suggestions[0].blocked, step.blocked);
  assert.equal(auto.snapshot([tracked], tracked.messages).suggestions[0].blocked, undefined);
  settings.maxChainDepth = 0;
  assert.equal((await auto.observe(successor, suggestion)).act, 'auto');
  assert.equal(submitted.length, 1);
  settings.maxChainDepth = 1;
  assert.equal((await h.request({ sessionId: successor.id, origin: 'panel' })).status, 'handed_over');
});

test('missing links allow panel initialization but unreadable links refuse every hand-over', async (t) => {
  const { createAutoHandover, AUTO_HANDOVER_DEFAULTS } = await import('./handover.mjs');
  for (const [label, broken] of [['missing', undefined], ['malformed JSON', '{'], ['invalid link map', '{"links":[]}']]) {
    await t.test(label, async (t) => {
      const h = host(t);
      const agent = h.agent('session-A');
      const suggestion = { sessionId: agent.id, messages: 20, threshold: 10, suggest: true };
      const settings = { ...AUTO_HANDOVER_DEFAULTS, mode: 'auto' };
      const submitted = [];
      const auto = createAutoHandover({ directory: h.root, settings: () => settings, aliases: h.aliases, uptime: () => 3_600_000,
        submit: (request) => submitted.push(request) });
      if (broken !== undefined) writeFileSync(h.aliases.file, broken);
      for (let i = 0; i < 2; i++) {
        const step = await auto.observe(agent, suggestion);
        assert.equal(step.act, null);
        assert.match(step.blocked, /交接链接状态不可读/);
        assert.equal(auto.snapshot([suggestion]).suggestions[0].blocked, step.blocked);
      }
      assert.deepEqual(submitted, []);
      assert.equal((await h.request({ sessionId: agent.id, origin: 'auto' })).reason, 'links_unreadable');
      const panel = await h.request({ sessionId: agent.id, origin: 'panel' });
      if (broken !== undefined) {
        assert.equal(panel.status, 'refused');
        assert.equal(panel.reason, 'links_unreadable');
        assert.match(panel.error, /交接状态不可读/);
        assert.equal(readFileSync(h.aliases.file, 'utf8'), broken);
        return;
      }
      assert.equal(panel.status, 'handed_over');
      const fresh = h.agent('session-B');
      assert.deepEqual(h.aliases.predecessors(fresh.id), []);
      const step = await auto.observe(fresh, { ...suggestion, sessionId: fresh.id });
      assert.equal(step.origin, 'auto');
      assert.equal(step.blocked, undefined);
      assert.deepEqual(submitted.map(({ sessionId }) => sessionId), [fresh.id]);
    });
  }
});

test('the automatic interval follows a chain even through a manual hand-over and a new controller instance', async (t) => {
  const { createAutoHandover, AUTO_HANDOVER_DEFAULTS } = await import('./handover.mjs');
  const h = host(t);
  const a = h.agent('session-A');
  writeFileSync(h.aliases.file, '{"links":{}}');
  const settings = { ...AUTO_HANDOVER_DEFAULTS, mode: 'auto' };
  let now = Date.now() - 5 * 3_600_000; // 请求可能在宿主处理前已等待了数小时。
  const options = { directory: h.root, settings: () => settings, aliases: h.aliases, now: () => now, uptime: () => 3_600_000 };
  const auto = createAutoHandover(options);
  const suggestion = { messages: 20, threshold: 10, suggest: true };
  assert.equal((await auto.observe(a, suggestion)).origin, 'auto');
  const first = await h.request(entriesAt(path.join(h.root, 'handover-request.json')), { onResult: auto.settled });
  const manual = await h.request({ sessionId: first.to, origin: 'panel' });
  const c = h.agents.get(manual.to);
  const reloaded = createAutoHandover(options);
  now = Date.parse(h.aliases.links()[first.to].at) + 6 * 3_600_000 - 1;
  const step = await reloaded.observe(c, suggestion);
  assert.equal(step.act, null);
  assert.match(step.blocked, /同一会话链自动交接至少间隔 6 小时/);
  assert.equal(entriesAt(path.join(h.root, 'auto-handover.json')).sessions[c.id].blocked, step.blocked);
  const unlimited = createAutoHandover({ ...options, settings: () => ({ ...settings, minHoursBetween: 0 }), submit: () => {} });
  assert.equal(unlimited.snapshot([{ ...suggestion, sessionId: c.id }]).suggestions[0].blocked, undefined);
  now++;
  assert.equal((await reloaded.observe(c, suggestion)).origin, 'auto');
  assert.equal(entriesAt(path.join(h.root, 'auto-handover.json')).sessions[c.id].blocked, undefined);
});

test('auto hand-over asks in the panel or submits a request only when the session is idle with no running Codex job', async (t) => {
  const { createAutoHandover, AUTO_HANDOVER_DEFAULTS } = await import('./handover.mjs');
  const root = dir(t);
  const aliases = createAliases(root);
  let clock = Date.parse('2026-11-17T12:00:00Z');
  let settings = { ...AUTO_HANDOVER_DEFAULTS, withRunningJobs: false };
  let running = 1;
  const submitted = [];
  const auto = createAutoHandover({ directory: root, settings: () => settings, aliases, now: () => clock, uptime: () => 3_600_000,
    runningJobs: async () => running, submit: (request) => submitted.push(request) });
  const agent = { id: 'session-A', status: 'idle' };
  const big = { messages: 6000, threshold: 5000, suggest: true };
  // 有 Codex 任务在跑：只提醒，不问。
  await auto.observe(agent, big);
  assert.deepEqual(auto.snapshot().prompts.map((p) => [p.sessionId, p.kind, p.messages]), [['session-A', 'remind', 6000]]);
  running = 0;
  agent.status = 'running';
  await auto.observe(agent, big);
  assert.equal(auto.snapshot().prompts[0].kind, 'remind');
  agent.status = 'idle';
  await auto.observe(agent, big);
  assert.deepEqual(auto.snapshot().prompts.map((p) => p.kind), ['ask']);
  // 同意：记下同意，下一个回合边界按自动交接的流程提交，来源 confirm；提醒随之关闭。
  assert.deepEqual(auto.answer('session-A', true), { scheduled: true });
  assert.deepEqual([submitted, auto.snapshot().prompts, auto.snapshot().scheduled], [[], [], ['session-A']]);
  await auto.observe(agent, big);
  assert.deepEqual(submitted, [{ sessionId: 'session-A', origin: 'confirm', requestedAt: new Date(clock).toISOString() }]);
  assert.deepEqual(auto.snapshot().scheduled, []);
  assert.throws(() => auto.answer('session-A', true), (error) => error.code === 'none');
  // 拒绝：冷却期内不再问；没人理的询问过了冷却期也算过期，可以再问。
  const b = { id: 'session-B', status: 'idle' };
  await auto.observe(b, big);
  auto.answer('session-B', false);
  clock += 11 * 3_600_000;
  await auto.observe(b, { ...big, messages: 6100 });
  assert.deepEqual(auto.snapshot().prompts, []);
  clock += 2 * 3_600_000;
  await auto.observe(b, { ...big, messages: 6200 });
  assert.deepEqual(auto.snapshot().prompts.map((p) => [p.sessionId, p.kind]), [['session-B', 'ask']]);
  clock += 13 * 3_600_000;
  assert.deepEqual(auto.snapshot().prompts, [], 'an unanswered question expires after the cooldown');
  // auto：直接提交来源为 auto 的请求；查任务失败时跳过。
  settings = { ...settings, mode: 'auto' };
  writeFileSync(aliases.file, '{"links":{}}');
  const c = { id: 'session-C', status: 'idle' };
  await auto.observe(c, big);
  assert.deepEqual(submitted.at(-1), { sessionId: 'session-C', origin: 'auto', requestedAt: new Date(clock).toISOString() });
  const count = submitted.length;
  await auto.observe(c, big);
  assert.equal(submitted.length, count, 'at most one automatic hand-over a day');
  const failing = createAutoHandover({ directory: root, settings: () => settings, aliases, now: () => clock, uptime: () => 3_600_000,
    runningJobs: async () => { throw new Error('wsl down'); }, submit: (request) => submitted.push(request) });
  await failing.observe({ id: 'session-D', status: 'idle' }, big);
  assert.equal(submitted.length, count);
  // 已交接出去的会话不再提醒，也不出现在建议列表里。
  aliases.link('session-A', 'session-Z');
  assert.deepEqual(auto.snapshot([{ sessionId: 'session-A', suggest: true }, { sessionId: 'session-E', suggest: true, messages: 7000 }]).suggestions.map((s) => s.sessionId), ['session-E']);
});

test('panel and automatic hand-over requests share the pending-request rule', async (t) => {
  const { submitHandoverRequest } = await import('./handover.mjs');
  const root = dir(t);
  submitHandoverRequest(root, { sessionId: 'session-A', origin: 'auto' });
  assert.throws(() => submitHandoverRequest(root, { sessionId: 'session-B' }), (error) => error.code === 'pending');
  assert.deepEqual(JSON.parse(readFileSync(path.join(root, 'handover-request.json'), 'utf8')), { sessionId: 'session-A', origin: 'auto' });
});

// workspaceRegistry 的替身：方法名与宿主 dsh-workspace 一致（list / attachSession / insertSessionBefore / detachSession /
// pinnedSessionIds / pinSession / unpinSession）。
function workspaceRegistry(entries, pinned = [], { pin = true, attachError } = {}) {
  const list = entries.map(({ id, title, sessionIds }) => ({ id, title, sessionIds: [...sessionIds],
    async attachSession(sid) { if (attachError) throw new Error(attachError); if (!this.sessionIds.includes(sid)) this.sessionIds = [sid, ...this.sessionIds]; },
    async insertSessionBefore(sid, before) { const rest = this.sessionIds.filter((x) => x !== sid); rest.splice(rest.indexOf(before), 0, sid); this.sessionIds = rest; },
    async detachSession(sid) { this.sessionIds = this.sessionIds.filter((x) => x !== sid); } }));
  return { list: () => list, pinnedSessionIds: pinned,
    ...(pin ? { async pinSession(sid) { pinned.unshift(sid); }, async unpinSession(sid) { pinned.splice(pinned.indexOf(sid), 1); } } : {}) };
}
const titled = (agent, title) => agent.session.log.push({ type: 'session/title', data: { title } });

test('a successor joins the workspace of its predecessor right above it, follows its pin, and leaves on revert only from that workspace', async (t) => {
  const h = host(t);
  const registry = workspaceRegistry([{ id: 'W1', title: 'Seep-Reverse-Lab', sessionIds: ['session-X', 'session-A'] }, { id: 'W2', title: '别的', sessionIds: [] }], ['session-A']);
  const workspaces = () => registry;
  titled(h.agent('session-A'), '继续 AI 编程助手对话');
  const handed = await h.request({ sessionId: 'session-A' }, { workspaces });
  assert.deepEqual([handed.status, handed.steps.workspace, handed.steps.workspaceId, handed.steps.pin, handed.checks.workspace],
    ['handed_over', 'attached', 'W1', 'pinned', 'ok']);
  assert.deepEqual(registry.list()[0].sessionIds, ['session-X', handed.to, 'session-A']);
  assert.deepEqual(registry.pinnedSessionIds, [handed.to, 'session-A']);
  assert.deepEqual([h.aliases.links()[handed.to].workspaceId, h.aliases.links()[handed.to].pinned], ['W1', true]);
  // 继任会话带来源的标题；旧会话改成 [已交接→…]，侧栏里看得出它已停用。
  assert.deepEqual(h.renames, [{ sessionId: handed.to, title: '[交接←A] 继续 AI 编程助手对话' },
    { sessionId: 'session-A', title: `[已交接→${handed.to.slice(8)}] 继续 AI 编程助手对话` }]);
  assert.deepEqual([handed.steps.title, handed.steps.predecessorTitle], ['set', 'set']);
  // 撤回：移出交接放进去的工作区，撤销交接加的置顶；原会话的置顶不动。
  const reverted = await h.request({ revert: { from: 'session-A', to: handed.to } }, { workspaces });
  assert.deepEqual([reverted.steps.workspace, reverted.steps.pin, reverted.steps.predecessorTitle], ['detached', 'unpinned', 'restored']);
  assert.deepEqual(h.renames.at(-1), { sessionId: 'session-A', title: '继续 AI 编程助手对话' });
  assert.deepEqual([registry.list()[0].sessionIds, registry.pinnedSessionIds], [['session-X', 'session-A'], ['session-A']]);
  // 用户后来把继任挪到别的工作区：撤回时不动它。
  const again = await h.request({ sessionId: 'session-A' }, { workspaces });
  await registry.list()[0].detachSession(again.to);
  await registry.list()[1].attachSession(again.to);
  const moved = await h.request({ revert: { from: 'session-A', to: again.to } }, { workspaces });
  assert.deepEqual([moved.steps.workspace, registry.list()[1].sessionIds], ['unchanged', [again.to]]);
  // 认领已有会话同样进原会话的分组，但不改它的标题；只有旧会话改名。
  h.agent('session-C');
  const renamed = h.renames.length;
  const adopted = await h.request({ adopt: { from: 'session-A', to: 'session-C' } }, { workspaces });
  assert.deepEqual([adopted.steps.workspace, adopted.steps.title, h.renames.length], ['attached', undefined, renamed + 1]);
  assert.deepEqual(h.renames.at(-1), { sessionId: 'session-A', title: '[已交接→C] 继续 AI 编程助手对话' });
  assert.deepEqual(registry.list()[0].sessionIds, ['session-X', 'session-C', 'session-A']);
});

test('workspace placement degrades to none, unavailable, failed or a skipped pin without failing the hand-over', async (t) => {
  const { placeInWorkspace } = await import('./handover.mjs');
  assert.deepEqual(await placeInWorkspace(undefined, 'session-A', 'session-B'), { workspace: 'unavailable' });
  assert.deepEqual(await placeInWorkspace(workspaceRegistry([{ id: 'W1', title: 'w', sessionIds: ['session-X'] }]), 'session-A', 'session-B'), { workspace: 'none' });
  assert.deepEqual(await placeInWorkspace(workspaceRegistry([{ id: 'W1', title: 'w', sessionIds: ['session-A'] }], ['session-A'], { pin: false }), 'session-A', 'session-B'),
    { workspace: 'attached', workspaceId: 'W1', pin: 'skipped' });
  const h = host(t);
  h.agent('session-A');
  const failing = workspaceRegistry([{ id: 'W1', title: 'w', sessionIds: ['session-A'] }], [], { attachError: 'cwd mismatch' });
  const result = await h.request({ sessionId: 'session-A' }, { workspaces: () => failing });
  assert.deepEqual([result.steps.workspace, result.checks.workspace, result.status], ['failed:cwd mismatch', 'failed:not_in_workspace', 'handed_over_with_issues']);
  assert.equal(h.aliases.successor('session-A'), result.to, 'a workspace problem never rolls back');
  h.agent('session-U');
  const ungrouped = await h.request({ sessionId: 'session-U' }, { workspaces: () => workspaceRegistry([]) });
  assert.deepEqual([ungrouped.steps.workspace, ungrouped.checks.workspace, ungrouped.status], ['none', 'skipped:ungrouped', 'handed_over']);
});

test('successor titles name the predecessor without nesting hand-over prefixes', async () => {
  const { successorTitle } = await import('./handover.mjs');
  assert.equal(successorTitle('session-0200eab4-1111-2222', '继续 AI 编程助手对话'), '[交接←0200eab4] 继续 AI 编程助手对话');
  assert.equal(successorTitle('session-0200eab4-1111-2222', undefined), '[交接←0200eab4]');
  assert.equal(successorTitle('session-897a5c8a-3333', '[交接←0200eab4] 继续 AI 编程助手对话'), '[交接←897a5c8a] 继续 AI 编程助手对话');
  assert.equal(successorTitle('session-897a5c8a-3333', '[codex-conductor 交接] 本会话接手会话'), '[交接←897a5c8a]');
  assert.equal(successorTitle('session-1234567890', '长'.repeat(60)), `[交接←12345678] ${'长'.repeat(40)}`);
});

test('startup repair puts an old ungrouped successor into the predecessor workspace and retitles it once', async (t) => {
  const { repairLinks, readHandoverHistory } = await import('./handover.mjs');
  const root = dir(t);
  const aliases = createAliases(root);
  aliases.link('session-0200eab4-aaaa', 'session-897a5c8a-bbbb');
  aliases.link('session-old-other', 'session-moved');
  const sessions = { 'session-0200eab4-aaaa': '继续 AI 编程助手对话', 'session-897a5c8a-bbbb': '[codex-conductor 交接]',
    'session-old-other': '另一件事', 'session-moved': '[codex-conductor 交接]' };
  const renames = [];
  const controller = { resolveAgent: async (id) => ({ agent: { id, session: { log: [{ type: 'session/title', data: { title: sessions[id] } }] } } }),
    rename: async (request) => { renames.push(request); sessions[request.sessionId] = request.title; } };
  const registry = workspaceRegistry([{ id: 'W1', title: 'Seep-Reverse-Lab', sessionIds: ['session-0200eab4-aaaa', 'session-old-other'] },
    { id: 'W2', title: '用户挪过去的', sessionIds: ['session-moved'] }]);
  await repairLinks({ registry, controller, aliases, directory: root });
  assert.deepEqual(registry.list()[0].sessionIds, ['session-897a5c8a-bbbb', 'session-0200eab4-aaaa', 'session-old-other']);
  assert.deepEqual(registry.list()[1].sessionIds, ['session-moved'], 'a successor already in another workspace stays there');
  assert.equal(aliases.links()['session-897a5c8a-bbbb'].workspaceId, 'W1');
  assert.deepEqual(renames.map((r) => [r.sessionId, r.title]), [['session-897a5c8a-bbbb', '[交接←0200eab4] 继续 AI 编程助手对话'],
    ['session-moved', '[交接←old-othe] 另一件事']]);
  assert.ok(Object.values(aliases.links()).every((link) => link.repaired));
  assert.deepEqual(readHandoverHistory(root).map((e) => [e.action, e.origin, e.to, e.status]),
    [['repair', 'startup', 'session-897a5c8a-bbbb', 'repaired'], ['repair', 'startup', 'session-moved', 'repaired']]);
  // 第二次加载什么都不做。
  await registry.list()[0].detachSession('session-897a5c8a-bbbb');
  await repairLinks({ registry, controller, aliases, directory: root });
  assert.deepEqual([registry.list()[0].sessionIds.includes('session-897a5c8a-bbbb'), renames.length, readHandoverHistory(root).length], [false, 2, 2]);
});

// 目标循环的替身：pause / resume 与宿主 GoalService 一样改 phase、activation 和 revision。
function goalLoop() {
  const byAgent = new Map();
  const calls = [];
  return { byAgent, calls,
    get: (agent) => byAgent.get(agent),
    pause(agent, ref) { calls.push(['pause', agent.id]); const g = byAgent.get(agent); assert.equal(ref.revision, g.revision);
      const next = { ...g, phase: 'paused', activation: 'disarmed', revision: g.revision + 1 }; byAgent.set(agent, next); return next; },
    resume(agent, ref) { calls.push(['resume', agent.id]); const g = byAgent.get(agent); assert.equal(ref.revision, g.revision);
      const next = { ...g, phase: 'active', activation: 'armed', revision: g.revision + 1 }; byAgent.set(agent, next); return next; } };
}

test('in a goal loop auto hand-over pauses the goal at the idle edge, hands over, and restores the goal with a retry cooldown when it does not', async (t) => {
  const { createAutoHandover, AUTO_HANDOVER_DEFAULTS, RETRY_COOLDOWN_MS } = await import('./handover.mjs');
  const root = dir(t);
  const aliases = createAliases(root);
  writeFileSync(aliases.file, '{"links":{}}');
  const goals = goalLoop();
  const agents = new Map();
  let clock = Date.parse('2026-11-17T12:00:00Z');
  let running = 0;
  let settings = { ...AUTO_HANDOVER_DEFAULTS, mode: 'auto', withRunningJobs: false };
  const submitted = [];
  const auto = createAutoHandover({ directory: root, settings: () => settings, aliases, now: () => clock, uptime: () => 3_600_000,
    runningJobs: async () => running, submit: (request) => submitted.push(request), goals: () => goals, agentOf: (id) => agents.get(id) });
  const session = (id, phase = 'active') => {
    const agent = { id, status: 'idle' };
    agents.set(id, agent);
    goals.byAgent.set(agent, { id: `G-${id}`, revision: 1, phase, activation: phase === 'active' ? 'armed' : 'disarmed', objective: '目标', maxGoalRounds: 10 });
    return agent;
  };
  const big = { messages: 6000, threshold: 5000, suggest: true };
  // 1. 满足条件：空闲事件里同步暂停目标（在 goal 排下一轮之前），再提交交接；交接成功后目标保持暂停。
  const a = session('session-A');
  const observing = auto.observe(a, big);
  assert.equal(goals.byAgent.get(a).phase, 'paused', 'paused before the first await');
  await observing;
  assert.deepEqual(submitted.map((r) => [r.sessionId, r.origin, r.pausedGoal]), [['session-A', 'auto', { id: 'G-session-A' }]]);
  auto.settled({ from: 'session-A', requestedAt: submitted[0].requestedAt, status: 'handed_over' });
  assert.deepEqual([goals.byAgent.get(a).phase, goals.calls], ['paused', [['pause', 'session-A']]]);
  // 2. 空闲后发现有任务在跑：恢复目标（重新武装），30 分钟内不再试。
  const b = session('session-B');
  running = 1;
  await auto.observe(b, big);
  assert.deepEqual([goals.byAgent.get(b).phase, goals.byAgent.get(b).activation], ['active', 'armed']);
  running = 0;
  await auto.observe(b, big);
  assert.equal(submitted.length, 1, 'retry cooldown');
  clock += RETRY_COOLDOWN_MS + 1;
  await auto.observe(b, big);
  assert.equal(submitted.at(-1).sessionId, 'session-B');
  // 交接被拒（例如用户恰好开了新回合）：恢复提前暂停的目标，进入重试冷却。
  auto.settled({ from: 'session-B', requestedAt: submitted.at(-1).requestedAt, status: 'refused', reason: 'turn_running' });
  assert.equal(goals.byAgent.get(b).phase, 'active');
  // 3. 用户手动暂停的目标：不暂停也不恢复，照原来的空闲触发提交。
  const c = session('session-C', 'paused');
  const before = goals.calls.length;
  await auto.observe(c, big);
  auto.settled({ from: 'session-C', requestedAt: submitted.at(-1).requestedAt, status: 'refused', reason: 'jobs_running' });
  assert.deepEqual([submitted.at(-1).sessionId, goals.calls.length, goals.byAgent.get(c).phase], ['session-C', before, 'paused']);
  // 4. confirm 模式询问时不碰目标；同意后在下一个空闲边界按同一流程暂停并交接，来源 confirm。
  settings = { ...settings, mode: 'confirm' };
  const d = session('session-D');
  await auto.observe(d, big);
  assert.deepEqual([auto.snapshot().prompts.find((p) => p.sessionId === 'session-D').kind, goals.byAgent.get(d).phase], ['ask', 'active']);
  auto.answer('session-D', true);
  await auto.observe(d, big);
  assert.deepEqual([submitted.at(-1).sessionId, submitted.at(-1).origin, goals.byAgent.get(d).phase], ['session-D', 'confirm', 'paused']);
});

test('a running turn is due for cutting only when the session would be handed over automatically if it were idle now', async (t) => {
  const { createAutoHandover, AUTO_HANDOVER_DEFAULTS } = await import('./handover.mjs');
  const root = dir(t);
  const aliases = createAliases(root);
  writeFileSync(aliases.file, '{"links":{}}');
  let settings = { ...AUTO_HANDOVER_DEFAULTS, mode: 'auto' };
  const auto = createAutoHandover({ directory: root, settings: () => settings, aliases, uptime: () => 3_600_000, runningJobs: async () => 0, submit: () => {} });
  const running = (id, origin) => ({ id, status: 'running', session: { header: origin ? { origin } : {} } });
  const big = { messages: 6000, threshold: 5000, suggest: true };
  assert.equal(auto.due(running('session-A'), big), true);
  assert.equal(auto.due(running('session-A'), { ...big, suggest: false }), false);
  assert.equal(auto.due(running('session-S', 'subagent'), big), false, 'subagents never hand over');
  assert.equal(auto.due(running('session-A'), { ...big, turnHuman: true }), false, 'a turn the user started is never cut');
  // 24 小时内已自动交接过、已交接出去、或不是 auto 模式：不截断回合。
  writeFileSync(path.join(root, 'auto-handover.json'), JSON.stringify({ sessions: { 'session-B': { autoAt: [new Date().toISOString()] } } }));
  assert.equal(auto.due(running('session-B'), big), false);
  aliases.link('session-C', 'session-C2');
  assert.equal(auto.due(running('session-C'), big), false);
  settings = { ...settings, mode: 'confirm' };
  assert.equal(auto.due(running('session-A'), big), false);
});

test('title repair also covers auto-generated hand-over titles and runs once per link even after an earlier repair', async (t) => {
  const { repairLinks } = await import('./handover.mjs');
  const root = dir(t);
  const aliases = createAliases(root);
  aliases.link('session-0200eab4-aaaa', 'session-897a5c8a-bbbb');
  aliases.link('session-user-from', 'session-user-to');
  aliases.link('session-new-from', 'session-new-to');
  // 0.9.109 已修过工作区的链接：只缺标题修复。
  aliases.annotate('session-897a5c8a-bbbb', { repaired: '2026-11-18T03:00:00.000Z', workspaceId: 'W1' });
  const sessions = { 'session-0200eab4-aaaa': '继续 AI 编程助手对话', 'session-897a5c8a-bbbb': '[codex-conductor 交接] 本会话接手会话 session-0200eab4…',
    'session-user-from': '原标题', 'session-user-to': '我自己起的名字', 'session-new-from': '原标题', 'session-new-to': '[交接←new-from] 原标题' };
  const renames = [];
  const controller = { resolveAgent: async (id) => ({ agent: { id, session: { log: [{ type: 'session/title', data: { title: sessions[id] } }] } } }),
    rename: async (request) => { renames.push(request); sessions[request.sessionId] = request.title; } };
  await repairLinks({ registry: undefined, controller, aliases, directory: root });
  assert.deepEqual(renames, [{ sessionId: 'session-897a5c8a-bbbb', title: '[交接←0200eab4] 继续 AI 编程助手对话' }]);
  assert.ok(Object.values(aliases.links()).every((link) => link.repaired && link.titleRepaired));
  assert.equal(aliases.links()['session-897a5c8a-bbbb'].workspaceId, 'W1', 'earlier marks stay');
  await repairLinks({ registry: undefined, controller, aliases, directory: root });
  assert.equal(renames.length, 1, 'once per link');
});

test('a hand-over with running Codex jobs carries them to the successor and lists them; a running turn still refuses', async (t) => {
  const h = host(t);
  const a = h.agent('session-A');
  const startedAt = Date.now() / 1000 - 600;
  const jobs = [{ job_id: 'J-run', execution_status: 'running', started_at: startedAt, context: { task: '重写解析器\n细节' } },
    { job_id: 'J-done', execution_status: 'completed' }];
  const deps = { sessionJobs: async (owner) => (owner === 'session-A' || h.aliases.predecessors(owner).includes('session-A') ? jobs : []) };
  assert.equal((await h.request({ sessionId: 'session-A' }, deps)).reason, 'jobs_running', 'withRunningJobs off keeps the refusal');
  writeFileSync(h.aliases.file, '{"links":{}}');
  const carried = await h.request({ sessionId: 'session-A', origin: 'auto' }, { ...deps, withRunningJobs: true });
  assert.deepEqual([carried.status, carried.running, carried.checks.jobs], ['handed_over', ['J-run'], 'ok']);
  const brief = readFileSync(carried.briefPath, 'utf8');
  assert.match(brief, /仍在运行（这些任务随交接转给本会话：用 codex_status 等待并验收，不要重派；结束通知会转到本会话）：\n  - J-run：重写解析器（已运行 10 分钟）/);
  h.agent('session-B');
  h.agents.get('session-B').status = 'running';
  assert.equal((await h.request({ sessionId: 'session-B' }, { ...deps, withRunningJobs: true })).reason, 'turn_running');
  assert.ok(a);
});

test('lastSuccessor follows a chain of any length and stops on a cycle', async () => {
  const { lastSuccessor } = await import('./handover.mjs');
  const chain = links => ({ successor: id => links[id] });
  const five = chain({ A: 'B', B: 'C', C: 'D', D: 'E' });
  assert.deepEqual(['A', 'B', 'C', 'D', 'E'].map(id => lastSuccessor(five, id)), ['E', 'E', 'E', 'E', undefined]);
  assert.equal(lastSuccessor(chain({ A: 'B', B: 'C', C: 'D', D: 'A' }), 'A'), 'A');
  assert.ok(['B', 'C', 'D'].includes(lastSuccessor(chain({ A: 'B', B: 'C', C: 'D', D: 'B' }), 'A')));
});

test('job notices of a handed-over session go to the last successor and end the old turn without a model step; a revert returns them', async () => {
  const { forwardRetiredNotices, lastSuccessor } = await import('./handover.mjs');
  const links = { 'session-B': { from: 'session-A' }, 'session-C': { from: 'session-B' } };
  const aliases = { successor: (id) => Object.keys(links).find((to) => links[to].from === id) };
  assert.equal(lastSuccessor(aliases, 'session-A'), 'session-C');
  const notice = (id) => ({ id: `m-${id}`, role: 'user', content: [{ type: 'text', text: `background job ${id} completed\n结果` }], source: { kind: 'tool-jobs', form: 'notice' } });
  const jobs = { list: () => [{ id: 'bg-1', kind: 'codex', label: 'Codex 20261118-010203-abcdef · 任务' }, { id: 'bg-2', kind: 'bash', label: 'npm test' }] };
  const received = [];
  const successor = { id: 'session-C', status: 'idle', followup: (m) => received.push(['followup', m]), inject: (m) => received.push(['inject', m]) };
  const resolve = async (id) => (id === 'session-C' ? successor : undefined);
  const agentA = { id: 'session-A' };
  const only = await forwardRetiredNotices({ agent: agentA, messages: [notice('bg-1')], aliases, jobs, resolve });
  assert.deepEqual([only.successor, only.delivered, only.reject], ['session-C', true, true]);
  assert.equal(received[0][0], 'followup');
  assert.equal(received[0][1].source.kind, 'plugin:codex-conductor');
  assert.match(received[0][1].content[0].text, /原会话 session-A 交接前派出的任务已结束[\s\S]*background job bg-1 completed/);
  // 继任正在跑：放进下一步，不另开回合；混着别的输入时照转，但不拦前任这一回合。
  successor.status = 'running';
  const mixed = await forwardRetiredNotices({ agent: agentA, messages: [notice('bg-1'), { id: 'u', source: { kind: 'user' }, content: [] }], aliases, jobs, resolve });
  assert.deepEqual([mixed.reject, received.at(-1)[0]], [false, 'inject']);
  // 非 Codex 的后台任务、没有交接的会话：不管。
  assert.equal(await forwardRetiredNotices({ agent: agentA, messages: [notice('bg-2')], aliases, jobs, resolve }), undefined);
  delete links['session-B'];
  assert.equal(await forwardRetiredNotices({ agent: agentA, messages: [notice('bg-1')], aliases, jobs, resolve }), undefined, 'after a revert the notice stays with the original session');
});

test('a goal-loop session with running jobs is handed over at the idle edge; a new turn retries after two minutes, other failures after thirty', async (t) => {
  const { createAutoHandover, AUTO_HANDOVER_DEFAULTS, TURN_RETRY_COOLDOWN_MS, RETRY_COOLDOWN_MS } = await import('./handover.mjs');
  const root = dir(t);
  const aliases = createAliases(root);
  writeFileSync(aliases.file, '{"links":{}}');
  const goals = goalLoop();
  let clock = Date.parse('2026-11-18T03:34:46Z');
  const submitted = [];
  let checked = 0;
  const auto = createAutoHandover({ directory: root, settings: () => ({ ...AUTO_HANDOVER_DEFAULTS, mode: 'auto' }), aliases, now: () => clock, uptime: () => 3_600_000,
    runningJobs: async () => { checked++; return 1; }, submit: (request) => submitted.push(request), goals: () => goals, agentOf: () => agent });
  const agent = { id: 'session-4175cc7a', status: 'idle' };
  goals.byAgent.set(agent, { id: 'G', revision: 1, phase: 'active', activation: 'armed' });
  const big = { messages: 16800, threshold: 5000, suggest: true };
  await auto.observe(agent, big);
  assert.deepEqual([submitted.length, checked, goals.byAgent.get(agent).phase], [1, 0, 'paused'], 'running jobs no longer block the hand-over');
  auto.settled({ from: agent.id, requestedAt: submitted[0].requestedAt, status: 'refused', reason: 'turn_running' });
  const record = () => JSON.parse(readFileSync(path.join(root, 'auto-handover.json'), 'utf8')).sessions[agent.id];
  assert.equal(Date.parse(record().retryAfter) - clock, TURN_RETRY_COOLDOWN_MS);
  assert.equal(goals.byAgent.get(agent).phase, 'active', 'the paused goal is restored');
  clock += TURN_RETRY_COOLDOWN_MS + 1;
  await auto.observe(agent, big);
  auto.settled({ from: agent.id, requestedAt: submitted[1].requestedAt, status: 'refused', reason: 'successor_unavailable' });
  assert.equal(Date.parse(record().retryAfter) - clock, RETRY_COOLDOWN_MS);
});

test('a session bound to LoopX hands its LoopX thread binding to the successor, starts it with /loopx and builds no native goal', async (t) => {
  // 一份假的 LoopX 绑定表：线程 → 目标/代理，按 CLI 的三个子命令读写。
  const cli = (bound, { failBind } = {}) => {
    const calls = [];
    const loopx = async (args, cwd) => {
      calls.push([args[0], args[args.indexOf('--thread-id') + 1], cwd]);
      const id = args[args.indexOf('--thread-id') + 1];
      if (args[0] === 'resolve-agent-thread') return bound.has(id) ? { ok: true, status: 'bound', ...bound.get(id) } : { ok: true, status: 'missing' };
      if (args[0] === 'unbind-agent-thread') { bound.delete(id); return { ok: true, changed: true }; }
      if (failBind?.(id)) return { ok: false };
      bound.set(id, { goal_id: args[args.indexOf('--goal-id') + 1], agent_id: args[args.indexOf('--agent-id') + 1] });
      return { ok: true, changed: true };
    };
    return { loopx, calls };
  };
  const pair = { goal_id: 'goal-1', agent_id: 'agent-1' };
  const continuation = userEvent('continue', 2, 'loopx-continuation');

  // LoopX 续跑的会话：绑定挪走，首条消息是 /loopx，不重建原生目标（原来那个暂停着的目标也不重建）。
  const h = host(t);
  const a = h.agent('session-A');
  a.session.log.push(continuation);
  h.goalsByAgent.set(a, { id: 'G1', revision: 1, phase: 'paused', objective: '旧的原生目标' });
  const bound = new Map([['session-A', pair]]);
  const { loopx, calls } = cli(bound);
  const moved = await h.request({ sessionId: 'session-A' }, { loopx });
  assert.deepEqual([moved.status, moved.steps.loopx, moved.steps.successorGoal, moved.checks.goal], ['handed_over', 'moved', 'loopx', 'skipped:loopx']);
  assert.deepEqual([...bound], [[moved.to, pair]]);
  assert.deepEqual(calls.map((c) => c[2]), ['/work/p', '/work/p', '/work/p'], 'the CLI runs in the session directory');
  assert.match(h.prompts[0].content[0].text, /^\/loopx 这是会话交接后的续接.*goal goal-1，agent agent-1/);
  assert.doesNotMatch(h.prompts[0].content[0].text, /按交接单里的目标创建/);
  assert.equal(h.goalsByAgent.get(h.agents.get(moved.to)), undefined);
  assert.deepEqual(h.aliases.links()[moved.to].loopx, { goalId: 'goal-1', agentId: 'agent-1' });
  // 撤回：绑定挪回原会话。
  const reverted = await h.request({ revert: { from: 'session-A', to: moved.to } }, { loopx });
  assert.deepEqual([reverted.status, reverted.steps.loopx, [...bound]], ['reverted', 'restored', [['session-A', pair]]]);

  // 原生目标最近也在推进、但绑着 LoopX 的会话：绑定同样挪走，否则 LoopX 会接着唤醒已交接的会话；不再另建原生目标。
  const mixed = host(t);
  const b = mixed.agent('session-B');
  b.session.log.push(continuation, userEvent('g', 3, 'goal'));
  mixed.goalsByAgent.set(b, { id: 'G1', revision: 1, phase: 'active', objective: '原生目标' });
  const both = new Map([['session-B', pair]]);
  const followed = await mixed.request({ sessionId: 'session-B' }, { loopx: cli(both).loopx });
  assert.deepEqual([followed.steps.loopx, followed.steps.successorGoal, [...both]], ['moved', 'loopx', [[followed.to, pair]]]);
  // 没绑 LoopX 的原生目标会话：只查一次绑定，照旧重建原生目标。
  const native = host(t);
  const n = native.agent('session-N');
  n.session.log.push(userEvent('g', 1, 'goal'));
  native.goalsByAgent.set(n, { id: 'G2', revision: 1, phase: 'active', objective: '原生目标' });
  const untouched = cli(new Map());
  const plain = await native.request({ sessionId: 'session-N' }, { loopx: untouched.loopx });
  assert.deepEqual([plain.steps.loopx, plain.steps.successorGoal, untouched.calls.map((c) => c[0])], ['unbound', 'created', ['resolve-agent-thread']]);
  assert.match(native.prompts[0].content[0].text, /^\[codex-conductor 交接\]/);

  // 没绑定、CLI 不可用、继任绑不上：交接照常进行并如实记录；绑不上时绑定还给原会话。
  for (const [name, runner, step, left] of [
    ['unbound', cli(new Map()).loopx, 'unbound', []],
    ['missing cli', async () => { throw new Error('loopx resolve-agent-thread: ENOENT'); }, 'failed:loopx resolve-agent-thread: ENOENT', null],
    ['bind refused', null, 'failed:loopx bind-agent-thread refused', [['session-C', pair]]],
  ]) {
    const x = host(t);
    const c = x.agent('session-C');
    c.session.log.push(continuation);
    const table = new Map([['session-C', pair]]);
    const result = await x.request({ sessionId: 'session-C' }, { loopx: runner ?? cli(table, { failBind: (id) => id !== 'session-C' }).loopx });
    assert.deepEqual([result.status, result.steps.loopx, result.steps.successorGoal], ['handed_over', step, 'none'], name);
    assert.match(x.prompts[0].content[0].text, /^\[codex-conductor 交接\]/, name);
    if (name === 'bind refused') assert.deepEqual([...table], left);
  }

  // 首条消息没送达而自动回滚：绑定也回到原会话。
  const offline = host(t, { prompt: async () => { throw new Error('offline'); } });
  offline.agent('session-D').session.log.push(continuation);
  const table = new Map([['session-D', pair]]);
  const rolled = await offline.request({ sessionId: 'session-D' }, { loopx: cli(table).loopx });
  assert.deepEqual([rolled.status, rolled.rollback.steps.loopx, [...table]], ['rolled_back', 'restored', [['session-D', pair]]]);
});

test('switching auto-continue off escapes the host reload transaction a hot-loaded watcher inherited', async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks');
  const { autoContinueFromSettings, disableAutoContinue, outsideHmr } = await import('./handover.mjs');
  // 宿主 HMR 的 runExclusive：调用方的异步上下文还带着“正在重载”的标记就拒绝，与真正的宿主相同。
  const hmr = { executing: new AsyncLocalStorage() };
  const modes = {};
  const settings = { describe: () => [{ ns: 'auto-continue', value: { sessionModes: modes } }],
    mutate: async (ns, ops) => {
      if (hmr.executing.getStore()) throw new Error('HMR transactions cannot be nested');
      for (const op of ops) modes[op.path[1]] = op.value;
    } };
  // 监视器在热加载那次事务里建好，之后的通知（这里用 setTimeout 模拟）都继承这个上下文。
  const later = (fn) => hmr.executing.run(true, () => new Promise((resolve) => setTimeout(() => resolve(fn()), 1)));
  assert.match((await later(() => disableAutoContinue(autoContinueFromSettings(settings), 'session-A'))).autoContinue, /^failed:HMR transactions cannot be nested/);
  assert.deepEqual(await later(() => disableAutoContinue(autoContinueFromSettings(settings, outsideHmr(hmr)), 'session-A')),
    { autoContinue: 'disabled', previous: null });
  assert.deepEqual(modes, { 'session-A': 'off' });
  // 没有 HMR 服务时照常直接写。
  assert.deepEqual(await disableAutoContinue(autoContinueFromSettings(settings, outsideHmr(undefined)), 'session-B'), { autoContinue: 'disabled', previous: null });
});

test('a session whose last 20 requests stay large after compression is flagged even with few messages', async (t) => {
  const { createHistoryTracker, autoHandoverStep, AUTO_HANDOVER_DEFAULTS } = await import('./handover.mjs');
  const root = dir(t);
  let floorLimit = 190_000;
  const tracker = createHistoryTracker({ directory: root, threshold: () => 2000, contextThreshold: () => floorLimit, writeEveryMs: 0 });
  const request = (input, cached) => ({ type: 'assistant/message', data: { usage: { inputTokens: input, cacheReadTokens: cached } } });
  const log = [];
  const agent = { id: 'session-A', session: { log } };
  for (let i = 0; i < 19; i++) log.push(request(5_000, 200_000 + i));
  // 不满 20 次请求不下结论。
  const early = tracker.observe(agent);
  assert.deepStrictEqual(early, { messages: 19, threshold: 2000, suggest: false, contextThreshold: 190_000, contextFull: false });
  // codex_runtime returns this object; DSH rejects any value that does not survive a JSON round trip (session 9085ef0a, 12-01).
  assert.deepStrictEqual(JSON.parse(JSON.stringify(early)), early);
  log.push(...compressionEvents(), request(1_000, 195_000));
  assert.deepEqual(tracker.observe(agent), { messages: 21, threshold: 2000, suggest: true, floor: 196_000, contextThreshold: 190_000, contextFull: true });
  // 一次压缩把上下文降下来，窗口里就有了低点。
  log.push(request(2_000, 100_000));
  assert.equal(tracker.observe(agent).contextFull, false);
  tracker.flush();
  assert.equal(JSON.parse(readFileSync(path.join(root, 'history-status.json'), 'utf8')).sessions['session-A'].floor, 102_000);
  const sub = { id: 'session-S', session: { header: { origin: 'subagent' }, log: Array.from({ length: 20 }, () => request(1_000, 220_000)) } };
  assert.deepEqual(tracker.observe(sub), { messages: 20, threshold: 2000, suggest: false });
  floorLimit = 0;
  assert.deepEqual(tracker.observe(agent), { messages: 22, threshold: 2000, suggest: false });
  // 继任会话按消息数要从交接时起再涨满一个阈值；上下文地板触发不受这个限制。
  const now = Date.parse('2026-11-22T06:00:00Z');
  const base = { settings: { ...AUTO_HANDOVER_DEFAULTS, mode: 'auto' }, record: {}, messages: 800, threshold: 2000, suggest: true,
    idle: true, retired: false, link: { toMessages: 0 }, now, uptimeMs: 3_600_000 };
  assert.deepEqual(autoHandoverStep(base), { remind: false, act: null });
  assert.deepEqual(autoHandoverStep({ ...base, contextFull: true }), { remind: true, act: 'auto', origin: 'auto' });
});

const largeContextRequest = () => ({ type: 'assistant/message', data: { usage: { inputTokens: 10_000, cacheReadTokens: 190_000 } } });
const compressionEvents = (text = '[Compressed m00001–m00020 → 1 block(s), ~10000 tokens saved.]', { name = 'compress', isError = false } = {}) => [
  { type: 'tool/call', data: { callId: 'compress-1', name } },
  { type: 'tool/result', data: { message: { toolCallId: 'compress-1', isError, content: [{ type: 'text', text }] } } },
];

test('context handover requires successful compression in the 20-request floor window', async (t) => {
  const { createHistoryTracker } = await import('./handover.mjs');
  const tracker = createHistoryTracker({ directory: dir(t), threshold: () => 0, contextThreshold: () => 190_000 });
  const log = Array.from({ length: 20 }, largeContextRequest);
  const agent = { id: 'session-A', session: { log } };
  assert.equal(tracker.observe(agent).floor, 200_000);
  assert.equal(tracker.observe(agent).contextFull, false, 'steady high usage alone proves no compression');
  log.push(...compressionEvents());
  assert.equal(tracker.observe(agent).contextFull, false, 'wait for usage measured after the fold');
  log.push(largeContextRequest());
  assert.equal(tracker.observe(agent).contextFull, true);
  log.push(...Array.from({ length: 19 }, largeContextRequest));
  assert.equal(tracker.observe(agent).contextFull, true, 'the first request in the window still follows compression');
  log.push(largeContextRequest());
  assert.equal(tracker.observe(agent).contextFull, false, 'compression ages out after 20 requests');
  assert.equal(tracker.observe({ ...agent, session: { log: [...log] } }).contextFull, false, 'reloading the full history has the same window');
});

test('failed, refused, no-op and unrelated compression lookalikes do not enable context handover', async (t) => {
  const { createHistoryTracker } = await import('./handover.mjs');
  const success = compressionEvents()[1];
  const cases = [
    compressionEvents('[Compression FAILED: Nothing compressed.]'),
    compressionEvents('[Compression refused: no net shrink.]'),
    compressionEvents('[Compression no-op: nothing was folded and nothing failed]'),
    compressionEvents(undefined, { isError: true }),
    compressionEvents(undefined, { name: 'read' }),
    compressionEvents('[Compressed conversation section] quoted summary'),
    compressionEvents('[Compressed m00001–m00020 → 0 block(s), ~0 tokens saved.]'),
    [success],
    [compressionEvents()[0]],
    [{ type: 'assistant/message', data: { message: { content: success.data.message.content } } }],
    [{ type: 'compaction/start', data: { compactionId: 'c1' } }],
    [{ type: 'compaction/summary', data: { compactionId: 'c1', summary: [] } }],
    [{ type: 'compaction/end', data: { compactionId: 'c1', error: [{ message: 'summary failed' }] } }],
  ];
  for (const events of cases) {
    const tracker = createHistoryTracker({ directory: dir(t), threshold: () => 0, contextThreshold: () => 190_000 });
    const log = [largeContextRequest(), ...events, ...Array.from({ length: 19 }, largeContextRequest)];
    const observed = tracker.observe({ id: 'session-A', session: { log } });
    assert.equal(observed.contextFull, false, JSON.stringify(events));
    assert.equal(observed.suggest, false);
  }
});

test('successful native compaction permits context handover while message-count suggestions stay independent', async (t) => {
  const { createHistoryTracker } = await import('./handover.mjs');
  const tracker = createHistoryTracker({ directory: dir(t), threshold: () => 2000, contextThreshold: () => 190_000 });
  const log = [largeContextRequest(), { type: 'compaction/end', data: { compactionId: 'c1', turn: null } },
    ...Array.from({ length: 19 }, largeContextRequest)];
  const agent = { id: 'session-A', session: { log } };
  assert.equal(tracker.observe(agent).contextFull, true);
  log.length = 0;
  log.push(...Array.from({ length: 20 }, largeContextRequest));
  assert.equal(tracker.observe(agent).contextFull, false, 'a truncated log loses the old compression');
  log.push(...Array.from({ length: 2000 }, () => ({ type: 'user/message', data: {} })));
  const observed = tracker.observe(agent);
  assert.equal(observed.contextFull, false);
  assert.equal(observed.suggest, true, 'message threshold still works without compression');
});

test('an input-plus-cache drop without compression does not enable context handover', async (t) => {
  const { createHistoryTracker, autoHandoverStep, AUTO_HANDOVER_DEFAULTS } = await import('./handover.mjs');
  const tracker = createHistoryTracker({ directory: dir(t), threshold: () => 0, contextThreshold: () => 190_000 });
  const log = Array.from({ length: 20 }, largeContextRequest);
  const agent = { id: 'session-A', session: { log } };
  assert.equal(tracker.observe(agent).contextFull, false);
  log.push({ type: 'assistant/message', data: { usage: { inputTokens: 10_001, cacheReadTokens: 189_998 } } });
  const observed = tracker.observe(agent);
  assert.equal(observed.floor, 199_999);
  assert.equal(autoHandoverStep({ ...observed, settings: { ...AUTO_HANDOVER_DEFAULTS, mode: 'auto' },
    idle: true, now: Date.parse('2026-11-26T12:00:00Z'), uptimeMs: 3_600_000 }).act, null);
  assert.equal(observed.contextFull, false, 'a one-token drop is not evidence of compression');
  assert.equal(createHistoryTracker({ threshold: () => 0, contextThreshold: () => 190_000 })
    .observe({ ...agent, session: { log: [...log] } }).contextFull, false, 'full-history replay matches incremental observation');
});

test('a one-token input drop after failed compress does not enable context handover', async (t) => {
  const { createHistoryTracker, autoHandoverStep, AUTO_HANDOVER_DEFAULTS } = await import('./handover.mjs');
  const tracker = createHistoryTracker({ directory: dir(t), threshold: () => 0, contextThreshold: () => 190_000 });
  const log = [...Array.from({ length: 20 }, largeContextRequest),
    ...compressionEvents('[Compression FAILED: Nothing compressed.]', { isError: true }),
    { type: 'assistant/message', data: { usage: { inputTokens: 9_999, cacheReadTokens: 190_000 } } }];
  const observed = tracker.observe({ id: 'session-A', session: { log } });
  assert.equal(observed.floor, 199_999);
  assert.equal(autoHandoverStep({ ...observed, settings: { ...AUTO_HANDOVER_DEFAULTS, mode: 'auto' },
    idle: true, now: Date.parse('2026-11-26T12:00:00Z'), uptimeMs: 3_600_000 }).act, null);
  assert.equal(observed.contextFull, false);
});

test('monotonic input-plus-cache growth past 190000 does not enable context handover', async (t) => {
  const { createHistoryTracker } = await import('./handover.mjs');
  const tracker = createHistoryTracker({ directory: dir(t), threshold: () => 0, contextThreshold: () => 190_000 });
  const log = Array.from({ length: 40 }, (_, i) => ({ type: 'assistant/message', data: { usage: { inputTokens: 180_000 + i * 1000, cacheReadTokens: 0 } } }));
  const agent = { id: 'session-A', session: { log } };
  assert.equal(tracker.observe(agent).floor, 200_000);
  assert.equal(tracker.observe(agent).contextFull, false);
  log.push({ type: 'assistant/message', data: { usage: { inputTokens: 1, cacheReadTokens: 218_999 } } });
  assert.equal(tracker.observe(agent).contextFull, false, 'moving input into cache with the same total is not shrinking');
});

test('an input drop does not refresh compression after it leaves the 20-request window', async (t) => {
  const { createHistoryTracker } = await import('./handover.mjs');
  const tracker = createHistoryTracker({ directory: dir(t), threshold: () => 0, contextThreshold: () => 190_000 });
  const log = [largeContextRequest(), ...compressionEvents(), ...Array.from({ length: 20 }, largeContextRequest)];
  const agent = { id: 'session-A', session: { log } };
  assert.equal(tracker.observe(agent).contextFull, true, 'the first request in the window follows successful compression');
  log.push({ type: 'assistant/message', data: { usage: { inputTokens: 9_999, cacheReadTokens: 190_000 } } });
  assert.equal(tracker.observe(agent).floor, 199_999);
  assert.equal(tracker.observe(agent).contextFull, false, 'an input drop cannot refresh expired compression evidence');
});

test('the old session writes a hand-over summary in a tool-less turn after its goal is paused and before any successor exists', async (t) => {
  const { summarizing, summaryStepRejected, SUMMARY_MAX_STEPS } = await import('./handover.mjs');
  const h = host(t);
  const a = h.agent('session-A');
  h.goalsByAgent.set(a, { id: 'G1', revision: 1, phase: 'active', objective: '把迁移做完', roundsStarted: 2, maxGoalRounds: 10 });
  a.session.log.push(userEvent('第三章用术语表里的译名', 1), { type: 'turn/start', data: { turn: 8 } },
    { type: 'assistant/message', time: 1, data: { turn: 8, message: { content: [{ type: 'text', text: '第二章已改完' }] } } },
    { type: 'turn/end', time: 1, data: { turn: 8, reason: { kind: 'completed' } } });
  const sent = [];
  a.followup = (message) => {
    sent.push(message);
    // 发提示时：目标已暂停、还没建继任会话和链接（等摘要时宿主重启不会留下没有交接单的继任），且记在 summarizing 里。
    assert.deepEqual([h.goalsByAgent.get(a).phase, h.aliases.successor('session-A'), h.agents.has('session-N1'), summarizing.has('session-A')],
      ['paused', undefined, false, true]);
    a.session.log.push({ type: 'turn/start', data: { turn: 9 } }, { type: 'user/message', time: 2, data: { id: message.id, content: message.content, source: message.source } },
      { type: 'assistant/message', time: 3, data: { turn: 9, message: { content: [{ type: 'text', text: '1. 用户要什么：迁移完，第三章用术语表译名。' }] } } },
      { type: 'turn/end', time: 4, data: { turn: 9, reason: { kind: 'completed' } } });
  };
  const result = await h.request({ sessionId: 'session-A' }, { summaryMinutes: 1, summaryOptions: { pollMs: 5 } });
  assert.deepEqual([result.status, result.steps.summary, summarizing.has('session-A')], ['handed_over', 'written', false]);
  assert.deepEqual(sent[0].source, { kind: 'user', via: 'codex-conductor-handover-summary' });
  assert.match(sent[0].content[0].text, /^\[codex-conductor 交接摘要\] 本会话即将交接给一个新会话/);
  const brief = readFileSync(result.briefPath, 'utf8');
  assert.deepEqual(brief.match(/^## .*/gm).slice(0, 3), ['## 下一步', '## 旧会话写的交接摘要', '## 目标']);
  assert.match(brief, /## 旧会话写的交接摘要\n旧会话按它的完整上下文在交接前写成[^\n]*\n\n1\. 用户要什么：迁移完，第三章用术语表译名。/);
  // 最后进展是摘要之前的那个回合，不是摘要回合本身。
  assert.match(brief, /最后一个正常结束回合的助手回复[^\n]*\n\n第二章已改完/);
  // 摘要提示不算用户指令。
  assert.deepEqual(entriesAt(result.instructions.file).map(({ text }) => text), ['第三章用术语表里的译名']);

  // 写不出来：到时限后这一回合的后续步骤被拒，交接照常进行并在交接单里注明。
  const b = h.agent('session-B');
  b.followup = () => { b.status = 'running'; };
  const late = await h.request({ sessionId: 'session-B' }, { summaryMinutes: 0.0005, summaryOptions: { pollMs: 5, graceMs: 30 } });
  assert.deepEqual([late.status, late.steps.summary], ['handed_over', 'timeout']);
  assert.match(readFileSync(late.briefPath, 'utf8'), /旧会话没有写出交接摘要（timeout）/);
  assert.equal(summarizing.get('session-B').expired, true, 'kept until the turn ends so its remaining steps and tools stay blocked');
  assert.equal(summaryStepRejected('session-B'), true);
  summarizing.delete('session-B');
  // 步数闸门：最多放行 SUMMARY_MAX_STEPS 步。
  summarizing.set('session-Z', { deadline: Date.now() + 60_000, steps: 0 });
  const verdicts = Array.from({ length: SUMMARY_MAX_STEPS + 1 }, () => summaryStepRejected('session-Z'));
  assert.deepEqual(verdicts, [...Array(SUMMARY_MAX_STEPS).fill(false), true]);
  summarizing.delete('session-Z');
  // 摘要回合之后会话又开始了新回合（例如用户发了话）：不交接，这里暂停的目标恢复。
  const e = h.agent('session-E');
  h.goalsByAgent.set(e, { id: 'GE', revision: 1, phase: 'active', objective: '另一个目标', roundsStarted: 0, maxGoalRounds: 5 });
  e.followup = (message) => {
    e.session.log.push({ type: 'user/message', data: { id: message.id, content: message.content } }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    e.status = 'running';
  };
  const busy = await h.request({ sessionId: 'session-E' }, { summaryMinutes: 1, summaryOptions: { pollMs: 5 } });
  assert.deepEqual([busy.status, busy.reason, busy.steps.summary, busy.steps.predecessorGoal, h.goalsByAgent.get(e).phase, h.aliases.successor('session-E')],
    ['refused', 'turn_running', 'empty:completed', 'resumed', 'active', undefined]);
  e.status = 'idle';
  summarizing.delete('session-E');
  // 关掉（summaryMinutes 0）或宿主没有 followup：不写摘要，结果里不记这一步或记 unavailable。
  const c = h.agent('session-C');
  assert.equal((await h.request({ sessionId: c.id })).steps.summary, undefined);
  assert.equal((await h.request({ sessionId: h.agent('session-D').id }, { summaryMinutes: 1 })).steps.summary, 'unavailable');
});

test('a summary-turn step carrying a user message or task notice is let through and the hand-over is given back', async (t) => {
  const { summarizing, summaryStepRejected } = await import('./handover.mjs');
  const prompt = { source: { kind: 'user', via: 'codex-conductor-handover-summary' } };
  const notice = { id: 'n1', source: { kind: 'tool-jobs' } };
  // 过了时限的摘要回合：只带摘要提示的步骤照旧被拒；带着任务通知的步骤放行（宿主拒绝会丢掉它认领的消息），并退出摘要状态。
  summarizing.set('session-Q', { deadline: Date.now() - 1, steps: 0, expired: true });
  assert.equal(summaryStepRejected('session-Q', undefined, [prompt]), true);
  assert.equal(summaryStepRejected('session-Q', undefined, [prompt, notice]), false);
  assert.equal(summarizing.has('session-Q'), false, 'tools are no longer refused for the turn that now handles the notice');
  // 交接流程：摘要回合中途来了一条用户消息，交接放弃、暂停的目标恢复、不建继任会话。
  const h = host(t);
  const a = h.agent('session-A');
  h.goalsByAgent.set(a, { id: 'G1', revision: 1, phase: 'active', objective: '继续排查', roundsStarted: 0, maxGoalRounds: 5 });
  a.followup = (message) => {
    a.status = 'running';
    a.session.log.push({ type: 'turn/start', data: { turn: 2 } }, { type: 'user/message', data: { id: message.id, content: message.content, source: message.source } });
    setTimeout(() => assert.equal(summaryStepRejected('session-A', undefined, [{ id: 'u1', source: { kind: 'user' } }]), false), 20);
  };
  const result = await h.request({ sessionId: 'session-A' }, { summaryMinutes: 1, summaryOptions: { pollMs: 5 } });
  assert.deepEqual([result.status, result.reason, result.steps.summary, result.steps.predecessorGoal, h.goalsByAgent.get(a).phase, h.aliases.successor('session-A'), summarizing.has('session-A')],
    ['refused', 'turn_running', 'interrupted', 'resumed', 'active', undefined, false]);
});

test('an automatic hand-over of a session without an active goal tells the successor to wrap up and wait for the user', async (t) => {
  for (const goal of [undefined, { id: 'G1', revision: 3, phase: 'complete', objective: '已完成的目标' }]) {
    const h = host(t);
    writeFileSync(h.aliases.file, '{"links":{}}');
    const a = h.agent('session-A');
    if (goal) h.goalsByAgent.set(a, goal);
    const auto = await h.request({ sessionId: 'session-A', origin: 'auto' });
    assert.deepEqual([auto.status, auto.steps.successorGoal], ['handed_over', 'none']);
    assert.equal(h.goalsByAgent.get(h.agents.get(auto.to)), undefined);
    const text = h.prompts[0].content[0].text;
    assert.match(text, /这是插件自动交接，原会话没有在推进的目标[^\n]*处理完待收尾任务后等用户指示/);
    assert.doesNotMatch(text, /按交接单里的目标创建|直接按它推进/);
    assert.match(readFileSync(auto.briefPath, 'utf8'), /## 下一步\n未指定。原会话没有在推进的目标，这次是自动交接：先完成“待收尾”，然后等用户指示/);
  }
  // 用户或规划端自己发起的交接不受影响。
  const manual = host(t);
  manual.agent('session-B');
  await manual.request({ sessionId: 'session-B' });
  assert.match(manual.prompts[0].content[0].text, /按交接单里的目标创建后继续推进/);
});

test('recent instructions come from the whole chain, and archives written by older versions drop hand-over briefs and restart boilerplate', async (t) => {
  const h = host(t);
  const a = h.agent('session-A');
  a.session.log.push(userEvent('只用 Windows 原生工具', 1), userEvent('报告写成中文', 2));
  const first = await h.request({ sessionId: a.id });
  const b = h.agents.get(first.to);
  // 继任会话里用户没打过字：只有交接单（宿主记 rpcId handover-…）和续跑插件的重启话术。
  const delivered = userEvent('[codex-conductor 交接] 本会话接手……', 3);
  delivered.data.source.rpcId = 'handover-1';
  b.session.log.push(delivered, userEvent('继续。宿主在你上一轮运行期间重启了; 从中断处继续', 4));
  // 模拟旧版本写进档案的噪声。
  const file = first.instructions.file;
  writeFileSync(file, JSON.stringify([...entriesAt(file), { text: '[codex-conductor 交接] 旧交接单', at: new Date(3).toISOString() },
    { text: '继续。宿主在你上一轮运行期间重启了; 旧话术', at: new Date(4).toISOString() }]));
  h.aliases.annotate(first.to, { instructions: { root: 'session-A', count: 4 } });
  const second = await h.request({ sessionId: b.id });
  assert.deepEqual(entriesAt(file).map(({ text }) => text), ['只用 Windows 原生工具', '报告写成中文']);
  const brief = readFileSync(second.briefPath, 'utf8');
  assert.match(brief, /## 最近的用户指令（本会话链里人工输入的消息，最近的在前）\n[^\n]*\n- [^\n]*报告写成中文\n- [^\n]*只用 Windows 原生工具/);
  assert.doesNotMatch(brief, /（没有找到）/);
});

test('when the last turn was cut short its final assistant words are listed besides the last completed turn', async () => {
  const { sessionContext, buildBrief } = await import('./handover.mjs');
  const log = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'assistant/message', time: 1, data: { turn: 1, message: { content: [{ type: 'text', text: '上一轮的小结' }] } } },
    { type: 'turn/end', time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'assistant/message', time: 3, data: { turn: 2, message: { content: [{ type: 'text', text: '已派出 746 单，正在等核验' }] } } },
    { type: 'assistant/message', time: 4, data: { turn: 2, message: { content: [{ type: 'reasoning', text: '不可见' }] } } },
    { type: 'turn/end', time: 5, data: { turn: 2, reason: { kind: 'blocked' } } },
  ];
  const context = sessionContext(log);
  assert.deepEqual([context.latest.text, context.progress.text, context.lastTurn.reason], ['已派出 746 单，正在等核验', '上一轮的小结', 'blocked']);
  const brief = buildBrief({ from: 'session-A', to: 'session-B', at: '2026-11-25T07:02:27.000Z', cwd: '/w', since: 0, goal: undefined, jobs: [],
    pending: { unreviewed: [], needsChanges: [] }, context });
  assert.match(brief, /最后一个回合没有正常结束，它最后的助手文字（[^）]*，前 1500 字符）：\n\n已派出 746 单，正在等核验\n[\s\S]*最后一个正常结束回合的助手回复[^\n]*\n\n上一轮的小结/);
  // 正常结束的最后一回合不重复列。
  assert.equal(sessionContext(log.slice(0, 3)).latest, undefined);
});

test('while the old session writes its summary every tool is refused, the retired-session notice is skipped and extra steps end the turn', async (t) => {
  const { summarizing, SUMMARY_MAX_STEPS } = await import('./handover.mjs');
  const appData = dir(t);
  mkdirSync(path.join(appData, 'dsh-codex-conductor'));
  const { apply } = await import('./index.mjs');
  const handlers = {};
  const previous = process.env.LOCALAPPDATA;
  try {
    process.env.LOCALAPPDATA = appData;
    apply({ tools: { register() {}, guard() {} }, on(name, handler) { (handlers[name] ??= []).push(handler); } },
      { workspaces: ['*'], autoVerify: 'off' }, async () => ({ status: 'completed', paths: [] }));
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
  }
  summarizing.set('session-S', { deadline: Date.now() + 60_000, steps: 0 });
  t.after(() => summarizing.delete('session-S'));
  const agent = { id: 'session-S', status: 'running', session: { header: { cwd: '/w' }, log: [] } };
  const [execute] = handlers['tools/execute'];
  const refused = await execute({ name: 'pwsh', arguments: { command: 'dir' }, agent }, async () => ({ value: 'ran' }));
  assert.equal(refused.isError, true);
  assert.match(refused.error.message, /交接前的摘要回合，不调用任何工具/);
  // 第一个 pre-step 处理器是步数闸门：前 SUMMARY_MAX_STEPS 步照常，之后结束回合。
  const [gate] = handlers['agent/pre-step'];
  const kinds = [];
  for (let n = 1; n <= SUMMARY_MAX_STEPS + 1; n++) kinds.push((await gate({ agent, step: n, messages: [] }, async () => ({ kind: 'enter', messages: [] }))).kind);
  assert.deepEqual(kinds, [...Array(SUMMARY_MAX_STEPS).fill('enter'), 'reject']);
  // 其他会话不受影响。
  const other = { ...agent, id: 'session-O' };
  assert.equal((await execute({ name: 'pwsh', arguments: {}, agent: other }, async () => ({ value: 'ran' }))).value, 'ran');
});

test('the history tracker remembers that the user stopped a session until the user speaks, a goal is resumed or created, or the operator asks to resume', async (t) => {
  const { createHistoryTracker } = await import('./handover.mjs');
  const tracker = createHistoryTracker({ directory: dir(t), threshold: () => 0 });
  const log = [{ type: 'turn/start' }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } }];
  const agent = { id: 'session-S', session: { log } };
  assert.equal(tracker.observe(agent).userStopped, true);
  // 任务通知和宿主关闭都不算用户的意思。
  log.push({ type: 'turn/start' }, userEvent('任务完成', 1, 'tool-jobs'), { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'disposed' } } } });
  assert.equal(tracker.observe(agent).userStopped, true);
  log.push({ type: 'goal/change', data: { operation: 'resume' } });
  assert.equal(tracker.observe(agent).userStopped, undefined);
  log.push({ type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } }, userEvent('接着做', 2));
  assert.equal(tracker.observe(agent).userStopped, undefined);
  const relay = userEvent('继续', 3);
  relay.data.source.via = 'codex-conductor';
  log.push({ type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } }, relay);
  assert.equal(tracker.observe(agent).userStopped, undefined);
});

test('after the user stops a session, job notices alone do not wake it; they reach the model with the next human message', async (t) => {
  const appData = dir(t);
  mkdirSync(path.join(appData, 'dsh-codex-conductor'));
  const { apply } = await import('./index.mjs');
  const handlers = {};
  const previous = process.env.LOCALAPPDATA;
  try {
    process.env.LOCALAPPDATA = appData;
    apply({ tools: { register() {}, guard() {} }, on(name, handler) { (handlers[name] ??= []).push(handler); } },
      { workspaces: ['*'], autoVerify: 'off' }, async () => ({ status: 'completed', paths: [] }));
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
  }
  // 按注册顺序串起全部 pre-step 处理器，末端照宿主默认放行。
  const preStep = async (agent, messages) => {
    const run = (i) => (i < handlers['agent/pre-step'].length
      ? handlers['agent/pre-step'][i]({ agent, step: 1, messages }, () => run(i + 1))
      : Promise.resolve({ kind: 'enter', messages }));
    const decision = await run(0);
    if (decision.kind === 'enter') agent.session.log.push(...decision.messages.map(message => ({ type: 'user/message', data: message })));
    return decision;
  };
  const notice = { id: 'n1', role: 'user', content: [{ type: 'text', text: '后台任务 J1 已完成' }], source: { kind: 'tool-jobs', form: 'notice' } };
  const stopped = { id: 'session-S', status: 'running', session: { header: { cwd: '/w' },
    log: [{ type: 'turn/start' }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } }, { type: 'turn/start' }] } };
  assert.equal((await preStep(stopped, [notice])).kind, 'reject');
  const human = { id: 'h1', role: 'user', content: [{ type: 'text', text: '现在什么情况' }], source: { kind: 'user' } };
  const entered = await preStep(stopped, [human]);
  assert.equal(entered.kind, 'enter');
  assert.deepEqual(entered.messages.map((m) => m.id), ['h1', 'n1']);
  assert.deepEqual((await preStep(stopped, [{ ...human, id: 'h2' }])).messages.map((m) => m.id), ['h2'], 'delivered once');
  // 没被用户停止的会话照常被通知叫醒。
  const idle = { id: 'session-I', status: 'running', session: { header: { cwd: '/w' },
    log: [{ type: 'turn/start' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } }, { type: 'turn/start' }] } };
  assert.equal((await preStep(idle, [notice])).kind, 'enter');
});

test('reload preserves notices held by both instances while a successor is resolving', async t => {
  const stateDir = dir(t);
  createAliases(stateDir).link('A', 'B');
  const resolving = Promise.withResolvers(), release = Promise.withResolvers();
  const agent = id => ({ id, status: 'idle', session: { header: { cwd: '/work' }, log: id === 'A' ? [] : [
    { type: 'turn/start', time: 1 }, { type: 'turn/end', time: 2, data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } },
  ] } });
  const services = {
    jobs: { list: () => [{ id: 'job1', kind: 'codex', owner: 'A', label: 'Codex J1', startedAt: 1 }] },
    sessionController: { async resolveAgent(id) { resolving.resolve(); await release.promise; return { agent: agent(id) }; } },
  };
  const load = async version => {
    const { apply } = await import(`./index.mjs?held=${version}`);
    const hooks = [], disposers = [];
    apply({ tools: { register() {}, guard() {} }, get: key => services[key],
      on(name, handler) { if (name === 'agent/pre-step') hooks.push(handler); },
      effect(start) { disposers.push(start()); },
    }, { stateDir, autoVerify: 'off', closeoutGuard: false }, async () => ({ jobs: [], total: 0 }));
    const dispose = () => { for (const stop of disposers.splice(0)) if (typeof stop === 'function') stop(); };
    t.after(dispose);
    return { dispose, step(id, message) {
      const step = { agent: agent(id), step: 1, messages: [message] };
      const run = index => hooks[index] ? hooks[index](step, () => run(index + 1)) : { kind: 'enter', messages: step.messages };
      return run(0);
    } };
  };
  const notice = id => ({ id, role: 'user', source: { kind: 'tool-jobs', form: 'notice' },
    content: [{ type: 'text', text: `background job ${id === 'n1' ? 'job1' : 'job2'} completed` }] });
  const old = await load('old');
  const late = old.step('A', notice('n1'));
  await resolving.promise;
  old.dispose();
  const current = await load('current');
  try { assert.equal((await current.step('C', notice('n2'))).kind, 'reject'); }
  finally { release.resolve(); }
  assert.equal((await late).kind, 'reject');
  const held = JSON.parse(readFileSync(path.join(stateDir, 'held-notices.json'), 'utf8'));
  assert.deepEqual([held.B?.[0].id, held.C?.[0].id], ['n1', 'n2']);
  const human = { id: 'human', source: { kind: 'user' }, content: [] };
  assert.deepEqual((await current.step('B', human)).messages.map(item => item.id), ['human', 'n1']);
  assert.deepEqual((await (await load('next')).step('C', human)).messages.map(item => item.id), ['human', 'n2']);
});

test('the transcript keeps every word of the conversation and leaves out what the host injects', async () => {
  const { renderTranscript } = await import('./handover.mjs');
  const at = (time, type, data) => ({ type, time, data });
  const relay = userEvent('插件代发的消息', 1003);
  relay.data.source.via = 'codex-conductor';
  const brief = userEvent('[codex-conductor 交接] 交接单正文', 1000);
  brief.data.source.rpcId = 'handover-1';
  const { text, user, assistant, tools } = renderTranscript([
    { type: 'session', cwd: '/w' }, brief,
    userEvent('第一条：端口用 48213，\n不要动 legacy 目录', 1001), userEvent('技能目录（宿主注入）', 1002, 'skill-catalog'),
    relay, userEvent('后台任务 J1 已完成', 1004, 'tool-jobs'),
    at(1005, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '好的，端口 48213。' }, { type: 'tool-call', name: 'codex_run' }] } }),
    at(1006, 'tool/call', { callId: 'c1', name: 'codex_run', arguments: JSON.stringify({ task: 'x'.repeat(1000) }) }),
    at(1007, 'tool/result', { message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'y'.repeat(1000) }] } }),
    at(1008, 'tool/call', { callId: 'c2', name: 'ask_user_question', arguments: JSON.stringify({ question: 'q'.repeat(400) }) }),
    at(1009, 'tool/result', { message: { toolCallId: 'c2', content: [{ type: 'text', text: `{"selected":["${'a'.repeat(400)}"]}` }] } }),
  ], { sessionId: 'session-A', title: '迁移', cwd: '/w', at: 'now' });
  for (const part of ['# 会话原文：session-A', '- 标题：迁移', '交接单（插件投递）\n\n[codex-conductor 交接] 交接单正文',
    '1970-01-01T00:00:01.001Z 用户\n\n第一条：端口用 48213，\n不要动 legacy 目录', '插件代发（codex-conductor）\n\n插件代发的消息',
    '任务通知\n\n后台任务 J1 已完成', '助手（回合 1）\n\n好的，端口 48213。', '结果 codex_run（出错）：', 'q'.repeat(400), 'a'.repeat(400)]) {
    assert.ok(text.includes(part), part);
  }
  assert.ok(!text.includes('技能目录'));
  // 普通工具的参数和结果只留开头。
  assert.ok(text.includes('x'.repeat(250)) && !text.includes('x'.repeat(400)) && !text.includes('y'.repeat(400)));
  assert.deepEqual([user, assistant, tools], [1, 1, 2]);
});

test('every predecessor in the chain gets a full transcript the brief points to, older ones backfilled from the session record', async (t) => {
  const reads = [];
  const h = host(t, { readSession: async (id) => { reads.push(id); return { events: h.agents.get(id).session.log }; } });
  const a = h.agent('session-A');
  a.session.log.push(userEvent('早期要求：端口用 48213', 1), { type: 'assistant/message', time: 2, data: { turn: 1, message: { content: [{ type: 'text', text: '记下了，48213。' }] } } });
  const first = await h.request({ sessionId: a.id });
  assert.deepEqual([first.steps.transcripts, first.checks.transcripts, first.transcripts.map((x) => x.sessionId)], ['written', 'ok', ['session-A']]);
  // 0.9.202 之前交接的前任没有原文：下一次交接从宿主的会话记录补写。
  rmSync(first.transcripts[0].file);
  const b = h.agents.get(first.to);
  b.session.log.push(userEvent('新会话里的要求', 3));
  const second = await h.request({ sessionId: b.id });
  assert.deepEqual(reads, ['session-A']);
  assert.deepEqual([second.steps.transcripts, second.checks.transcripts], ['written', 'ok']);
  assert.deepEqual(second.transcripts.map((x) => [x.sessionId, x.user]), [['session-A', 1], [b.id, 1]]);
  assert.ok(readFileSync(second.transcripts[0].file, 'utf8').includes('早期要求：端口用 48213'));
  assert.ok(readFileSync(second.transcripts[1].file, 'utf8').includes('新会话里的要求'));
  // 交接单列出整条链的原文（最近的在前），首条消息提醒先查原文。
  const brief = readFileSync(second.briefPath, 'utf8');
  assert.ok(brief.indexOf(second.transcripts[1].file) < brief.indexOf(second.transcripts[0].file));
  assert.match(brief, /## 旧会话原文[\s\S]*先用 grep 搜关键词，path 逐个填上面的文件/);
  assert.ok(brief.includes(`grep(pattern="关键词", path="${second.transcripts[1].file}")`));
  assert.match(h.prompts.at(-1).content[0].text, /先查原文再回答/);
  // 已有原文的前任不重读。
  const c = h.agents.get(second.to);
  await h.request({ sessionId: c.id });
  assert.deepEqual(reads, ['session-A']);
  // 补写不成时照样交接，交接单写明哪一个没导出。
  const bare = host(t);
  const x = bare.agent('session-X');
  const one = await bare.request({ sessionId: x.id });
  rmSync(one.transcripts[0].file);
  const two = await bare.request({ sessionId: one.to });
  assert.deepEqual([two.status, two.steps.transcripts, two.checks.transcripts], ['handed_over', 'partial:1', 'partial:1']);
  assert.match(readFileSync(two.briefPath, 'utf8'), /session-X：原文没能导出（sessionQuery unavailable）/);
});

test('the transcript section survives when the brief is cut to its limit', async () => {
  const { buildBrief } = await import('./handover.mjs');
  const brief = buildBrief({ from: 'A', to: 'B', at: 'now', cwd: '/w', goal: null, since: 0, note: '', limit: 200,
    jobs: Array.from({ length: 30 }, (_, i) => ({ job_id: `J${i}`, context: { task: '任务'.repeat(50) } })), pending: { unreviewed: [], needsChanges: [] },
    transcripts: [{ sessionId: 'A', file: '/state/handovers/transcript-A.md', user: 3, assistant: 4, first: 't1', last: 't2' }] });
  assert.match(brief, /省略了：/);
  assert.ok(brief.includes('- A（t1 至 t2，用户消息 3 条，助手回复 4 条）：/state/handovers/transcript-A.md'));
});


test('the automatic stop boundary survives human questions and automatic prompts, and only explicit continuation resets it', async (t) => {
  const { createHistoryTracker } = await import('./handover.mjs');
  const tracker = createHistoryTracker({ directory: dir(t), threshold: () => 0 });
  const log = [];
  const agent = { id: 'session-stop-boundary', session: { log } };
  const stop = () => log.push({ type: 'turn/end', time: 2000, data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } });
  stop();
  log.push(userEvent('现在是什么情况', 3000));
  assert.equal(tracker.observe(agent).userStopped, undefined);
  assert.equal(tracker.observe(agent).lastUserStopAt, 2000);
  for (const via of ['codex-conductor-auto-resume', 'codex-conductor-handover-summary']) {
    const message = userEvent('自动提示', 4000);
    message.data.source.via = via;
    log.push(message);
    assert.equal(tracker.allowsAutomatic(agent, 1000), false);
  }
  for (const time of [undefined, NaN, 1000, 2000]) assert.equal(tracker.allowsAutomatic(agent, time), false);
  assert.equal(tracker.allowsAutomatic(agent, 2001), true);
  for (const operation of ['resume', 'create']) {
    log.push({ type: 'goal/change', data: { operation } });
    assert.equal(tracker.allowsAutomatic(agent), true);
    stop();
  }
  const operator = userEvent('操作员要求继续', 5000);
  operator.data.source.via = 'codex-conductor';
  log.push(operator);
  assert.equal(tracker.allowsAutomatic(agent), true);
});


test('forwarded notices on both sides of a successor stop are delivered separately', async () => {
  const { forwardRetiredNotices } = await import('./handover.mjs');
  const notices = ['old', 'new'].map(id => ({ id, source: { kind: 'tool-jobs', form: 'notice' },
    content: [{ type: 'text', text: `background job ${id} completed` }] }));
  const jobs = { list: () => [{ id: 'old', kind: 'codex', label: 'Codex OLD', startedAt: 1000 },
    { id: 'new', kind: 'codex', label: 'Codex NEW', startedAt: 3000 }] };
  const sent = [], held = [];
  const target = { id: 'session-new', status: 'idle', followup: message => sent.push(message) };
  await forwardRetiredNotices({ agent: { id: 'session-old' }, messages: notices, jobs,
    aliases: { successor: id => id === 'session-old' ? target.id : undefined }, resolve: async () => target,
    allowed: async (_agent, job) => job.startedAt > 2000, hold: (_agent, message) => held.push(message) });
  assert.equal(sent.length, 1);
  assert.match(sent[0].content[0].text, /background job new completed/);
  assert.doesNotMatch(sent[0].content[0].text, /background job old completed/);
  assert.equal(held.length, 1);
  assert.match(held[0].content[0].text, /background job old completed/);
});

test('a stop during automatic handover archives rolls back recorded changes without resuming the goal', async (t) => {
  let allowed = true;
  const h = host(t, { readSession: async () => { allowed = false; return { events: [] }; } });
  h.agent('session-older');
  const agent = h.agent('session-A');
  agent.session.log.push({ type: 'session/title', data: { title: '原来的标题' } });
  h.aliases.link('session-older', agent.id);
  h.goalsByAgent.set(agent, { id: 'G1', revision: 1, phase: 'active', objective: '做任务', roundsStarted: 1, maxGoalRounds: 10 });
  let mode = 'on';
  const result = await h.request({ sessionId: agent.id, origin: 'auto' }, { allowed: () => allowed,
    autoContinue: async () => ({ previous: mode, setMode: async value => { mode = value; } }) });
  assert.equal(result.reason, 'user_stopped');
  assert.equal(result.status, 'refused');
  assert.equal(result.rollback.status, 'reverted');
  assert.equal(h.prompts.length, 0);
  assert.equal(h.aliases.successor(agent.id), undefined);
  assert.equal(h.goalsByAgent.get(agent).phase, 'paused');
  assert.equal(agent.session.log.filter(event => event.type === 'session/title').at(-1).data.title, '原来的标题');
  assert.equal(mode, 'on');
});

test('stopping the predecessor during delivery must roll back the automatic handover', async (t) => {
  const { createAutoHandover, createHistoryTracker } = await import('./handover.mjs');
  for (const afterHuman of [false, true]) await t.test(afterHuman ? 'stop followed by a human question' : 'stop', async (t) => {
    const history = createHistoryTracker({ threshold: () => 0 });
    t.after(() => history.flush());
    const h = host(t, { prompt: async (_request, target) => {
      source.session.log.push({ type: 'turn/end', time: 4000, data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } });
      if (afterHuman) source.session.log.push(userEvent('目前如何？', 5000));
      target.session.log.push({ type: 'turn/start', time: 3000 });
      target.status = 'running';
    } });
    const source = h.agent('session-original');
    source.session.log.push({ type: 'turn/end', time: 1000, data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } },
      userEvent('交接这项工作', 2000));
    writeFileSync(h.aliases.file, '{"links":{}}');
    h.goalsByAgent.set(source, { id: 'G1', revision: 1, phase: 'active', objective: 'continue work' });
    const requestedAt = '2026-11-27T00:00:00.000Z';
    const stateFile = path.join(h.root, 'auto-handover.json');
    writeFileSync(stateFile, JSON.stringify({ sessions: { [source.id]: { autoAt: [requestedAt],
      pending: { requestedAt, goal: { id: 'G1', revision: 1 } } } } }));
    const allowed = agent => !history.observe(agent)?.userStopped;
    const result = await h.request({ sessionId: source.id, origin: 'auto', requestedAt }, { allowed });
    assert.equal(h.aliases.successor(source.id), undefined, 'a stop during delivery must detach the successor');
    assert.equal(result.reason, 'user_stopped');
    assert.equal(result.status, 'refused');
    assert.equal(result.rollback.status, 'reverted');
    assert.equal(h.goalsByAgent.get(source).phase, 'paused', 'a later question must not restore the old goal');
    assert.equal(h.goalsByAgent.get(h.agents.get(result.to)), undefined);
    assert.equal(history.observe(source).userStopped, afterHuman ? undefined : true);
    const resume = t.mock.fn(agent => h.goalsByAgent.set(agent, { ...h.goalsByAgent.get(agent), phase: 'active' }));
    const auto = createAutoHandover({ directory: h.root, allowed, agentOf: id => h.agents.get(id),
      goals: () => ({ get: agent => h.goalsByAgent.get(agent), resume }) });
    auto.settled(result);
    assert.equal(resume.mock.callCount(), 0, 'settling the stopped handover must not restore its pending goal');
    assert.equal(h.goalsByAgent.get(source).phase, 'paused');
    assert.equal(entriesAt(stateFile).sessions[source.id].pending, undefined);
  });
});

test('stopping the successor while its handover prompt is running must not create an active goal', async (t) => {
  const { createHistoryTracker } = await import('./handover.mjs');
  for (const afterHuman of [false, true]) await t.test(afterHuman ? 'stop followed by a human question' : 'stop', async (t) => {
    const history = createHistoryTracker({ threshold: () => 0 });
    t.after(() => history.flush());
    const h = host(t, { prompt: async (_request, target) => {
      target.session.log.push({ type: 'turn/start', time: 3000 },
        { type: 'turn/end', time: 4000, data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } });
      if (afterHuman) target.session.log.push(userEvent('目前如何？', 5000));
      target.status = 'idle';
    } });
    const source = h.agent('session-original');
    writeFileSync(h.aliases.file, '{"links":{}}');
    h.goalsByAgent.set(source, { id: 'G1', revision: 1, phase: 'active', objective: 'continue work' });
    const result = await h.request({ sessionId: source.id, origin: 'auto' }, { allowed: agent => !history.observe(agent)?.userStopped });
    const target = h.agents.get(result.to);
    assert.equal(h.goalsByAgent.get(target), undefined, 'the stopped successor must not get a new active goal');
    assert.equal(h.goalsByAgent.get(source).phase, 'paused');
    assert.equal(h.aliases.successor(source.id), target.id);
    assert.equal(result.status, 'handed_over');
    assert.equal(result.steps.successorGoal, 'user_stopped');
    assert.equal(result.checks.goal, 'skipped:user_stopped');
    assert.match(readFileSync(result.briefPath, 'utf8'), /continue work/);
    assert.equal(history.observe(target).userStopped, afterHuman ? undefined : true);
  });
});

// Delivery integrity regressions, scoped to keep the existing fixtures independent.
{
  const { default: test } = await import('node:test');
  const { default: assert } = await import('node:assert/strict');
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { default: path } = await import('node:path');
  const { createAliases, createAutoHandover, AUTO_HANDOVER_DEFAULTS, forwardRetiredNotices, handoverBlocker, handOver, repairLinks, writeJsonAtomic } = await import('./handover.mjs');

  function directory(t) {
    const root = mkdtempSync(path.join(tmpdir(), 'handover-integrity-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return root;
  }
  const notice = id => ({ id: `notice-${id}`, role: 'user', source: { kind: 'tool-jobs', form: 'notice' },
    content: [{ type: 'text', text: `background job ${id} completed\noriginal result` }] });
  function fixture(t) {
    const root = directory(t), aliases = createAliases(root);
    aliases.link('old', 'new');
    const messages = [notice('one')];
    const target = { id: 'new', status: 'idle', inbox: { nextTurn: [], nextStep: [] }, session: { log: [] },
      followup(message) { this.inbox.nextTurn.push(message); }, inject(message) { this.inbox.nextStep.push(message); } };
    return { root, aliases, messages, target, agent: { id: 'old' },
      jobs: { list: () => ['one', 'two'].map(id => ({ id, kind: 'codex', label: `Codex ${id}` })) },
      resolve: async () => target };
  }

  for (const failure of ['missing', 'resolve', 'followup', 'inject', 'allowed']) {
    test(`failed retired notice ${failure} persists original ID and target before consuming`, async t => {
      const f = fixture(t);
      if (failure === 'missing') f.resolve = async () => undefined;
      if (failure === 'resolve') f.resolve = async () => { throw new Error('load failed'); };
      if (failure === 'followup') f.target.followup = () => { throw new Error('inbox write failed'); };
      if (failure === 'inject') { f.target.status = 'running'; f.target.inject = () => { throw new Error('inject failed'); }; }
      if (failure === 'allowed') f.allowed = async () => { throw new Error('history unavailable'); };
      const file = path.join(f.root, 'held-notices.json');
      f.hold = (target, message) => {
        assert.equal(target.id, 'new');
        writeJsonAtomic(file, { [target.id]: [message] });
        return true;
      };
      const result = await forwardRetiredNotices(f);
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { new: f.messages });
      assert.deepEqual(result.consumedIds, ['notice-one']);
      assert.equal(result.held, 1);
      assert.equal(result.delivered, false);
      assert.equal(result.reject, true);
    });
  }

  for (const outcome of ['absent', 'false', 'undefined', 'throws', 'rejects']) {
    test(`failed retired notice is not consumed when persistence is ${outcome}`, async t => {
      const f = fixture(t);
      f.resolve = async () => undefined;
      if (outcome !== 'absent') f.hold = () => {
        if (outcome === 'throws') throw new Error('disk full');
        if (outcome === 'rejects') return Promise.reject(new Error('disk full'));
        return outcome === 'false' ? false : undefined;
      };
      const result = await forwardRetiredNotices(f);
      assert.equal(result.reject, false);
      assert.deepEqual(result.consumedIds, []);
      assert.equal(result.held, 0);
    });
  }

  test('forwarding deduplicates original notice IDs in both inbox queues and committed log', async t => {
    const f = fixture(t);
    const first = await forwardRetiredNotices(f);
    assert.equal(f.target.inbox.nextTurn[0].id, 'notice-one');
    assert.deepEqual(first.consumedIds, ['notice-one']);
    await forwardRetiredNotices(f);
    assert.equal(f.target.inbox.nextTurn.length, 1);
    f.target.inbox.nextStep.push(...f.target.inbox.nextTurn.splice(0));
    await forwardRetiredNotices(f);
    assert.equal(f.target.inbox.nextStep.length, 1);
    f.target.session.log.push({ type: 'user/message', data: f.target.inbox.nextStep.shift() });
    await forwardRetiredNotices(f);
    assert.equal(f.target.inbox.nextTurn.length, 0);
  });

  test('partial and mixed forwarding consumes only safely transferred notice IDs', async t => {
    const f = fixture(t);
    f.messages.push(notice('two'), { id: 'human', source: { kind: 'user' }, content: [] });
    f.target.followup = message => {
      if (message.id === 'notice-two') throw new Error('inbox full');
      f.target.inbox.nextTurn.push(message);
    };
    const result = await forwardRetiredNotices(f);
    assert.equal(result.reject, false);
    assert.deepEqual(result.consumedIds, ['notice-one']);
    assert.deepEqual(f.target.inbox.nextTurn.map(message => message.id), ['notice-one']);
  });

  test('a stopped successor holds the original notice without injecting it', async t => {
    const f = fixture(t), file = path.join(f.root, 'held-notices.json');
    f.allowed = () => false;
    f.hold = (target, message) => { writeJsonAtomic(file, { [target.id]: [message] }); return true; };
    const result = await forwardRetiredNotices(f);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { new: f.messages });
    assert.equal(result.reject, true);
    assert.equal(f.target.inbox.nextTurn.length + f.target.inbox.nextStep.length, 0);
  });

  for (const broken of ['{', '{"links":[]}', '{"links":{"new":null}}', '{"links":{"new":{"from":123}}}', '{"links":{"new":{"from":"new"}}}']) {
    test(`unreadable handover rejects every write source but queries use no handover without a backup: ${broken}`, async t => {
      const root = directory(t), aliases = createAliases(root);
      writeFileSync(aliases.file, broken);
      for (const origin of ['auto', 'panel', 'confirm', 'tool', 'file', undefined]) {
        assert.throws(() => aliases.link('old', 'new', { origin }), /交接状态不可读/);
        assert.equal(readFileSync(aliases.file, 'utf8'), broken);
      }
      for (const write of [() => aliases.annotate('new', { delivered: true }), () => aliases.unlink('old', 'new')]) {
        assert.throws(write, /交接状态不可读/);
        assert.equal(readFileSync(aliases.file, 'utf8'), broken);
      }
      assert.deepEqual(aliases.owners('old'), ['old']);
      assert.equal(aliases.successor('old'), undefined);
      assert.deepEqual(aliases.predecessors('new'), []);
      assert.deepEqual(aliases.links(), {});
      assert.match(aliases.warning(), /无最后完好版本，按无交接判断/);
      assert.equal(await handoverBlocker({ get: () => undefined }, aliases, 'old'), undefined);
      assert.equal(readFileSync(aliases.file, 'utf8'), broken);
      const result = await handOver({ get: () => undefined }, { aliases, directory: root }, { from: 'old', to: 'new', origin: 'panel' });
      assert.equal(result.reason, 'links_unreadable');
      assert.match(result.error, /交接状态不可读/);
      const reverted = await handOver({ get: () => undefined }, { aliases, directory: root }, { revert: { from: 'old', to: 'new' } });
      assert.equal(reverted.reason, 'links_unreadable');
      await repairLinks({ aliases, directory: root });
      assert.equal(readFileSync(aliases.file, 'utf8'), broken, 'startup must neither fail nor replace bad data');
    });
  }

  test('missing handover state can initialize and does not block standalone ownership', t => {
    const aliases = createAliases(directory(t));
    assert.deepEqual(aliases.owners('old'), ['old']);
    aliases.link('old', 'new', { origin: 'panel' });
    assert.deepEqual(aliases.owners('new'), ['new', 'old']);
  });

  test('unreadable handover leaves the automatic status panel available with a blocked reason', async t => {
    const root = directory(t), aliases = createAliases(root);
    writeFileSync(aliases.file, '{');
    const auto = createAutoHandover({ directory: root, aliases, settings: () => ({ ...AUTO_HANDOVER_DEFAULTS, mode: 'auto' }),
      uptime: () => 3_600_000 });
    const suggestion = { sessionId: 'old', messages: 20, threshold: 10, suggest: true };
    const step = await auto.observe({ id: 'old', status: 'idle' }, suggestion);
    assert.equal(step.act, null);
    assert.match(auto.snapshot([suggestion]).suggestions[0].blocked, /不可读/);
  });
}

test('revision 7 uses last-good links for queries while corrupt primary still refuses writes', async t => {
  const warnings = [], root = dir(t), aliases = createAliases(root, { warn: message => warnings.push(message) });
  aliases.link('old', 'new', { toTurns: 0 });
  const snapshot = readFileSync(aliases.file, 'utf8');
  assert.deepEqual(JSON.parse(readFileSync(`${aliases.file}.last-good`, 'utf8')), JSON.parse(snapshot));
  writeFileSync(aliases.file, '{');
  assert.deepEqual(aliases.owners('new'), ['new', 'old']);
  assert.match(aliases.warning(), /交接状态文件不可读，按最后完好版本判断/);
  assert.deepEqual(warnings, ['交接状态文件不可读，按最后完好版本判断']);
  const restarted = createAliases(root);
  assert.equal(restarted.successor('old'), 'new');
  assert.match(restarted.warning(), /最后完好版本/);
  for (const write of [() => restarted.link('other', 'next'), () => restarted.annotate('new', { delivered: true }),
    () => restarted.unlink('old', 'new')]) assert.throws(write, /交接状态不可读/);
  const { handOver } = await import('./handover.mjs');
  assert.equal((await handOver({ get: () => undefined }, { aliases: restarted }, { revert: { from: 'old', to: 'new' }, force: true })).reason, 'links_unreadable');
  assert.equal(readFileSync(aliases.file, 'utf8'), '{');
  assert.equal(readFileSync(`${aliases.file}.last-good`, 'utf8'), snapshot);
  rmSync(`${aliases.file}.last-good`);
  assert.deepEqual(aliases.owners('new'), ['new', 'old'], 'the running instance retains its last good snapshot');
  const empty = createAliases(root);
  assert.deepEqual(empty.owners('new'), ['new']);
  assert.match(empty.warning(), /交接状态文件不可读.*无.*完好.*按无交接/);
  writeFileSync(aliases.file, '{"links":{}}');
  assert.deepEqual(aliases.owners('new'), ['new']);
  assert.equal(aliases.warning(), undefined);
});

test('revision 9 refuses malformed revert counts unless force is explicit', async t => {
  const { handOver } = await import('./handover.mjs');
  for (const toTurns of ['bad', null, -1, 0.5, 9007199254740992]) {
    const aliases = createAliases(dir(t));
    aliases.link('old', 'new', { toTurns, toMessages: 0 });
    const ctx = { get: key => key === 'sessionController' ? {
      resolveAgent: async id => ({ agent: { id, status: 'idle', session: { log: [] } } }),
    } : undefined };
    const request = { revert: { from: 'old', to: 'new' } };
    const result = await handOver(ctx, { aliases }, request);
    assert.equal(result.reason, 'invalid_revert_counts', String(toTurns));
    assert.equal(aliases.successor('old'), 'new');
    assert.equal((await handOver(ctx, { aliases }, { ...request, force: true })).status, 'reverted');
  }
});

test('revision 1 archived successor holds notices without resolving or sending', async t => {
  const { forwardRetiredNotices } = await import('./handover.mjs');
  const aliases = createAliases(dir(t));
  aliases.link('old', 'new');
  let resolves = 0;
  const held = [], message = { id: 'original-id', role: 'user', source: { kind: 'tool-jobs', form: 'notice' },
    content: [{ type: 'text', text: 'background job one completed' }] };
  const args = { agent: { id: 'old' }, aliases, messages: [message],
    jobs: { list: () => [{ id: 'one', kind: 'codex', label: 'Codex one' }] },
    archived: id => id === 'new',
    resolve: async () => { resolves++; return { id: 'new', status: 'idle', followup: () => assert.fail('archived target must not receive') }; },
    hold: (target, notice) => { held.push([target.id, notice]); return true; } };
  const result = await forwardRetiredNotices(args);
  assert.equal(resolves, 0);
  assert.deepEqual(held, [['new', message]]);
  assert.deepEqual([result.held, result.reject], [1, true]);
  const failed = await forwardRetiredNotices({ ...args, hold: () => false });
  assert.deepEqual([failed.held, failed.reject, failed.consumedIds], [0, false, []]);
});
