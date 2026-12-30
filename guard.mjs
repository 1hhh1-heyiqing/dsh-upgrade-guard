#!/usr/bin/env node
// dsh-upgrade-guard — 升级前检查 profile 插件兼容性 / 快照 / 一键回滚
// 用法:
//   node guard.mjs check    --profile desktop --target 0.4.1 [--json out.json]
//   node guard.mjs snapshot --profile desktop [--out <dir>]
//   node guard.mjs rollback --profile desktop --snapshot <dir>
//   node guard.mjs list     --profile desktop
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const VERSION = '0.3.0';
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');

// ---------- minimal semver (includePrerelease semantics like DSH appears to use) ----------
function parseVersion(v) {
  if (typeof v !== 'string') return null;
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split('.') : [] };
}
function cmpPre(a, b) {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i], y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    if (xn && yn) { const d = +x - +y; if (d) return d < 0 ? -1 : 1; }
    else if (xn) return -1;
    else if (yn) return 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
function cmpVer(a, b) {
  for (const k of ['major', 'minor', 'patch']) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  return cmpPre(a.pre, b.pre);
}
function parsePartial(s) {
  // returns {major, minor, patch, hasMin, hasPat, pre} or null
  const m = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s.trim());
  if (!m) return null;
  const num = (x) => (x === undefined || /^[xX*]$/.test(x)) ? undefined : +x;
  const major = num(m[1]); const minor = num(m[2]); const patch = num(m[3]);
  return {
    major: major ?? 0, minor: minor ?? 0, patch: patch ?? 0,
    hasMin: minor !== undefined, hasPat: patch !== undefined,
    wild: major === undefined, pre: m[4] ? m[4].split('.') : [],
  };
}
function expandToken(tok) {
  tok = tok.trim();
  if (!tok) return [];
  if (/^[xX*]$/.test(tok)) return [{ op: '*' }];
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(tok);
  if (!m) return [{ op: 'BAD', raw: tok }];
  const op = m[1] || '';
  const p = parsePartial(m[2]);
  if (!p) return [{ op: 'BAD', raw: tok }];
  const v = { major: p.major, minor: p.minor, patch: p.patch, pre: p.pre };
  const lower = { op: '>=', v };
  const upperOf = (maj, min, pat) => ({ op: '<', v: { major: maj, minor: min, patch: pat, pre: ['0'] } });
  if (op === '^') {
    let upper;
    if (p.major > 0) upper = upperOf(p.major + 1, 0, 0);
    else if (p.hasMin && p.minor > 0) upper = upperOf(0, p.minor + 1, 0);
    else if (p.hasPat) upper = upperOf(0, 0, p.patch + 1);
    else if (p.hasMin) upper = upperOf(0, 1, 0);
    else upper = upperOf(1, 0, 0);
    return [lower, upper];
  }
  if (op === '~') {
    const upper = p.hasMin ? upperOf(p.major, p.minor + 1, 0) : upperOf(p.major + 1, 0, 0);
    return [lower, upper];
  }
  if (op === '') return [{ op: '=', v }];
  return [{ op, v }];
}
function satisfies(version, range) {
  const v = parseVersion(version);
  if (!v) return false;
  if (typeof range !== 'string' || !range.trim()) return false;
  return range.split('||').some((part) => {
    let p = part.trim();
    if (!p) p = '*';
    let comps;
    const hy = p.split(/\s+-\s+/);
    if (hy.length === 2) {
      const lo = parsePartial(hy[0]), hi = parsePartial(hy[1]);
      if (!lo || !hi) return false;
      comps = [{ op: '>=', v: { major: lo.major, minor: lo.minor, patch: lo.patch, pre: lo.pre } },
               { op: '<=', v: { major: hi.major, minor: hi.minor, patch: hi.patch, pre: hi.pre } }];
    } else {
      const tokens = p.split(/\s+/);
      comps = [];
      for (let i = 0; i < tokens.length; i++) {
        let t = tokens[i];
        if (/^(>=|<=|>|<|=|\^|~)$/.test(t) && i + 1 < tokens.length) t = t + tokens[++i];
        comps.push(...expandToken(t));
      }
    }
    if (comps.length === 0) return true;
    for (const c of comps) {
      if (c.op === 'BAD') return false;
      if (c.op === '*') continue;
      const d = cmpVer(v, c.v);
      if (c.op === '>=' && !(d >= 0)) return false;
      if (c.op === '>' && !(d > 0)) return false;
      if (c.op === '<=' && !(d <= 0)) return false;
      if (c.op === '<' && !(d < 0)) return false;
      if (c.op === '=' && !(d === 0)) return false;
    }
    return true;
  });
}

