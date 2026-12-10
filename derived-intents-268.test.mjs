import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildSessionIntents, createIntentStore } from './intent.mjs';
import { deriveSession } from './derive.mjs';
import { createPurposeStore } from './purpose.mjs';

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'derived-intents-268-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createIntentStore(dir);
  const parent = 'session-parent';
  const child = 'session-child';
  store.open(parent, { utterance: { u: 'u1', text: '修复基础功能', at: new Date().toISOString() } });
  store.open(parent, { utterance: { u: 'u2', text: '检查后续功能', at: new Date().toISOString() }, depends_on: ['I1'] });
  return { dir, store, parent, child };
}

for (const legacy of [false, true]) {
  test(`derived Gemini task uses live and completed records by source session and task identity${legacy ? ' (0.9.267 snapshot)' : ''}`, async t => {
    const { dir, store, parent, child } = fixture(t);
    const live = [{ id: 'g1', session: parent, intent_id: 'I1', output: path.join(dir, 'course.md'), started_at: new Date().toISOString() }];
    const snapshot = (sessionId, activeGeminiWrites = []) => buildSessionIntents({
      sessionId, stateDirectory: dir, intentStore: store, jobs: [], activeQuestions: [], activeGeminiWrites, includeJobIds: true,
    });
    const controller = { create: async () => ({ sessionId: child }), prompt: async () => ({}) };
    const derived = await deriveSession({
      ctx: { get: key => key === 'sessionController' ? controller : null }, from: parent,
      parentAgent: { id: parent, session: { header: {}, log: [] } },
      args: { purpose: '继续课程任务', task: '完成继承任务', context: '跟进原会话正在写的课程' },
      stateDirectory: dir, purposeStore: createPurposeStore(dir), intentStore: store,
      activeGeminiWrites: live, deliverWaitMs: 1,
    });
    assert.equal(derived.session_id, child);
    if (legacy) {
      const saved = store.all();
      for (const intent of saved[child].intents) delete intent.inherited_gemini_writes;
      writeFileSync(store.file, JSON.stringify(saved));
    }
    const running = await snapshot(child, live);
    // Reload the store so the test also verifies persisted task identity.
    const persisted = createIntentStore(dir);
    writeFileSync(path.join(dir, 'gemini-history.jsonl'), JSON.stringify({ ...live[0], status: 'completed', at: new Date().toISOString() }) + '\n');
    const result = await buildSessionIntents({
      sessionId: child, stateDirectory: dir, intentStore: persisted, jobs: [], activeQuestions: [], includeJobIds: true,
      activeGeminiWrites: [
        ...live, // Completion must supersede a stale active entry for the same task.
        { ...live[0], id: 'g2' }, // Same source and intent, but never inherited.
        { ...live[0], session: 'session-other' }, // Same ID in another session.
      ],
    });
    assert.equal(result.intents[0].state, 'done');
    assert.deepEqual(result.job_ids_by_intent.I1, ['gemini-g1']);
    assert.deepEqual(result.job_ids_by_intent.I2, []);
    assert.equal(running.intents[0].job_counts.running, 1, 'must read live task instead of static inherited state');
    assert.deepEqual(running.job_ids_by_intent.I1, ['gemini-g1-run']);
  });
}

function inherit(store, parent, child, snapshot) {
  store.inherit(parent, child, {
    mode: 'derive',
    statesById: new Map(snapshot.intents.map(i => [i.id, i.state])),
    snapshotById: new Map(snapshot.intents.map(i => [i.id, i])),
    inheritedJobIds: Object.values(snapshot.job_ids_by_intent).flat(),
    inheritedJobLinks: snapshot.job_links,
  });
}

for (const relation of ['continuation', 'fallback']) {
  test(`derived intent follows owned ${relation} after inheritance and excludes unrelated jobs`, async t => {
    const { store, parent, child } = fixture(t);
    const jobs = [{
      job_id: 'job-original', status: 'running', started_at: 1,
      context: { owner: parent, write: false, intent_id: 'I1' },
    }];
    const conductor = { list: async args => {
      const owners = [args.owner, ...(args.also_owners ?? [])];
      return { eof: true, jobs: jobs.filter(j => args.owner
        ? owners.includes(j.context.owner) : args.job_ids?.includes(j.job_id)) };
    } };
    const snapshot = sessionId => buildSessionIntents({ sessionId, intentStore: store, conductor, activeQuestions: [], includeJobIds: true });
    inherit(store, parent, child, await snapshot(parent));
    jobs[0].status = 'failed';
    const context = { owner: parent, write: false, intent_id: 'I1',
      ...(relation === 'continuation' ? { continuation: { parent_job_id: 'job-original' } } : { fallback_of: 'job-original' }) };
    jobs.push({ job_id: 'job-retry', status: 'failed', started_at: 2, context });
    jobs.push({ job_id: 'job-passed', status: 'completed', verification_status: 'verified', started_at: 3,
      context: { owner: parent, write: false, continuation: { parent_job_id: 'job-retry' } } });
    assert.equal((await snapshot(parent)).intents[0].state, 'done');
    // Same intent alone, a conflicting intent, and a different owner cannot extend the inherited lineage.
    jobs.push({ job_id: 'unrelated', status: 'running', context: { owner: parent, intent_id: 'I1' } });
    jobs.push({ job_id: 'wrong-intent', status: 'running', parent_job_id: 'job-passed', context: { owner: parent, intent_id: 'I2' } });
    jobs.push({ job_id: 'wrong-owner', status: 'running', parent_job_id: 'job-passed', context: { owner: 'session-other', intent_id: 'I1' } });
    const result = await snapshot(child);
    assert.equal(result.intents[0].state, 'done');
    assert.deepEqual(result.job_ids_by_intent.I1.sort(), ['job-original', 'job-passed', 'job-retry']);
    assert.deepEqual(result.job_ids_by_intent.I2, []);
    assert.deepEqual(result.intents.filter(i => !['done', 'dropped', 'ready_to_merge'].includes(i.state)).map(i => i.id), ['I2']);
  });
}
