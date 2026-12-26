import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph, { FileLock } from '../src/index';
import { createDatabase } from '../src/db/sqlite-adapter';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const DB = path.resolve(__dirname, '../dist/db/index.js');
const INDEX = path.resolve(__dirname, '../dist/index.js');
type Outcome = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

function observe(child: ChildProcess, onStderr?: (text: string) => void): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    let stdout = '', stderr = '';
    child.stdout!.on('data', data => { stdout += data; });
    child.stderr!.on('data', data => { stderr += data; onStderr?.(stderr); });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

describe('actual direct CLI sync command supervision', () => {
  let base: string, root: string, dbPath: string, lockPath: string, preload: string;
  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-sync-supervision-'));
    root = path.join(base, 'project');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.ts'), 'export function originalSyncProbe() { return 1; }');
    const cg = CodeGraph.initSync(root);
    try { await cg.indexAll(); } finally { cg.destroy(); }
    dbPath = path.join(root, '.codegraph', 'codegraph.db');
    lockPath = path.join(path.dirname(dbPath), 'codegraph.lock');
    preload = path.join(base, 'observe.cjs');
    // A test-only observer/fault at the real CLI's native DB-open seam.
    // No production test flag, parallel entrypoint or replacement CLI.
    fs.writeFileSync(preload, `
      const fs = require('fs');
      const { DatabaseConnection } = require(${JSON.stringify(DB)});
      const { default: CodeGraph } = require(${JSON.stringify(INDEX)});
      const original = DatabaseConnection.open;
      const openGraph = CodeGraph.open;
      const mode = process.env.CG_FIXTURE_MODE;
      const lockPath = ${JSON.stringify(lockPath)};
      const sleeper = new Int32Array(new SharedArrayBuffer(4));
      const pause = ms => Atomics.wait(sleeper, 0, 0, ms);
      DatabaseConnection.open = function(dbPath, options) {
        const owner = fs.readFileSync(lockPath, 'utf8');
        if (owner !== String(process.pid)) throw new Error('native open without exact operation lock');
        process.stderr.write('OPEN_OWNED ' + owner + ' ' + (options?.readOnly ? 'read' : 'write') + '\\n');
        if (!options?.readOnly && mode === 'stall') {
          process.stderr.write('STALL_AT_NATIVE_OPEN\\n');
          pause(5000); // finite fallback: test fails if watchdog never fires
        }
        if (!options?.readOnly && mode === 'progress') {
          const { DatabaseSync } = require('node:sqlite');
          const db = new DatabaseSync(dbPath);
          try {
            db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE sync_progress_fixture (n INTEGER)');
            const insert = db.prepare('INSERT INTO sync_progress_fixture VALUES (?)');
            const start = Date.now();
            let n = 0;
            while (Date.now() - start < 3200) { insert.run(++n); pause(50); }
            process.stderr.write('OWNED_WAL_PROGRESS ' + n + '\\n');
          } finally { db.close(); }
        }
        return original.call(this, dbPath, options);
      };
      if (process.env.CG_FIXTURE_NODE_WATCHDOG === '1') {
        const watchdog = require(${JSON.stringify(path.resolve(__dirname, '../dist/mcp/liveness-watchdog.js'))});
        const install = watchdog.installMainThreadWatchdog;
        watchdog.installMainThreadWatchdog = function(...args) {
          // Select the actual portable child body without changing the
          // platform of any other part of the CLI operation.
          const platform = Object.getOwnPropertyDescriptor(process, 'platform');
          Object.defineProperty(process, 'platform', { value: 'freebsd' });
          try { return install(...args); }
          finally { Object.defineProperty(process, 'platform', platform); }
        };
      }
      if (mode === 'observation-race') {
        CodeGraph.open = async function(...args) {
          const base = ${JSON.stringify(base)};
          const ready = base + '/race-ready';
          const held = base + '/race-held';
          const release = base + '/race-release';
          fs.writeFileSync(ready, 'native open entered');
          const until = Date.now() + 6000;
          while (!fs.existsSync(held) && Date.now() < until) pause(20);
          if (!fs.existsSync(held)) throw new Error('watchdog observation was not held');
          // This timer callback and subsequent wait leave the real event loop
          // turning while the watchdog's stat is in flight. No fake heartbeat.
          await new Promise(resolve => setTimeout(resolve, 500));
          fs.writeFileSync(release, 'event loop resumed');
          await new Promise(resolve => setTimeout(resolve, 1800));
          return openGraph.call(this, ...args);
        };
      }
      if (mode === 'host') {
        CodeGraph.open = async function(...args) {
          process.stderr.write('HOST_WAIT_AT_OPEN ' + process.pid + ' ' + process.ppid + '\\n');
          await new Promise(resolve => setTimeout(resolve, 5000)); // finite fallback
          return openGraph.call(this, ...args);
        };
      }
    `);
  });

  afterEach(() => { fs.rmSync(base, { recursive: true, force: true }); });

  function fixtureEnv(mode: string, extra: Record<string, string> = {}) {
    const env = {
      ...process.env, CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_DAEMON: '1', NODE_NO_WARNINGS: '1', NO_COLOR: '1',
      CODEGRAPH_NO_WATCHDOG: '0', CODEGRAPH_MCP_DEBUG: '1', CODEGRAPH_WATCHDOG_TIMEOUT_MS: '1000',
      CODEGRAPH_PPID_POLL_MS: '100', CODEGRAPH_HOST_PPID: '', CG_FIXTURE_MODE: mode, ...extra,
    };
    return env;
  }

  function run(args: string[], mode = 'observe', extra: Record<string, string> = {}, onStderr?: (text: string) => void, target = root) {
    return observe(spawn(process.execPath, ['--liftoff-only', '--require', preload, BIN, 'sync', target, ...args],
      { env: fixtureEnv(mode, extra), stdio: ['ignore', 'pipe', 'pipe'] }), onStderr);
  }

  function indexPresent(): boolean {
    const { db } = createDatabase(dbPath, { readOnly: true });
    try {
      return !!db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_nodes_name'").get();
    } finally { db.close(); }
  }

  it.each([
    { args: [] }, { args: ['--quiet'] }, { args: ['--full-reconcile'] }, { args: ['--quiet', '--full-reconcile'] },
  ])('arms before native open, restores interrupted indexes, syncs, and drains ($args)', async ({ args }) => {
      const { db } = createDatabase(dbPath);
      try { db.exec('DROP INDEX idx_nodes_name'); } finally { db.close(); }
      expect(indexPresent()).toBe(false);
      fs.writeFileSync(path.join(root, 'main.ts'), 'export function updatedSyncProbe() { return 2; }');
      // Normal recovery may legitimately be CPU-loaded; use default threshold.
      const result = await run(args, 'observe', { CODEGRAPH_WATCHDOG_TIMEOUT_MS: '60000' });
      expect(result.code, result.stderr).toBe(0);
      const armed = result.stderr.indexOf('armed (child pid');
      const opened = result.stderr.indexOf('OPEN_OWNED');
      expect(armed, result.stderr).toBeGreaterThanOrEqual(0);
      expect(opened, result.stderr).toBeGreaterThan(armed);
      expect(result.stderr).toContain('write');
      if (args.includes('--full-reconcile')) expect(result.stderr).toContain('read');
      if (args.includes('--quiet')) expect(result.stdout).toBe('');
      else expect(result.stdout).toContain('Done');
      expect(indexPresent()).toBe(true);
      const cg = CodeGraph.openSync(root, { readOnly: true });
      try { expect(cg.getNodesByName('updatedSyncProbe')).toHaveLength(1); } finally { cg.destroy(); }
      expect(fs.existsSync(lockPath)).toBe(false);
    }, 120_000);

  it('does not credit foreign lock or open writable state, preserves quiet refusal', async () => {
    const lock = new FileLock(lockPath);
    lock.acquire();
    try {
      const before = fs.readFileSync(dbPath);
      const result = await run(['--quiet'], 'observe', { CODEGRAPH_MCP_DEBUG: '' });
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).not.toContain('OPEN_OWNED');
      expect(fs.readFileSync(lockPath, 'utf8')).toBe(String(process.pid));
      expect(fs.readFileSync(dbPath).equals(before)).toBe(true);
    } finally { lock.release(); }
  }, 120_000);

  it('survives actual owned SQLite WAL progress at direct native open', async () => {
    const result = await run(['--quiet'], 'progress');
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toMatch(/OWNED_WAL_PROGRESS [1-9][0-9]*/);
    expect(result.stderr).not.toContain('Main thread unresponsive');
    expect(fs.existsSync(lockPath)).toBe(false);
  }, 120_000);

  it.each([{ args: [] }, { args: ['--quiet', '--full-reconcile'] }])('terminates genuine native-open stall ($args)', async ({ args }) => {
    const result = await run(args, 'stall');
    expect(result.stderr).toContain('STALL_AT_NATIVE_OPEN');
    expect(result.stderr).toMatch(/Main thread unresponsive.*killing the wedged process/);
    if (process.platform === 'win32') expect(result.code).not.toBe(0);
    else expect(result.signal).toBe('SIGKILL');
  }, 120_000);

  it.skipIf(process.platform !== 'linux').each([{ node: false }, { node: true }])('does not kill a resumed direct CLI after a delayed watchdog observation (node=$node)', async ({ node }) => {
    const bin = path.join(base, 'race-bin');
    fs.mkdirSync(bin);
    const stat = path.join(bin, 'stat');
    fs.writeFileSync(stat, `#!/bin/bash
p="\${@: -1}"
if [[ "$p" == "$CG_FIXTURE_RACE_DB" && -f "$CG_FIXTURE_RACE_READY" && ! -e "$CG_FIXTURE_RACE_HELD" ]]; then
  result=$(/usr/bin/stat "$@"); rc=$?
  printf '%s' held > "$CG_FIXTURE_RACE_HELD"
  while [[ ! -f "$CG_FIXTURE_RACE_RELEASE" ]]; do sleep 0.02; done
  printf '%s\n' "$result"
  exit "$rc"
fi
exec /usr/bin/stat "$@"
`, { mode: 0o755 });
    const nodeProbe = path.join(base, 'watchdog-stat.cjs');
    fs.writeFileSync(nodeProbe, `
      // Only the actual node -e watchdog child receives these exact argv.
      if (/^\\d+$/.test(process.argv[1] || '') && process.argv[3] === process.env.CG_FIXTURE_RACE_DB) {
        const fs = require('fs');
        const stat = fs.statSync;
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        fs.statSync = function(p, ...args) {
          const result = stat.call(this, p, ...args);
          if (p === process.env.CG_FIXTURE_RACE_DB && fs.existsSync(process.env.CG_FIXTURE_RACE_READY) &&
              !fs.existsSync(process.env.CG_FIXTURE_RACE_HELD)) {
            fs.writeFileSync(process.env.CG_FIXTURE_RACE_HELD, 'held');
            while (!fs.existsSync(process.env.CG_FIXTURE_RACE_RELEASE)) Atomics.wait(sleeper, 0, 0, 20);
          }
          return result;
        };
      }
    `);
    const result = await run(['--quiet'], 'observation-race', {
      PATH: bin + path.delimiter + process.env.PATH,
      CG_FIXTURE_NODE_WATCHDOG: node ? '1' : '0',
      ...(node ? { NODE_OPTIONS: ((process.env.NODE_OPTIONS || '') + ' --require ' + nodeProbe).trim() } : {}),
      CG_FIXTURE_RACE_DB: dbPath,
      CG_FIXTURE_RACE_READY: path.join(base, 'race-ready'),
      CG_FIXTURE_RACE_HELD: path.join(base, 'race-held'),
      CG_FIXTURE_RACE_RELEASE: path.join(base, 'race-release'),
    });
    expect(fs.existsSync(path.join(base, 'race-held'))).toBe(true);
    expect(fs.existsSync(path.join(base, 'race-release'))).toBe(true);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).not.toContain('Main thread unresponsive');
    expect(fs.existsSync(lockPath)).toBe(false);
  }, 120_000);

  it('exits when its actual designated host dies during direct open', async () => {
    // The existing re-exec contract carries a real host PID past its shim.
    // Let this private host exit naturally on EOF; the CLI itself is observed.
    const host = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
    const hostExit = new Promise<void>(resolve => host.once('exit', () => resolve()));
    try {
      let hostReleased = false;
      const result = await run(['--quiet'], 'host', {
        CODEGRAPH_NO_WATCHDOG: '1', CODEGRAPH_HOST_PPID: String(host.pid), CODEGRAPH_WATCHDOG_TIMEOUT_MS: '60000',
      }, stderr => {
        if (!hostReleased && stderr.includes('HOST_WAIT_AT_OPEN')) {
          hostReleased = true;
          host.stdin!.end();
        }
      });
      expect(hostReleased).toBe(true);
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/\[CodeGraph sync\] Parent process exited.*host pid.*aborting/);
      expect(result.stderr).not.toContain('Main thread unresponsive');
    } finally { if (!host.stdin!.writableEnded) host.stdin!.end(); await hostExit; }
  }, 120_000);

  it.each([
    { args: [] }, { args: ['--quiet'] }, { args: ['--full-reconcile'] }, { args: ['--quiet', '--full-reconcile'] },
  ])('refuses an uninitialized exact project without creating an index ($args)', async ({ args }) => {
    const empty = path.join(base, 'never-initialized');
    fs.mkdirSync(empty);
    fs.writeFileSync(path.join(empty, 'example.ts'), 'export const stillUnindexed = 1;');
    const result = await run(args, 'observe', { CODEGRAPH_MCP_DEBUG: '' }, undefined, empty);
    expect(result.code).toBe(1);
    expect(result.stderr).not.toContain('OPEN_OWNED');
    expect(result.stderr).not.toContain('armed (child pid');
    if (args.includes('--quiet')) expect(result.stdout + result.stderr).toBe('');
    else expect(result.stdout + result.stderr).toMatch(/CodeGraph not initialized/);
    expect(fs.readdirSync(empty)).toEqual(['example.ts']);
  }, 120_000);

  it.each([{ args: ['--full-reconcile'] }, { args: ['--quiet', '--full-reconcile'] }])(
    'refuses an ineligible exact index before writable recovery ($args)', async ({ args }) => {
      const { db } = createDatabase(dbPath);
      try {
        db.prepare("UPDATE project_metadata SET value = ? WHERE key = 'indexed_with_extraction_version'").run('0');
        db.exec('DROP INDEX idx_nodes_name; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
      } finally { db.close(); }
      const before = fs.readFileSync(dbPath);
      expect(indexPresent()).toBe(false);
      const result = await run(args, 'observe', { CODEGRAPH_WATCHDOG_TIMEOUT_MS: '60000' });
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/OPEN_OWNED \d+ read/);
      expect(result.stderr).not.toMatch(/OPEN_OWNED \d+ write/);
      if (args.includes('--quiet')) expect(result.stdout).toBe('');
      else expect(result.stdout + result.stderr).toMatch(/Full filesystem reconcile refused/);
      expect(fs.existsSync(lockPath)).toBe(false);
      expect(fs.readFileSync(dbPath).equals(before)).toBe(true);
      expect(indexPresent()).toBe(false);
    }, 120_000,
  );

  it.skipIf(process.platform !== 'linux')('actual direct sync exits on genuine Linux PPID divergence', async () => {
    // Real CLI process, no designated host passed in. Its parent exits on EOF
    // after the CLI enters the private open seam; the CLI must detect reparenting.
    const log = path.join(base, 'orphan.stderr');
    const marker = path.join(base, 'orphan.pid');
    const command = [process.execPath, '--liftoff-only', '--require', preload, BIN, 'sync', root, '--quiet'];
    const wrapperSrc = `
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const fd = fs.openSync(${JSON.stringify(log)}, 'a');
      const [exe, ...args] = ${JSON.stringify(command)};
      const child = spawn(exe, args, { detached: true, stdio: ['ignore', 'ignore', fd] });
      fs.closeSync(fd);
      fs.writeFileSync(${JSON.stringify(marker)}, String(child.pid));
      child.unref();
      process.stdin.resume();
      process.stdin.on('end', () => process.exit(0));
    `;
    const wrapper = spawn(process.execPath, ['-e', wrapperSrc], {
      env: fixtureEnv('host', { CODEGRAPH_NO_WATCHDOG: '1', CODEGRAPH_HOST_PPID: '', CODEGRAPH_WATCHDOG_TIMEOUT_MS: '60000' }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const finished = observe(wrapper);
    const readLog = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    const readPid = () => fs.existsSync(marker) ? Number(fs.readFileSync(marker, 'utf8')) : 0;
    const processState = (pid: number) => {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    };
    let childPid = 0;
    try {
      await expect.poll(readPid, { timeout: 30000 }).toBeGreaterThan(1);
      childPid = readPid();
      await expect.poll(readLog, { timeout: 30000 }).toContain(`HOST_WAIT_AT_OPEN ${childPid} ${wrapper.pid}`);
      expect(processState(childPid)).not.toMatch(/^[ZX]$/);
      wrapper.stdin!.end();
      expect((await finished).code).toBe(0);
      await expect.poll(readLog, { timeout: 30000 }).toMatch(new RegExp(
        `\\[CodeGraph sync\\] Parent process exited \\(ppid ${wrapper.pid} -> \\d+\\); aborting`,
      ));
      expect(readLog()).not.toContain('Main thread unresponsive');
      expect(readLog()).not.toContain('host pid');
    } finally {
      if (!wrapper.stdin!.writableEnded) wrapper.stdin!.end();
      await finished;
      childPid ||= readPid();
      // No test-created orphan can outlive its exact private fixture. The
      // injected open has a finite natural fallback even if supervision fails.
      if (childPid) await expect.poll(() => {
        const state = processState(childPid);
        return state === null || state === 'Z' || state === 'X';
      }, { timeout: 30000 }).toBe(true);
    }
  }, 120_000);
});
