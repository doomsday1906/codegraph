/**
 * The explicit `--full-reconcile` qualification path must prove content and
 * parser before reusing stored extraction (W-1842d4 correction on
 * RESOURCEGRAPHRECONCILE1):
 *
 * 1. Removing a `codegraph.json` extension override must re-read files whose
 *    bytes never changed — the effective parser is part of the proof, not
 *    just size/mtime/hash.
 * 2. A same-size edit with the mtime restored must be caught by hashing on
 *    the explicit route; the size/mtime shortcut that ordinary/git sync
 *    relies on is not proof enough here.
 * 3. Qualification is checked on the database actually in place under the
 *    acquired lock, after reopen: a long-lived instance whose index file was
 *    replaced by an ineligible one must refuse (and release the lock), then
 *    succeed on retry once an eligible index is back.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src/index';
import { createDatabase } from '../src/db/sqlite-adapter';
import { EXTRACTION_VERSION } from '../src/extraction/extraction-version';

const INDEXING_TIMEOUT = { timeout: 60_000 };

describe('full-reconcile qualification proves parser and content', INDEXING_TIMEOUT, () => {
  let testDir: string;
  let cg: CodeGraph | undefined;

  const write = (rel: string, content: string) => {
    const full = path.join(testDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };

  const dbPath = () => path.join(testDir, '.codegraph', 'codegraph.db');

  const filesAndEdges = () => {
    const { db } = createDatabase(dbPath(), { readOnly: true });
    try {
      const files = (
        db.prepare('SELECT path, language FROM files ORDER BY path').all() as Array<{
          path: string;
          language: string;
        }>
      ).map((r) => `${r.path}|${r.language}`);
      const edges = (
        db.prepare('SELECT source, target, kind FROM edges ORDER BY source, target, kind').all() as Array<{
          source: string;
          target: string;
          kind: string;
        }>
      ).map((r) => `${r.source}|${r.target}|${r.kind}`);
      return { files, edges };
    } finally {
      db.close();
    }
  };

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-full-reconcile-qual-'));
  });

  afterEach(() => {
    cg?.close();
    cg = undefined;
    if (fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('re-reads a file whose extension override was removed, converging with a fresh index', async () => {
    write('sample.js', 'export function widgetHandler(x: number): number { return x + 1; }\n');
    write('main.ts', 'export function runMain(): number { return 1; }\n');
    write('codegraph.json', JSON.stringify({ extensions: { '.js': 'typescript' } }));

    cg = CodeGraph.initSync(testDir);
    await cg.indexAll();
    expect(filesAndEdges().files).toContain('sample.js|typescript');

    // Remove the override only; sample.js bytes, size and mtime never change.
    write('codegraph.json', JSON.stringify({}));
    await cg.sync({ fullReconcile: true });

    const reconciled = filesAndEdges();
    expect(reconciled.files).toContain('sample.js|javascript');

    cg.destroy();
    cg = await CodeGraph.recreate(testDir);
    await cg.indexAll();
    expect(filesAndEdges()).toEqual(reconciled);
  });

  it('catches a same-size edit with restored mtime on the explicit route', async () => {
    write('helper.ts', 'export function alpha(n: number): number { return n + 1; }\n');
    write(
      'main.ts',
      "import { alpha } from './helper';\nexport function runMain(): number { return alpha(1); }\n"
    );
    write('codegraph.json', JSON.stringify({}));

    // Stamp the helper with a whole-second mtime BEFORE indexing: a
    // fractional-ms timestamp can round-trip through utimes 1ms low on some
    // filesystems, which would make "restored" nondeterministic.
    const helperPath = path.join(testDir, 'helper.ts');
    const wholeSecond = new Date(1_700_000_000_000);
    fs.utimesSync(helperPath, wholeSecond, wholeSecond);

    cg = CodeGraph.initSync(testDir);
    await cg.indexAll();
    expect(cg.getNodesByName('alpha')).toHaveLength(1);

    const stat = fs.statSync(helperPath);
    const edited = fs.readFileSync(helperPath, 'utf-8').replace('alpha', 'omega');
    expect(edited.length).toBe(fs.readFileSync(helperPath, 'utf-8').length);
    fs.writeFileSync(helperPath, edited);
    // Restore the exact indexed timestamps: size+mtime now say "unchanged".
    fs.utimesSync(helperPath, wholeSecond, wholeSecond);
    expect(fs.statSync(helperPath).size).toBe(stat.size);
    expect(Math.floor(fs.statSync(helperPath).mtimeMs)).toBe(Math.floor(stat.mtimeMs));

    write(
      'main.ts',
      "import { omega } from './helper';\nexport function runMain(): number { return omega(1); }\n"
    );
    await cg.sync({ fullReconcile: true });

    expect(cg.getNodesByName('omega').map((n) => n.filePath)).toEqual(['helper.ts']);
    expect(cg.getNodesByName('alpha')).toHaveLength(0);
    const omegaNode = cg.getNodesByName('omega')[0];
    expect(cg.getCallers(omegaNode.id).map((c) => c.node.name)).toContain('runMain');
  });

  it('refuses an ineligible replaced database on a long-lived instance, releases the lock, then retries', async () => {
    write('helper.ts', 'export function helper(n: number): number { return n + 1; }\n');
    write(
      'main.ts',
      "import { helper } from './helper';\nexport function runMain(): number { return helper(1); }\n"
    );
    write('codegraph.json', JSON.stringify({}));

    cg = CodeGraph.initSync(testDir);
    await cg.indexAll();
    expect(cg.getIndexBuildInfo().extractionVersion).toBe(EXTRACTION_VERSION);
    expect(cg.getIndexState()).toBe('complete');

    // Checkpoint everything into the main DB file so plain file copies below
    // are complete snapshots, then keep an eligible copy aside.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require('node:sqlite');
    const checkpoint = new DatabaseSync(dbPath());
    checkpoint.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    checkpoint.close();
    const eligibleCopy = `${dbPath()}.eligible`;
    fs.copyFileSync(dbPath(), eligibleCopy);

    const tamperedCopy = `${dbPath()}.tampered`;
    fs.copyFileSync(dbPath(), tamperedCopy);
    const tamperDb = new DatabaseSync(tamperedCopy);
    tamperDb
      .prepare(
        "UPDATE project_metadata SET value = ? WHERE key = 'indexed_with_extraction_version'"
      )
      .run(String(EXTRACTION_VERSION - 1));
    tamperDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    tamperDb.close();

    const replaceDatabase = (from: string) => {
      for (const suffix of ['-wal', '-shm']) {
        try {
          fs.unlinkSync(`${dbPath()}${suffix}`);
        } catch {
          /* absent */
        }
      }
      fs.copyFileSync(from, dbPath());
    };

    // The instance above stays open across the replacement; qualification
    // must run against the replaced file, not the handle it opened with.
    replaceDatabase(tamperedCopy);
    await expect(cg.sync({ fullReconcile: true })).rejects.toThrow(
      new RegExp(
        `extraction version ${EXTRACTION_VERSION - 1}, current ${EXTRACTION_VERSION}`
      )
    );
    // Refusal is repeatable (not a wedged lock): the second attempt reaches
    // the same qualification refusal instead of a lock error...
    await expect(cg.sync({ fullReconcile: true })).rejects.toThrow(/refused/);
    // ...and ordinary sync is not lock-blocked either.
    await expect(cg.sync()).resolves.toBeDefined();

    // Eligible index back in place: retry succeeds and picks up a dirty edit.
    replaceDatabase(eligibleCopy);
    write(
      'helper.ts',
      'export function helper(n: number): number { return n + 1; }\n' +
        'export function extraFn(n: number): number { return helper(n) * 3; }\n'
    );
    await cg.sync({ fullReconcile: true });
    expect(cg.getNodesByName('extraFn').map((n) => n.filePath)).toEqual(['helper.ts']);
    expect(cg.getIndexBuildInfo().extractionVersion).toBe(EXTRACTION_VERSION);
  });
});
