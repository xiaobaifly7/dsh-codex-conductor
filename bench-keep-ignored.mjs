import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = mkdtempSync(path.join(tmpdir(), 'conductor-keep-ignored-'));
const repo = path.join(root, 'home');
const slots = ['one', 'two', 'three'].map(name => path.join(root, name));
const links = Array.from({ length: 600 }, (_, index) => `data/ignored-inputs/group-${index}/evidence`);
const ownership = { preserved: new Set(), copies: new Set(), deliver: () => false };

async function measure(label, source) {
  const modulePath = path.join(root, `${label}.mjs`);
  writeFileSync(modulePath, `${source}\nexport { keepIgnored as inspect };\n`);
  const { inspect } = await import(pathToFileURL(modulePath));
  const elapsed = [];
  let maxActive = 0;
  let maxGap = 0;
  for (const slot of slots) {
    let previous = performance.now();
    let active = performance.eventLoopUtilization().active;
    const sample = () => {
      const now = performance.now();
      const current = performance.eventLoopUtilization().active;
      maxActive = Math.max(maxActive, current - active);
      maxGap = Math.max(maxGap, now - previous);
      previous = now;
      active = current;
    };
    const timer = setInterval(sample, 1);
    const start = performance.now();
    try {
      const result = await inspect({ repo, path: slot, links }, { ownership });
      sample();
      elapsed.push(previous - start);
      assert.deepEqual(result, { moved: [] });
    } finally {
      clearInterval(timer);
    }
  }
  const round = value => Number(value.toFixed(2));
  console.log(JSON.stringify({ label, slotsMs: elapsed.map(round), totalMs: round(elapsed.reduce((sum, value) => sum + value)),
    maxActiveMs: round(maxActive), maxGapMs: round(maxGap) }));
}

try {
  const before = execFileSync('git', ['show', `${process.argv[2] || '3b44dd0'}:worktree.mjs`],
    { cwd: new URL('.', import.meta.url), encoding: 'utf8' });
  const after = readFileSync(new URL('./worktree.mjs', import.meta.url), 'utf8');
  for (const slot of slots) {
    execFileSync('git', ['init', '-q', slot]);
    writeFileSync(path.join(slot, '.git/info/exclude'), '/data/\n');
  }
  for (let index = 0; index < 1900; index++) {
    const dir = index < 600 ? links[index] : `data/local-files/batch-${index % 20}/reports`;
    const rel = `${dir}/record-${index}.bin`;
    mkdirSync(path.join(repo, dir), { recursive: true });
    writeFileSync(path.join(repo, rel), 'input');
    for (const slot of slots) {
      mkdirSync(path.join(slot, dir), { recursive: true });
      linkSync(path.join(repo, rel), path.join(slot, rel));
    }
  }
  for (const slot of slots) {
    const files = execFileSync('git', ['-C', slot, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard']);
    assert.equal(files.toString().split('\0').length - 1, 1900);
  }
  console.log(`${process.version} ${process.platform}, 3 slots x 1900 paths, 600 linked prefixes, 1ms sampler`);
  await measure('before', before);
  await measure('after', after);
} finally {
  rmSync(root, { recursive: true, force: true });
}
