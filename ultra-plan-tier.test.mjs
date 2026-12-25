import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { settings as normalizeConfig } from './settings.mjs';
import { geminiArgv, geminiQuotaCap, poolAccounts, engineGuidance } from './engines.mjs';
import { leaseAgyAccount } from './gemini.mjs';

function makePoolFixture(t, { ultraQuotas = {}, ultraEnabled = [true, true], freeWeekly = 0.99 } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-ultra-tier-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const future5h = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
  const futureWeek = new Date(Date.now() + 5 * 86400 * 1000).toISOString();
  const ultra1Quota = {
    remainingFraction: 0.95,
    resetTime: future5h,
    weeklyFraction: 0.65,
    weeklyResetTime: futureWeek,
    ...(ultraQuotas.u1 ?? {}),
  };
  const ultra2Quota = {
    remainingFraction: 0.99,
    resetTime: future5h,
    weeklyFraction: 0.99,
    weeklyResetTime: futureWeek,
    ...(ultraQuotas.u2 ?? {}),
  };
  const freeQuota = {
    remainingFraction: 1.0,
    resetTime: future5h,
    weeklyFraction: freeWeekly,
    weeklyResetTime: futureWeek,
  };
  const poolFile = path.join(dir, 'pool.json');
  const catalogFile = path.join(dir, 'model-catalog.json');
  const pool = {
    primaryAccountId: 'acc_free_1',
    lastActiveAccountId: 'acc_free_1',
    activeAccountIds: { google: 'acc_free_1' },
    accounts: [
      {
        id: 'acc_free_1',
        alias: 'free-one',
        planTier: 'free',
        enabled: true,
        dir: path.join(dir, 'home-free-1'),
        quotas: { google: freeQuota },
      },
      {
        id: 'acc_pro_1',
        alias: 'pro-one',
        planTier: 'pro',
        enabled: true,
        dir: path.join(dir, 'home-pro-1'),
        quotas: { google: freeQuota },
      },
      {
        id: 'acc_ultra_1',
        alias: 'ultra-one',
        planTier: 'ultra',
        enabled: ultraEnabled[0],
        dir: path.join(dir, 'home-ultra-1'),
        quotas: { google: ultra1Quota },
      },
      {
        id: 'acc_ultra_2',
        alias: 'ultra-two',
        planTier: 'ultra',
        enabled: ultraEnabled[1],
        dir: path.join(dir, 'home-ultra-2'),
        quotas: { google: ultra2Quota },
      },
    ],
  };
  const models = [
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-helium', label: 'Gemini Helium', efforts: ['low', 'medium', 'high', 'xhigh'] },
  ];
  const freeModels = [
    { id: 'gemini-helium', label: 'Gemini Helium', efforts: ['low', 'medium', 'high'] },
  ];
  const catalog = {
    accounts: {
      acc_free_1: { models: freeModels },
      acc_pro_1: { models: freeModels },
      acc_ultra_1: { models },
      acc_ultra_2: { models },
    },
  };
  writeFileSync(poolFile, JSON.stringify(pool, null, 2));
  writeFileSync(catalogFile, JSON.stringify(catalog, null, 2));
  return { dir, poolFile, catalogFile, pool };
}

function extractAccountIds(argv) {
  return argv.filter((_, index) => argv[index - 1] === '--agy-account-id');
}