// ---------- profile helpers ----------
function profileDir(name) { return path.join(DSH_HOME, 'profiles', name); }
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; } }
function pkgDir(profile, bundle) { return path.join(profileDir(profile), 'node_modules', ...bundle.split('/')); }
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function nowStamp() { return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15); }

function evaluate(pkg, target) {
  const out = { requirements: {}, mode: 'none', ok: true, unmet: [] };
  const eng = pkg && pkg.engines;
  if (eng && Object.prototype.hasOwnProperty.call(eng, 'dsh')) {
    out.mode = 'engines.dsh';
    out.requirements = { 'engines.dsh': eng.dsh };
    if (typeof eng.dsh !== 'string' || !eng.dsh.trim()) {
      out.ok = false; out.unmet.push('engines.dsh 不是有效字符串');
      return out;
    }
    if (!satisfies(target, eng.dsh)) { out.ok = false; out.unmet.push(`engines.dsh: ${eng.dsh}`); }
    return out;
  }
  const peers = (pkg && pkg.peerDependencies) || {};
  const dshPeers = Object.entries(peers).filter(([k]) => k === '@deepseek-ai/dsh' || k.startsWith('@deepseek-ai/dsh-'));
  if (dshPeers.length === 0) return out;
  out.mode = 'peerDependencies';
  for (const [k, r] of dshPeers) {
    out.requirements[k] = r;
    if (!satisfies(target, r)) { out.ok = false; out.unmet.push(`${k}: ${r}`); }
  }
  return out;
}

const CONFIG_FILES = ['package.json', 'cordis.patch.yml', 'cordis.yml', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];

async function fetchLatest() {
  const res = await fetch('https://download.deepseek.com/dsh-desk/feeds/win-x64/nightly.yml', { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error('feed HTTP ' + res.status);
  const text = await res.text();
  const vm = /^version:\s*(\S+)/m.exec(text);
  const dm = /^releaseDate:\s*'?([^'\n]+)'?/m.exec(text);
  return { version: vm ? vm[1] : null, date: dm ? dm[1] : null };
}
async function resolveTarget(t) {
  if (t && t !== 'latest') return t;
  return (await fetchLatest()).version;
}

function readBundles(profile) {
  const pj = path.join(profileDir(profile), 'package.json');
  const j = readJson(pj);
  if (!j) throw new Error('cannot read profile package.json: ' + pj);
  const bundles = (j.dsh && j.dsh.profile && j.dsh.profile.bundles) || [];
  return { json: j, bundles };
}

async function cmdCheck(opts) {
  const profile = opts.profile || 'desktop';
  let target = opts.target;
  if (!target || target === 'latest') {
    target = await resolveTarget('latest');
    if (!target) throw new Error('cannot resolve latest version from feed; pass --target <version>');
    console.log('target resolved from feed: ' + target);
  }
  const { json, bundles } = readBundles(profile);
  const rows = [];
  let bad = 0;
  for (const b of bundles) {
    const dir = pkgDir(profile, b);
    const pjPath = path.join(dir, 'package.json');
    if (!fs.existsSync(pjPath)) {
      const installationManaged = b.startsWith('@deepseek-ai/');
      rows.push({ bundle: b, status: installationManaged ? 'installation-managed' : 'MISSING', note: installationManaged ? '随应用版本，升级后核对' : 'node_modules 里找不到该包/链接' });
      if (!installationManaged) bad++;
      continue;
    }
    const pkg = readJson(pjPath);
    if (!pkg) { rows.push({ bundle: b, status: 'UNREADABLE', note: 'package.json 解析失败' }); bad++; continue; }
    const ev = evaluate(pkg, target);
    if (ev.ok) rows.push({ bundle: b, status: 'compatible', version: pkg.version, mode: ev.mode });
    else { rows.push({ bundle: b, status: 'INCOMPATIBLE', version: pkg.version, mode: ev.mode, unmet: ev.unmet }); bad++; }
  }
  console.log(`DSH upgrade preflight — profile=${profile}  target=${target}  bundles=${bundles.length}`);
  console.log('---');
  for (const r of rows) {
    console.log(`[${r.status.padEnd(19)}] ${r.bundle}${r.version ? ' @' + r.version : ''}${r.mode ? '  (' + r.mode + ')' : ''}${r.unmet ? '  unmet: ' + r.unmet.join('; ') : ''}${r.note ? '  ' + r.note : ''}`);
  }
  console.log('---');
  console.log(bad === 0 ? 'OK: no blocking plugins found for this target.' : `WARN: ${bad} blocking/missing item(s).`);
  if (opts.json) {
    fs.writeFileSync(opts.json, JSON.stringify({ tool: 'dsh-upgrade-guard', version: VERSION, profile, target, checked_at: new Date().toISOString(), rows }, null, 2));
    console.log('report -> ' + opts.json);
  }
  if (opts.md) {
    const md = ['# DSH upgrade preflight', '', `- profile: ${profile}`, `- target: ${target}`, `- checked: ${new Date().toISOString()}`, '',
      '| status | bundle | version | detail |', '|---|---|---|---|',
      ...rows.map((r) => `| ${r.status} | ${r.bundle} | ${r.version || ''} | ${r.unmet ? r.unmet.join('; ') : (r.note || '')} |`)].join('\n') + '\n';
    fs.writeFileSync(opts.md, md);
    console.log('markdown -> ' + opts.md);
  }
  return bad === 0 ? 0 : 1;
}

