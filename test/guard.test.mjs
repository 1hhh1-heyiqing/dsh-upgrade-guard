import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const guard = path.join(here, '..', 'guard.mjs');

function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-test-'));
  const prof = path.join(home, 'profiles', 'tp');
  const nm = path.join(prof, 'node_modules');
  fs.mkdirSync(nm, { recursive: true });
  fs.writeFileSync(path.join(prof, 'package.json'), JSON.stringify({
    name: 'dsh-profile-tp', private: true,
    dependencies: { 'old-plugin': '1.0.0', 'new-plugin': '1.0.0', 'peer-plugin': '1.0.0' },
    dsh: { profile: { bundles: ['old-plugin', 'new-plugin', 'peer-plugin', 'ghost-plugin', '@deepseek-ai/dsh-base'] } },
  }, null, 2));
  fs.writeFileSync(path.join(prof, 'cordis.patch.yml'), '# original\n');
  const write = (name, pkg) => {
    const d = path.join(nm, ...name.split('/'));
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...pkg }, null, 2));
  };
  write('old-plugin', { engines: { dsh: '^0.3.0' } });
  write('new-plugin', { engines: { dsh: '^0.4.0-rc.1' } });
  write('peer-plugin', { peerDependencies: { '@deepseek-ai/dsh-tools': '>=0.2.0-rc.2' } });
  return { home, prof };
}

function run(args, home) {
  return spawnSync(process.execPath, [guard, ...args], { encoding: 'utf8', env: { ...process.env, DSH_HOME: home } });
}

test('check: classifies incompatible, compatible, missing, installation-managed', () => {
  const { home } = makeHome();
  const r = run(['check', '--profile', 'tp', '--target', '0.4.0-rc.1'], home);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /\[INCOMPATIBLE\s+\] old-plugin/);
  assert.match(r.stdout, /\[compatible\s+\] new-plugin/);
  assert.match(r.stdout, /\[compatible\s+\] peer-plugin/);
  assert.match(r.stdout, /\[MISSING\s+\] ghost-plugin/);
  assert.match(r.stdout, /\[installation-managed\] @deepseek-ai\/dsh-base/);
});

test('prerelease caret behaves like node-semver includePrerelease', () => {
  const { home } = makeHome();
  const r = run(['check', '--profile', 'tp', '--target', '0.4.0-rc.1'], home);
  // new-plugin declares ^0.4.0-rc.1 and must be accepted at 0.4.0-rc.1
  assert.match(r.stdout, /compatible\s+\] new-plugin/);
});

test('snapshot then rollback restores the config file', () => {
  const { home, prof } = makeHome();
  const snap = path.join(home, 'snap');
  let r = run(['snapshot', '--profile', 'tp', '--out', snap], home);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(snap, 'package.json')));
  assert.ok(fs.existsSync(path.join(snap, 'inventory.json')));
  fs.writeFileSync(path.join(prof, 'cordis.patch.yml'), '# changed by upgrade\n');
  r = run(['rollback', '--profile', 'tp', '--snapshot', snap], home);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(prof, 'cordis.patch.yml'), 'utf8'), '# original\n');
});

test('diff reports added dependency and changed package.json', () => {
  const { home, prof } = makeHome();
  const snap = path.join(home, 'snap-diff');
  let r = run(['snapshot', '--profile', 'tp', '--out', snap], home);
  assert.equal(r.status, 0, r.stderr);
  const pjPath = path.join(prof, 'package.json');
  const j = JSON.parse(fs.readFileSync(pjPath, 'utf8'));
  j.dependencies['extra-plugin'] = '2.0.0';
  fs.writeFileSync(pjPath, JSON.stringify(j, null, 2));
  r = run(['diff', '--profile', 'tp', '--snapshot', snap], home);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /dependency added: extra-plugin = 2\.0\.0/);
  assert.match(r.stdout, /config file changed: package\.json/);
});