function extractFlag(argv, flag) {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

test('normalizeConfig validates and lowercases gemini.allowedPlanTiers', () => {
  const warnings = [];
  const logger = { warn: (msg) => warnings.push(msg) };
  const cfg = normalizeConfig({
    gemini: {
      command: 'C:\\Users\\apple\\AppData\\Local\\agy\\bin\\agy.exe',
      model: 'gemini-4-neon-high',
      forceModel: false,
      allowedPlanTiers: ['Ultra', 'ultra', ' ULTRA '],
    },
  }, logger);
  assert.deepEqual(cfg.gemini.allowedPlanTiers, ['ultra']);
  assert.equal(cfg.gemini.forceModel, false);
  assert.equal(warnings.length, 0);

  const badWarnings = [];
  const badCfg = normalizeConfig({
    gemini: {
      command: 'C:\\Users\\apple\\AppData\\Local\\agy\\bin\\agy.exe',
      allowedPlanTiers: 'ultra',
    },
  }, { warn: (msg) => badWarnings.push(msg) });
  assert.deepEqual(badCfg.gemini.allowedPlanTiers, []);
  assert.match(badWarnings[0], /allowedPlanTiers/);
});

test('geminiArgv pins ONLY ultra accounts for ALL models (including Helium) when allowedPlanTiers=["ultra"]', (t) => {
  const { poolFile, catalogFile } = makePoolFixture(t);
  const cfg = normalizeConfig({
    defaultEngine: 'gemini',
    lockEngine: true,
    maxGeminiRunningJobs: 18,
    gemini: {
      command: 'C:\\Users\\apple\\AppData\\Local\\agy\\bin\\agy.exe',
      accountPool: poolFile,
      modelCatalog: catalogFile,
      model: 'gemini-4-neon-high',
      forceModel: false,
      forceEffort: true,
      quotaTierCap: true,
      allowedPlanTiers: ['ultra'],
    },
  });

  for (const requested of [undefined, 'gemini-helium-low', 'gemini-helium-high', 'gemini-4-neon-high', 'gemini-4-carbon-high']) {
    let capInfo;
    const argv = geminiArgv(requested ? { model: requested } : {}, cfg, { onQuotaCap: (info) => { capInfo = info; } });
    const ids = extractAccountIds(argv);
    assert.deepEqual(ids.sort(), ['acc_ultra_1', 'acc_ultra_2'], `model=${requested} must pin only ultra accounts`);
    assert.equal(extractFlag(argv, '--model'), requested ?? 'gemini-4-neon-high');
    assert.equal(capInfo.usableCount, 2);
    assert.equal(capInfo.tier, 'healthy');
    assert.equal(capInfo.cap, 18);
  }
  assert.match(engineGuidance(cfg), /可按单传 model 分层指定/);
  assert.match(engineGuidance(cfg), /仅限 ultra 套餐账号/);
});

test('geminiQuotaCap ignores Free/Pro quota and throttles strictly from Ultra accounts', (t) => {
  const tight = makePoolFixture(t, {
    ultraQuotas: {
      u1: { remainingFraction: 0.30, weeklyFraction: 0.35 },
      u2: { remainingFraction: 0.25, weeklyFraction: 0.20 },
    },
    freeWeekly: 0.99,
  });
  const tightCap = geminiQuotaCap(tight.poolFile, 'gemini-helium-high', 18, {
    modelCatalog: tight.catalogFile,
    quotaTierCap: true,
    allowedPlanTiers: ['ultra'],
  });
  assert.equal(tightCap.usableCount, 2);
  assert.equal(tightCap.tier, 'tight');
  assert.equal(tightCap.cap, 8);

  const critical = makePoolFixture(t, {
    ultraQuotas: {
      u1: { remainingFraction: 0.15, weeklyFraction: 0.10 },
      u2: { remainingFraction: 0.12, weeklyFraction: 0.10 },
    },
    freeWeekly: 0.99,
  });
  const criticalCap = geminiQuotaCap(critical.poolFile, 'gemini-helium-high', 18, {
    modelCatalog: critical.catalogFile,
    quotaTierCap: true,
    allowedPlanTiers: ['ultra'],
  });
  assert.equal(criticalCap.usableCount, 2);
  assert.equal(criticalCap.tier, 'critical');
  assert.equal(criticalCap.cap, 3);
});

test('allowedPlanTiers fails closed when all Ultra accounts are disabled or on Free continuation (never falls back to Free)', (t) => {
  const disabled = makePoolFixture(t, { ultraEnabled: [false, false] });
  assert.throws(
    () => poolAccounts(disabled.poolFile, 'gemini-helium-high', undefined, {
      modelCatalog: disabled.catalogFile,
      allowedPlanTiers: ['ultra'],
    }),
    (err) => err.code === 'NO_ACCOUNT' && /账号已停用/.test(err.message),
  );

  const mixed = makePoolFixture(t);
  const freeHome = mixed.pool.accounts[0].dir;
  assert.throws(
    () => poolAccounts(mixed.poolFile, 'gemini-helium-high', freeHome, {
      modelCatalog: mixed.catalogFile,
      allowedPlanTiers: ['ultra'],
    }),
    (err) => err.code === 'NO_ACCOUNT' && err.accountReason === 'plan_tier' && /fresh: true/.test(err.message),
  );
});

test('leaseAgyAccount pins Ultra accounts for Helium and fails over from first Ultra to second Ultra without touching Free', async (t) => {
  const { dir, poolFile, catalogFile } = makePoolFixture(t);
  const requestedIds = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : {};
      if (req.url === '/plugins/agy-link/lease/acquire') {
        requestedIds.push(parsed.accountId ?? null);
        if (parsed.accountId === 'acc_ultra_1') {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 'account_unavailable', error: 'ultra 1 busy' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          leaseId: 'lease-u2',
          ttlMs: 60000,
          account: { id: parsed.accountId, home: path.join(dir, 'home-ultra-2') },
          env: { HOME: path.join(dir, 'home-ultra-2') },
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  writeFileSync(path.join(dir, '.link-endpoint.json'), JSON.stringify({
    url: `http://127.0.0.1:${port}/plugins/agy-link`,
    token: 'test-token',
    pid: process.pid,
  }));

  const lease = await leaseAgyAccount(poolFile, {
    holder: 'test/gemini_write',
    model: 'gemini-helium-high',
    modelCatalog: catalogFile,
    allowedPlanTiers: ['ultra'],
  });
  await lease.release(true);
  assert.deepEqual(requestedIds, ['acc_ultra_1', 'acc_ultra_2']);
  assert.equal(lease.env.HOME, path.join(dir, 'home-ultra-2'));
});