async function cmdLatest() {
  const info = await fetchLatest();
  if (!info.version) { console.error('cannot parse version from feed'); return 2; }
  console.log(`latest nightly version: ${info.version}  release: ${info.date || 'unknown'}`);
  return 0;
}

async function cmdPreflight(opts) {
  const profile = opts.profile || 'desktop';
  const target = await resolveTarget(opts.target);
  if (!target) throw new Error('cannot resolve target version');
  const out = opts.out || path.join(process.cwd(), 'snapshots', `${profile}-before-${target}-${nowStamp()}`);
  cmdSnapshot({ ...opts, profile, out });
  const rc = await cmdCheck({ ...opts, profile, target });
  console.log('preflight: ' + (rc === 0 ? 'CLEAR to upgrade' : 'BLOCKED - see report above'));
  return rc;
}

function cmdList(opts) {
  const profile = opts.profile || 'desktop';
  const { bundles } = readBundles(profile);
  console.log(`profile=${profile} (${profileDir(profile)})  bundles=${bundles.length}`);
  for (const b of bundles) {
    const pj = joinSafe(pkgDir(profile, b), 'package.json');
    const pkg = pj ? readJson(pj) : null;
    console.log(`  ${b}${pkg ? ' @' + pkg.version : '  (not in profile node_modules)'}`);
  }
  return 0;
}
function joinSafe(dir, f) { const p = path.join(dir, f); return fs.existsSync(p) ? p : null; }

function cmdSnapshot(opts) {
  const profile = opts.profile || 'desktop';
  const src = profileDir(profile);
  if (!fs.existsSync(path.join(src, 'package.json'))) { console.error('profile not found: ' + src); process.exit(2); }
  const outDir = opts.out || path.join(process.cwd(), 'snapshots', `${profile}-${nowStamp()}`);
  fs.mkdirSync(outDir, { recursive: true });
  const files = {};
  for (const f of CONFIG_FILES) {
    const p = path.join(src, f);
    if (fs.existsSync(p)) {
      const buf = fs.readFileSync(p);
      fs.writeFileSync(path.join(outDir, f), buf);
      files[f] = { sha256: sha256(buf), bytes: buf.length };
    }
  }
  const bundles = readBundles(profile).bundles.map((b) => {
    const pkg = readJson(path.join(pkgDir(profile, b), 'package.json'));
    return pkg ? { name: b, version: pkg.version || null, enginesDsh: pkg.engines && pkg.engines.dsh || null,
      dshPeers: Object.fromEntries(Object.entries(pkg.peerDependencies || {}).filter(([k]) => k === '@deepseek-ai/dsh' || k.startsWith('@deepseek-ai/dsh-'))) } : { name: b, version: null };
  });
  const pjFull = readJson(path.join(src, 'package.json')) || {};
  fs.writeFileSync(path.join(outDir, 'inventory.json'), JSON.stringify({ profile, profileDir: src, created_at: new Date().toISOString(), files, deps: pjFull.dependencies || {}, bundles }, null, 2));
  console.log('snapshot -> ' + outDir);
  return 0;
}

