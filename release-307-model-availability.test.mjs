// node --test --test-timeout=60000 release-307-model-availability.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { poolAccount } from './engines.mjs';

test('poolAccount excludes uncached Helium/Hydrogen-only account from Neon recovery ETA and selection', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-r307-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const poolFile = path.join(dir, 'pool.json');
  const catalogFile = path.join(dir, 'model-catalog.json');
  const freeReset = new Date(Date.now() + 7 * 3600_000).toISOString();
  const ultraReset = new Date(Date.now() + 20 * 3600_000).toISOString();

  writeFileSync(catalogFile, JSON.stringify({
    version: 1,
    accounts: {
      acc_free_cached: {
        models: [
          { id: 'gemini-helium', efforts: ['high'] },
          { id: 'gemini-4-hydrogen', efforts: ['high'] },
        ],
      },
    },
  }));
  writeFileSync(poolFile, JSON.stringify({
    accounts: [
      {
        id: 'acc_free_cached',
        alias: 'free-cached',
        dir: path.join(dir, 'free-cached'),
        enabled: true,
        quotas: {
          google: {
            weeklyFraction: 1,
            description: 'Models within this group: Gemini Helium, Gemini Hydrogen',
          },
        },
      },
      {
        id: 'acc_free_uncached',
        alias: 'free-uncached',
        dir: path.join(dir, 'free-uncached'),
        enabled: true,
        quotas: {
          google: {
            weeklyFraction: 0.02,
            weeklyResetTime: freeReset,
            description: 'Models within this group: Gemini Helium, Gemini Hydrogen',
          },
        },
      },
      {
        id: 'acc_ultra',
        alias: 'ultra',
        dir: path.join(dir, 'ultra'),
        enabled: true,
        quotas: {
          google: {
            remainingFraction: 1,
            weeklyFraction: 0.04,
            weeklyResetTime: ultraReset,
            description: 'Models within this group: Gemini Neon, Gemini Carbon, Gemini Helium, Gemini Hydrogen',
          },
        },
      },
    ],
  }));

  // 1) For Neon, recovery ETA must come from acc_ultra, NOT acc_free_uncached.
  assert.throws(
    () => poolAccount(poolFile, 'gemini-4-neon-high', undefined, { modelCatalog: catalogFile }),
    (err) => {
      assert.equal(err.code, 'NO_ACCOUNT');
      assert.equal(err.retryAt, Date.parse(ultraReset));
      return true;
    },
  );

  // 2) For Hydrogen, acc_free_cached is usable right away.
  const hydrogen = poolAccount(poolFile, 'gemini-4-hydrogen-high', undefined, { modelCatalog: catalogFile });
  assert.equal(hydrogen.id, 'acc_free_cached');
});

test('poolAccount reports quota description models when no account supports requested model and catalog is absent', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-r307-empty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const poolFile = path.join(dir, 'pool.json');
  const catalogFile = path.join(dir, 'missing-catalog.json');
  writeFileSync(poolFile, JSON.stringify({
    accounts: [
      {
        id: 'acc_free_only',
        alias: 'free-only',
        dir: path.join(dir, 'free-only'),
        enabled: true,
        quotas: {
          google: {
            weeklyFraction: 1,
            description: 'Models within this group: Gemini Helium, Gemini Hydrogen',
          },
        },
      },
    ],
  }));

  assert.throws(
    () => poolAccount(poolFile, 'gemini-4-neon-high', undefined, { modelCatalog: catalogFile }),
    (err) => {
      assert.equal(err.code, 'MODEL_UNAVAILABLE');
      assert.match(err.message, /Gemini Helium, Gemini Hydrogen/);
      return true;
    },
  );
});
