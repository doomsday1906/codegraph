const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

test('deployment children use SafeTest invocation with source cwd and the staged npm prefix form', async () => {
  const { findSafeTest, safeTestInvocation } = await import('../scripts/deploy-local.mjs');
  const st = '/aw/scripts/safe_test.py';
  // Staged install: SafeTest cwd stays the maintained source (a release cwd
  // would lose the install to the discarded overlay), `npm ci` keeps its
  // first-two-words download form, and --prefix targets the exact release.
  assert.deepEqual(
    safeTestInvocation(st, 'npm', ['ci', '--prefix', '/release/lib', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: '/src' }),
    [st, 'run', '--cwd', '/src', '--', 'npm', 'ci', '--prefix', '/release/lib', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund']);
  // Kernel build: heavy profile plus a raised write budget with its written reason.
  assert.deepEqual(
    safeTestInvocation(st, 'npm', ['run', 'build:kernel'], { cwd: '/src', profile: 'heavy', diskWriteLimit: '1GiB', because: 'cargo target' }),
    [st, 'run', '--profile', 'heavy', '--disk-write-limit', '1GiB', '--because', 'cargo target', '--cwd', '/src', '--', 'npm', 'run', 'build:kernel']);
  // Explicit wrapper override wins over discovery.
  assert.equal(findSafeTest('/anywhere', { CODEGRAPH_SAFE_TEST: '/env/safe_test.py' }), '/env/safe_test.py');
});

test('staged identity requires the freshly fetched maintained ref to equal the staged revision', async () => {
  const { assertStagedIdentity } = await import('../scripts/deploy-local.mjs');
  const rev = 'a'.repeat(40);
  const newer = 'b'.repeat(40);
  const ok = `AgentWorkspace CodeGraph ${rev}\nInstalled old; maintained fork ${rev}\n`;
  assert.doesNotThrow(() => assertStagedIdentity(ok, rev, rev));
  // Counterexample: both substrings pass (staged revision is printed before
  // the fetch) while the remote advanced during preparation.
  const advanced = `AgentWorkspace CodeGraph ${rev}\nInstalled old; maintained fork ${newer}\n`;
  assert.throws(() => assertStagedIdentity(advanced, rev, newer), /remote advanced during deployment/);
  // A staged binary that did not use the maintained fork still refuses first.
  assert.throws(() => assertStagedIdentity('some other update command\n', rev, rev), /did not use the maintained fork/);
});

test('activation preserves the working release on failed checks and switches only complete releases', async () => {
  const { activate } = await import('../scripts/deploy-local.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-managed-install-'));
  const data = path.join(root, 'data');
  const bin = path.join(root, 'bin');
  try {
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    for (const [release, name] of [[first, 'first'], [second, 'second']]) {
      fs.mkdirSync(release);
      fs.writeFileSync(path.join(release, 'node'), `#!/bin/sh\nprintf '${name}\\n'\n`, { mode: 0o755 });
    }
    const read = () => execFileSync(path.join(bin, 'codegraph'), ['--version'], { encoding: 'utf8' }).trim();
    activate(first, data, bin, () => {});
    assert.equal(read(), 'first');
    assert.throws(() => activate(second, data, bin, () => { throw Error('failed regression'); }), /failed regression/);
    assert.equal(read(), 'first');
    activate(second, data, bin, () => assert.equal(read(), 'first'));
    assert.equal(read(), 'second');
    assert(fs.existsSync(first));
    fs.writeFileSync(path.join(bin, 'codegraph'), '#!/bin/sh\necho foreign\n');
    assert.throws(() => activate(first, data, bin, () => {}), /another installation/);
    assert.equal(fs.realpathSync(path.join(data, 'current')), second);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('release retirement removes only stale unneeded managed releases', async () => {
  const { retireReleases } = await import('../scripts/deploy-local.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-release-retirement-'));
  const releases = path.join(root, 'releases');
  const now = 1_800_000_000_000;
  const makeRelease = (name) => fs.mkdirSync(path.join(releases, name), { recursive: true });
  const releaseName = (suffix, time) => `${suffix.repeat(40)}-${time}`;
  const current = releaseName('a', now - 8 * 60 * 60 * 1000);
  const previous = releaseName('b', now - 7 * 60 * 60 * 1000);
  const running = releaseName('c', now - 6 * 60 * 60 * 1000);
  const orphan = releaseName('d', now - 5 * 60 * 60 * 1000);
  const recent = releaseName('e', now - 60 * 60 * 1000);
  const unrelated = 'notes';
  try {
    for (const name of [current, previous, running, orphan, recent, unrelated, 'not-a-release']) makeRelease(name);
    fs.symlinkSync(path.join(releases, current), path.join(root, 'current'));

    const removed = retireReleases(root, path.join(releases, previous), {
      inUse: (directory) => {
        assert.equal(directory, releases);
        return new Set([running]);
      },
      now,
    });

    assert.deepEqual(removed, [orphan]);
    for (const name of [current, previous, running, recent, unrelated, 'not-a-release'])
      assert(fs.existsSync(path.join(releases, name)), `${name} should remain`);
    assert.equal(fs.existsSync(path.join(releases, orphan)), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('release retirement fails closed when running-process detection is unavailable', async () => {
  const { retireReleases } = await import('../scripts/deploy-local.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-release-retirement-unknown-'));
  const releases = path.join(root, 'releases');
  const stale = `${'f'.repeat(40)}-1700000000000`;
  try {
    fs.mkdirSync(path.join(releases, stale), { recursive: true });
    fs.symlinkSync(path.join(releases, stale), path.join(root, 'current'));
    assert.deepEqual(retireReleases(root, null, { inUse: () => null, now: 1_800_000_000_000 }), []);
    assert(fs.existsSync(path.join(releases, stale)));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('release retirement detects a live process through the default process scan', async () => {
  const { retireReleases } = await import('../scripts/deploy-local.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-release-retirement-process-'));
  const releases = path.join(root, 'releases');
  const now = 1_800_000_000_000;
  const current = `${'1'.repeat(40)}-${now - 8 * 60 * 60 * 1000}`;
  const running = `${'2'.repeat(40)}-${now - 7 * 60 * 60 * 1000}`;
  const orphan = `${'3'.repeat(40)}-${now - 6 * 60 * 60 * 1000}`;
  let child;
  try {
    for (const name of [current, running, orphan]) fs.mkdirSync(path.join(releases, name), { recursive: true });
    fs.symlinkSync(path.join(releases, current), path.join(root, 'current'));
    child = spawn(process.execPath, [
      '-e', "process.stdout.write('ready\\n'); setInterval(() => {}, 1000)",
      path.join(releases, running),
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.stdout.once('data', resolve);
      child.once('exit', (code) => reject(new Error(`process exited before ready: ${code}`)));
    });

    assert.deepEqual(retireReleases(root, null, { now }), [orphan]);
    assert(fs.existsSync(path.join(releases, running)), 'release referenced by a live process should remain');
    assert.equal(fs.existsSync(path.join(releases, orphan)), false);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