function cmdDiff(opts) {
  const profile = opts.profile || 'desktop';
  const snap = opts.snapshot;
  if (!snap) throw new Error('missing --snapshot <dir>');
  const inv = readJson(path.join(path.resolve(snap), 'inventory.json'));
  if (!inv) throw new Error('snapshot has no inventory.json: ' + snap);
  const curPj = readJson(path.join(profileDir(profile), 'package.json')) || {};
  const curBundles = (curPj.dsh && curPj.dsh.profile && curPj.dsh.profile.bundles) || [];
  const oldNames = (inv.bundles || []).map((b) => b.name);
  const added = curBundles.filter((b) => !oldNames.includes(b));
  const removed = oldNames.filter((b) => !curBundles.includes(b));
  console.log(`snapshot vs current — profile=${profile}`);
  console.log('bundles added: ' + (added.join(', ') || 'none'));
  console.log('bundles removed: ' + (removed.join(', ') || 'none'));
  for (const ob of inv.bundles || []) {
    if (!curBundles.includes(ob.name)) continue;
    const pkg = readJson(path.join(pkgDir(profile, ob.name), 'package.json'));
    const now = pkg ? pkg.version : null;
    if (ob.version && now && ob.version !== now) console.log(`bundle version changed: ${ob.name} ${ob.version} -> ${now}`);
  }
  const oldDeps = inv.deps || {};
  const curDeps = curPj.dependencies || {};
  let depChanges = 0;
  for (const [k, v] of Object.entries(curDeps)) {
    if (oldDeps[k] === undefined) { console.log(`dependency added: ${k} = ${v}`); depChanges++; }
    else if (oldDeps[k] !== v) { console.log(`dependency changed: ${k} ${oldDeps[k]} -> ${v}`); depChanges++; }
  }
  for (const [k, v] of Object.entries(oldDeps)) {
    if (curDeps[k] === undefined) { console.log(`dependency removed: ${k} (was ${v})`); depChanges++; }
  }
  if (!depChanges) console.log('dependency specs: unchanged');
  const srcDir = profileDir(profile);
  for (const f of CONFIG_FILES) {
    const oldExists = !!(inv.files && inv.files[f]);
    const curPath = path.join(srcDir, f);
    const curExists = fs.existsSync(curPath);
    if (!oldExists && !curExists) continue;
    const oldHash = oldExists ? inv.files[f].sha256 : null;
    const curHash = curExists ? sha256(fs.readFileSync(curPath)) : null;
    if (oldHash !== curHash) console.log(`config file changed: ${f}`);
  }
  return 0;
}

function cmdRollback(opts) {
  const profile = opts.profile || 'desktop';
  const snap = opts.snapshot;
  if (!snap) { console.error('missing --snapshot <dir>'); process.exit(2); }
  const snapDir = path.resolve(snap);
  if (!fs.existsSync(path.join(snapDir, 'package.json'))) { console.error('snapshot has no package.json: ' + snapDir); process.exit(2); }
  const dst = profileDir(profile);
  const pre = path.join(dst, '.guard-pre-rollback-' + nowStamp());
  fs.mkdirSync(pre, { recursive: true });
  for (const f of CONFIG_FILES) {
    const cur = path.join(dst, f);
    if (fs.existsSync(cur)) fs.copyFileSync(cur, path.join(pre, f));
  }
  let restored = 0;
  for (const f of CONFIG_FILES) {
    const s = path.join(snapDir, f);
    if (fs.existsSync(s)) { fs.copyFileSync(s, path.join(dst, f)); restored++; }
  }
  console.log(`restored ${restored} config file(s) from ${snapDir}`);
  console.log(`previous config saved to ${pre}`);
  console.log('现在完全退出并重启 DeepSeek Harness 才会生效。');
  return 0;
}

// ---------- CLI ----------
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const k = a.slice(2); const v = (argv[i + 1] && !argv[i + 1].startsWith('--')) ? argv[++i] : true; out[k] = v; }
    else out._.push(a);
  }
  return out;
}
const argv = process.argv.slice(2);
const cmd = argv[0];
const opts = parseArgs(argv.slice(1));
(async () => {
  try {
    let rc = 0;
    if (cmd === 'check') rc = await cmdCheck(opts);
    else if (cmd === 'list') rc = cmdList(opts);
    else if (cmd === 'snapshot') rc = cmdSnapshot(opts);
    else if (cmd === 'rollback') rc = cmdRollback(opts);
    else if (cmd === 'latest') rc = await cmdLatest();
    else if (cmd === 'preflight') rc = await cmdPreflight(opts);
    else if (cmd === 'diff') rc = cmdDiff(opts);
    else if (cmd === 'version' || cmd === '--version') { console.log(VERSION); rc = 0; }
    else {
      console.log('dsh-upgrade-guard ' + VERSION);
      console.log('usage:');
      console.log('  node guard.mjs check     --profile desktop --target 0.4.0-rc.1 [--json out.json] [--md out.md]');
      console.log('  node guard.mjs latest');
      console.log('  node guard.mjs preflight --profile desktop [--target 0.4.0-rc.1|latest] [--out <snapshot dir>]');
      console.log('  node guard.mjs snapshot  --profile desktop [--out <dir>]');
      console.log('  node guard.mjs rollback  --profile desktop --snapshot <dir>');
      console.log('  node guard.mjs list      --profile desktop');
      console.log('  node guard.mjs diff      --profile desktop --snapshot <dir>');
      rc = 0;
    }
    process.exitCode = rc;
  } catch (e) {
    console.error('error: ' + (e && e.message || e));
    process.exitCode = 2;
  }
})();
