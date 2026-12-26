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
      if (mode === 'host') {
        CodeGraph.open = async function(...args) {
          process.stderr.write('HOST_WAIT_AT_OPEN\\n');
          await new Promise(resolve => setTimeout(resolve, 5000)); // finite fallback
          return openGraph.call(this, ...args);
        };
      }
    `);
  });

  afterEach(() => { fs.rmSync(base, { recursive: true, force: true }); });

  function run(args: string[], mode = 'observe', extra: Record<string, string> = {}, onStderr?: (text: string) => void) {
    const env = {
      ...process.env, CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_DAEMON: '1', NODE_NO_WARNINGS: '1', NO_COLOR: '1',
      CODEGRAPH_NO_WATCHDOG: '0', CODEGRAPH_MCP_DEBUG: '1', CODEGRAPH_WATCHDOG_TIMEOUT_MS: '1000',
      CODEGRAPH_PPID_POLL_MS: '100', CODEGRAPH_HOST_PPID: '', CG_FIXTURE_MODE: mode, ...extra,
    };
    return observe(spawn(process.execPath, ['--liftoff-only', '--require', preload, BIN, 'sync', root, ...args],
      { env, stdio: ['ignore', 'pipe', 'pipe'] }), onStderr);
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
});
