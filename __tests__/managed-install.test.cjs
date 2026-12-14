const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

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
