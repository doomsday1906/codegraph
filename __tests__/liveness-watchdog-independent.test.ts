/** Actual private SQLite WAL progress, not elapsed silence or a stand-in exit code. */
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const watchdog = path.resolve(__dirname, '../dist/mcp/liveness-watchdog.js');
const utils = path.resolve(__dirname, '../dist/utils.js');
const { DatabaseSync } = require('node:sqlite');
const { FileLock } = require(utils);

type Outcome = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

// The finite private fixtures always exit on their own if the watchdog fails.
// No harness deadline sends a signal to a possibly healthy process.
function run(body: string, forceNode: boolean): Promise<Outcome> {
  const child = spawn(process.execPath, ['-e', `
    const fs = require('fs');
    const path = require('path');
    const { DatabaseSync } = require('node:sqlite');
    const { FileLock } = require(${JSON.stringify(utils)});
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    const pause = ms => Atomics.wait(sleeper, 0, 0, ms);
    ${forceNode ? "Object.defineProperty(process, 'platform', { value: 'freebsd' });" : ''}
    const { installMainThreadWatchdog } = require(${JSON.stringify(watchdog)});
    ${body}
  `], {
    env: { ...process.env, CODEGRAPH_NO_WATCHDOG: '0', CODEGRAPH_WATCHDOG_TIMEOUT_MS: '700', CODEGRAPH_MCP_DEBUG: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

describe.each([false, true])('independent actual SQLite watchdog route forceNode=%s', forceNode => {
  it('survives owned transactions beyond old cap, then actually SIGKILLs only when progress stops', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-wd-independent-'));
    const db = path.join(dir, 'codegraph.db');
    try {
      const r = await run(`
        const dbPath = ${JSON.stringify(db)};
        const lock = new FileLock(path.join(path.dirname(dbPath), 'codegraph.lock'));
        lock.acquire();
        const db = new DatabaseSync(dbPath);
        db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE proof (value INTEGER)');
        const insert = db.prepare('INSERT INTO proof VALUES (?)');
        installMainThreadWatchdog({ progressPaths: [dbPath, dbPath+'-wal'] });
        setTimeout(() => {
          const start = Date.now();
          const prior = fs.statSync(dbPath+'-wal').size;
          let count = 0;
          while (Date.now()-start < 9000) {
            insert.run(++count);
            pause(50);
          }
          const elapsed = Date.now()-start;
          fs.writeSync(1, 'CEASED ' + elapsed + ' ' + count + ' ' + prior + ' ' +
            fs.statSync(dbPath+'-wal').size + '\\n');
          pause(4000);
          db.close(); lock.release(); process.exit(7);
        }, 250);
      `, forceNode);
      const stopped = /CEASED (\d+) (\d+) (\d+) (\d+)/.exec(r.stdout);
      expect(stopped, r.stderr).not.toBeNull();
      expect(Number(stopped![1])).toBeGreaterThan(7000);
      expect(Number(stopped![2])).toBeGreaterThan(10);
      expect(Number(stopped![4])).toBeGreaterThan(Number(stopped![3]));
      expect(r.signal, r.stderr).toBe('SIGKILL');
      expect(r.code).toBeNull();
      expect(r.stderr).toMatch(/Main thread unresponsive.*killing the wedged process/);
      expect(r.stderr).not.toContain('hard cap');
      // The transaction rows must be actual persisted SQLite data, not timestamps.
      const recovered = new DatabaseSync(db, { readOnly: true });
      try {
        expect(Number(recovered.prepare('SELECT count(*) AS n FROM proof').get().n)).toBe(Number(stopped![2]));
      } finally { recovered.close(); }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('refuses foreign real SQLite churn even beside a separate owned idle database', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-wd-foreign-independent-'));
    const own = path.join(dir, 'own'), other = path.join(dir, 'foreign');
    fs.mkdirSync(own); fs.mkdirSync(other);
    const dbPath = path.join(other, 'codegraph.db');
    const lock = new FileLock(path.join(other, 'codegraph.lock'));
    lock.acquire();
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE proof (value INTEGER)');
    const insert = db.prepare('INSERT INTO proof VALUES (?)');
    let count = 0;
    const timer = setInterval(() => insert.run(++count), 40);
    try {
      const ownDb = path.join(own, 'codegraph.db');
      const r = await run(`
        const dbPath = ${JSON.stringify(ownDb)};
        const lock = new FileLock(path.join(path.dirname(dbPath), 'codegraph.lock')); lock.acquire();
        const db = new DatabaseSync(dbPath); db.exec('CREATE TABLE proof (value INTEGER)');
        installMainThreadWatchdog({ progressPaths: [dbPath, ${JSON.stringify(dbPath)}, ${JSON.stringify(dbPath+'-wal')}] });
        setTimeout(() => {
          fs.writeSync(1, 'WEDGED\\n'); pause(5000); db.close(); lock.release(); process.exit(7);
        }, 250);
      `, forceNode);
      expect(count).toBeGreaterThan(2);
      expect(r.stdout, r.stderr).toContain('WEDGED');
      expect(r.signal, r.stderr).toBe('SIGKILL');
      expect(r.code).toBeNull();
      expect(r.stderr).toMatch(/Main thread unresponsive.*killing the wedged process/);
    } finally {
      clearInterval(timer); db.close(); lock.release();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});
