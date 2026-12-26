#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = (cmd, args, cwd = source, env = process.env) =>
  execFileSync(cmd, args, { cwd, env, stdio: 'inherit' });

/**
 * Workstation test controls for the deployment's build/test children.
 *
 * The documented production entry is the networked parent
 * (`aw run --project codegraph -- npm run deploy:local -- <HEAD>`): it keeps
 * the git guards, staging copies, the networked staged `upgrade --check`,
 * the final clean/HEAD recheck and the atomic activation itself. Every
 * dependency/build/test child instead runs through the workstation SafeTest
 * wrapper (admission, memory boundary, deadline, descendant cleanup), from
 * the real maintained source checkout as cwd — a release-directory cwd would
 * select SafeTest's discarded-overlay route and lose the staged install.
 * `CODEGRAPH_SAFE_TEST` overrides the wrapper path; otherwise the nearest
 * ancestor `scripts/safe_test.py` of this source checkout is used, falling
 * back to `~/AgentWorkspace/scripts/safe_test.py`.
 */
export function findSafeTest(from = source, env = process.env) {
  if (env.CODEGRAPH_SAFE_TEST) return env.CODEGRAPH_SAFE_TEST;
  for (let dir = from; ;) {
    const candidate = path.join(dir, 'scripts', 'safe_test.py');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.join(os.homedir(), 'AgentWorkspace', 'scripts', 'safe_test.py');
}

/** The exact SafeTest argv for one guarded child (exported for regression coverage). */
export function safeTestInvocation(safeTest, cmd, args, { cwd = source, profile, diskWriteLimit, because } = {}) {
  const argv = [safeTest, 'run'];
  if (profile) argv.push('--profile', profile);
  if (diskWriteLimit) argv.push('--disk-write-limit', String(diskWriteLimit), '--because', because);
  argv.push('--cwd', cwd, '--', cmd, ...args);
  return argv;
}

const safeTest = findSafeTest();

/** Run one dependency/build/test child under SafeTest controls; fails closed when the wrapper is absent. */
function runGuarded(cmd, args, { cwd = source, env = process.env, profile, diskWriteLimit, because } = {}) {
  if (!fs.existsSync(safeTest))
    throw new Error(`SafeTest wrapper not found at ${safeTest}; deployment build/test children require workstation SafeTest controls (set CODEGRAPH_SAFE_TEST to the wrapper path).`);
  execFileSync('python3', safeTestInvocation(safeTest, cmd, args, { cwd, profile, diskWriteLimit, because }),
    { cwd: source, env, stdio: 'inherit' });
}

const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim();
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const dataRoot = path.join(os.homedir(), '.local/share/codegraph');
const binRoot = path.join(os.homedir(), '.local/bin');

/**
 * Identity gate for the staged release, applied after the staged
 * `upgrade --check` has freshly fetched the maintained ref. The output must
 * name the staged revision as the maintained fork, AND the fetched
 * `origin/agentworkspace` ref must still be that exact revision — a remote
 * that advanced during preparation refuses here, before activation, leaving
 * the installed release untouched. Exported for regression coverage.
 */
export function assertStagedIdentity(upgradeOutput, revision, remoteRevision) {
  if (!upgradeOutput.includes(`AgentWorkspace CodeGraph ${revision}`) || !upgradeOutput.includes('maintained fork'))
    throw new Error('Staged update command did not use the maintained fork.');
  if (remoteRevision !== revision)
    throw new Error(`Maintained remote advanced during deployment (${remoteRevision} != staged ${revision}); staged release refused, installed version preserved.`);
}

export function activate(release, data, bin, check) {
  check();
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  const current = path.join(data, 'current');
  const launcher = path.join(bin, 'codegraph');
  const script = `#!/bin/sh\nCG_RELEASE=$(readlink -f ${quote(current)}) || exit 1\nexec "$CG_RELEASE/node" --liftoff-only "$CG_RELEASE/lib/dist/bin/codegraph.js" "$@"\n`;
  if (fs.existsSync(launcher) && fs.readFileSync(launcher, 'utf8') !== script)
    throw new Error(`Refusing to overwrite another installation at ${launcher}`);
  if (fs.existsSync(current) && !fs.lstatSync(current).isSymbolicLink())
    throw new Error(`Expected a release symlink at ${current}`);
  const next = current + `.next-${process.pid}`;
  const nextLauncher = launcher + `.next-${process.pid}`;
  try {
    fs.symlinkSync(release, next);
    fs.writeFileSync(nextLauncher, script, { mode: 0o755, flag: 'wx' });
    fs.renameSync(nextLauncher, launcher);
    fs.renameSync(next, current);
  } finally {
    fs.rmSync(next, { force: true });
    fs.rmSync(nextLauncher, { force: true });
  }
}

/** Release folders that a running process was started from; null when this system cannot tell. */
function releasesInUse(releases) {
  if (!fs.existsSync('/proc/self/exe')) return null;
  const used = new Set();
  for (const pid of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    const seen = [];
    try { seen.push(fs.readlinkSync(`/proc/${pid}/exe`)); } catch { /* ended, or another user's process */ }
    try { seen.push(...fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')); } catch { /* same */ }
    for (const file of seen)
      if (file.startsWith(releases + path.sep)) used.add(file.slice(releases.length + 1).split(path.sep)[0]);
  }
  return used;
}

/**
 * Remove releases nothing needs any more. The installed one, the one it
 * replaced (rollback), every one a running process was started from, and any
 * staged in the last two hours (another deployment may be building it) stay.
 */
export function retireReleases(data, previous, { inUse = releasesInUse, now = Date.now() } = {}) {
  const releases = path.join(fs.realpathSync(data), 'releases');
  const used = inUse(releases);
  if (!used) return [];
  const keep = new Set([...used, path.basename(fs.realpathSync(path.join(data, 'current'))),
    ...(previous ? [path.basename(previous)] : [])]);
  const removed = [];
  for (const name of fs.readdirSync(releases)) {
    const staged = /^[0-9a-f]{40}-(\d{13})$/.exec(name);
    if (!staged || keep.has(name) || now - Number(staged[1]) < 2 * 3600 * 1000) continue;
    fs.rmSync(path.join(releases, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

function main(args) {
  if (git('status', '--porcelain')) throw new Error('Source checkout must be clean before deployment.');
  if (git('branch', '--show-current') !== 'agentworkspace')
    throw new Error('Deploy from the maintained agentworkspace branch.');
  let revision = git('rev-parse', 'HEAD');
  if (args.includes('--update')) {
    run('git', ['fetch', 'origin', 'agentworkspace']);
    const available = git('rev-parse', 'refs/remotes/origin/agentworkspace');
    const installed = fs.existsSync(path.join(dataRoot, 'current/lib/package.json'))
      ? JSON.parse(fs.readFileSync(path.join(dataRoot, 'current/lib/package.json'))).agentworkspace.revision : null;
    console.log(`Installed ${installed || 'none'}; maintained fork ${available}`);
    if (args.includes('--check')) return;
    run('git', ['merge', '--ff-only', 'origin/agentworkspace']);
    revision = git('rev-parse', 'HEAD');
    if (revision === installed && !args.includes('--force')) {
      console.log('Maintained CodeGraph is already up to date.');
      return;
    }
  } else if (args.length !== 1 || args[0] !== revision) {
    throw new Error('Usage: npm run deploy:local -- <exact HEAD commit>');
  }
  if (git('rev-parse', 'origin/agentworkspace') !== revision)
    throw new Error('Push the exact source revision before deploying it.');
  // Dependency/build/test children run under SafeTest controls (see
  // runGuarded above); this production parent stays networked for the git
  // guards and the staged `upgrade --check` fetch below. `npm ci` as the
  // first two words is SafeTest's direct-download exception, so dependency
  // installs keep the network they need inside their guarded run.
  runGuarded('npm', ['ci', '--no-audit', '--no-fund']);
  runGuarded('npm', ['run', 'build:kernel'], {
    env: { ...process.env, CARGO_BUILD_JOBS: '2' }, profile: 'heavy',
    // Measured basis (not an estimate): a fresh cargo build in this checkout
    // under SafeTest was stopped at 213241856 B process-accounted writes,
    // over the 209715200 B (200MB) default limit, with the target incomplete
    // (wait-run-08e76ecc1500 / safe-test test-psktkmsx.log, 2026-12-14); the
    // completed target directory measures ~297MiB. Raise only this child's
    // budget to 1GiB, with the written reason SafeTest requires.
    diskWriteLimit: '1GiB',
    because: 'fresh cargo kernel build measured stopped at 213241856B over the 200MB default (test-psktkmsx.log); completed target ~297MiB',
  });
  runGuarded('npm', ['run', 'build'], { profile: 'heavy' });
  runGuarded(process.execPath, ['--liftoff-only', '--test', '__tests__/source-compatibility.test.cjs']);
  // Release conformance runs once, against the staged artifact in activate()
  // below (CODEGRAPH_TEST_DIST=<release>/lib/dist, release node). Running the
  // same suite against the source dist first tested nothing extra — the
  // staged dist is a copy of it — and doubled the conformance stage that
  // timed out at 330s before staging was reached (test-3nvo4t7n.log).
  // CODEGRAPH_TEST_DIST also tells __tests__/global-setup-dist.ts to reuse
  // this already-built staged dist (failing closed if it is missing or
  // incomplete) instead of rebuilding the source engine/viewer a second
  // time — that repeat build is what pushed the ea4a5c8f deployment over
  // the same 330s limit. Ordinary unset-runtime test runs keep their
  // build-or-reuse-source-dist behavior.
  const stagedChecks = ['--liftoff-only', 'node_modules/vitest/vitest.mjs', 'run',
    '__tests__/source-indexing.test.ts', '__tests__/query-pool.test.ts', '__tests__/kernel-wide-comments.test.ts',
    '__tests__/explore-guard-grammars.test.ts',
    '--project', 'engine', '--maxWorkers', '1', '--testTimeout', '60000'];
  const release = path.join(dataRoot, 'releases', revision + '-' + Date.now());
  const lib = path.join(release, 'lib');
  fs.mkdirSync(lib, { recursive: true });
  fs.cpSync(path.join(source, 'dist'), path.join(lib, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(lib, 'kernel'));
  fs.copyFileSync(path.join(source, 'codegraph-kernel/prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'),
    path.join(lib, 'kernel/codegraph-kernel.node'));
  const metadata = JSON.parse(fs.readFileSync(path.join(source, 'package.json')));
  // Running processes compare themselves with the installed release to leave a superseded one (src/mcp/version.ts).
  metadata.agentworkspace = { root: source, revision,
    installed: path.join(dataRoot, 'current', 'lib'), launcher: path.join(binRoot, 'codegraph') };
  fs.writeFileSync(path.join(lib, 'package.json'), JSON.stringify(metadata, null, 2) + '\n');
  const lock = JSON.parse(fs.readFileSync(path.join(source, 'package-lock.json')));
  fs.writeFileSync(path.join(lib, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n');
  // Staged install: SafeTest cwd stays the real maintained source (a release
  // cwd would select the discarded-overlay route and lose the install), while
  // `npm ci --prefix <lib>` directs the install into the exact new release.
  // Keeping `ci` as the first npm words preserves the direct-download exception.
  runGuarded('npm', ['ci', '--prefix', lib, '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund']);
  fs.copyFileSync(process.execPath, path.join(release, 'node'));
  fs.chmodSync(path.join(release, 'node'), 0o755);
  const installed = path.join(dataRoot, 'current');
  const previous = fs.existsSync(installed) ? fs.realpathSync(installed) : null;
  activate(release, dataRoot, binRoot, () => {
    const stagedEnv = { ...process.env, CODEGRAPH_TEST_DIST: path.join(lib, 'dist'), CODEGRAPH_TELEMETRY: '0' };
    runGuarded(path.join(release, 'node'), ['--liftoff-only', '--test', '__tests__/source-compatibility.test.cjs'], { env: stagedEnv });
    runGuarded(path.join(release, 'node'), stagedChecks, { env: stagedEnv });
    run(path.join(release, 'node'), [path.join(lib, 'dist/bin/codegraph.js'), '--version']);
    const upgrade = execFileSync(path.join(release, 'node'),
      [path.join(lib, 'dist/bin/codegraph.js'), 'upgrade', '--check'],
      { cwd: source, encoding: 'utf8', timeout: 60000 });
    // The substring checks alone are not identity: the staged command prints
    // the staged revision before fetching, so 'maintained fork <newer>' would
    // still pass both. The fetch above has just refreshed
    // origin/agentworkspace; require that freshly fetched ref to be exact.
    assertStagedIdentity(upgrade, revision, git('rev-parse', 'origin/agentworkspace'));
    if (git('status', '--porcelain') || git('rev-parse', 'HEAD') !== revision)
      throw new Error('Source changed during deployment; installed version preserved.');
  });
  console.log(`Installed maintained CodeGraph ${revision}\n${path.join(binRoot, 'codegraph')}`);
  try {
    const removed = retireReleases(dataRoot, previous);
    if (removed.length) console.log(`Removed ${removed.length} older release(s) no process uses.`);
  } catch (error) {
    console.error(`Older releases were not removed: ${error.message}`); // the new release is installed either way
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
