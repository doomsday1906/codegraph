/**
 * Same-value metadata writes must not dirty the saved row.
 *
 * `QueryBuilder.setMetadata` is called on every sync/index completion with
 * values that usually did not change (index_state, indexed_at_commit,
 * indexed_dirty_paths, indexed_with_version, ...). Rewriting the row anyway
 * bumps `updated_at` and the SQLite change counter, so an unchanged sync
 * still writes the database. The UPSERT must skip the update when the stored
 * value already equals the new one, while a genuinely changed value —
 * including a crash-invalidation clear to '' and the dirty-paths receipt
 * written back afterwards — must still land.
 *
 * Rows are seeded with a sentinel `updated_at` far in the past so the checks
 * are decisive regardless of millisecond timing: without the skip, a
 * same-value write stamps the row with Date.now() and the sentinel is lost.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';

const SENTINEL = 1_234_567_890;

describe('setMetadata unchanged-value skip', () => {
  let dir: string;
  let dbPath: string;
  let conn: DatabaseConnection;
  let queries: QueryBuilder;

  function row(key: string): { value: string; updated_at: number } {
    return conn.getDb()
      .prepare('SELECT value, updated_at FROM project_metadata WHERE key = ?')
      .get(key) as { value: string; updated_at: number };
  }

  function totalChanges(): number {
    return (conn.getDb().prepare('SELECT total_changes() AS n').get() as { n: number }).n;
  }

  function seed(key: string, value: string): void {
    conn.getDb()
      .prepare('INSERT INTO project_metadata (key, value, updated_at) VALUES (?, ?, ?)')
      .run(key, value, SENTINEL);
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-metadata-'));
    dbPath = path.join(dir, 'test.db');
    conn = DatabaseConnection.initialize(dbPath);
    queries = new QueryBuilder(conn.getDb());
  });

  afterEach(() => {
    conn.close();
    // Exact bounded cleanup: only this test's DB file and its SQLite
    // companions, removed one by one (never a recursive delete).
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const file = dbPath + suffix;
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    fs.rmdirSync(dir);
  });

  it('leaves the saved row untouched when the value is unchanged', () => {
    seed('index_state', 'complete');
    const changesBefore = totalChanges();

    queries.setMetadata('index_state', 'complete');

    expect(row('index_state')).toEqual({ value: 'complete', updated_at: SENTINEL });
    expect(totalChanges()).toBe(changesBefore);
    expect(queries.getMetadata('index_state')).toBe('complete');
  });

  it('still inserts a row for a key that does not exist yet', () => {
    queries.setMetadata('brand_new_key', 'v1');

    expect(queries.getMetadata('brand_new_key')).toBe('v1');
    expect(row('brand_new_key').updated_at).toBeGreaterThan(SENTINEL);
  });

  it('does not dirty the saved row across a reopen', () => {
    seed('indexed_at_commit', 'a'.repeat(40));
    conn.close();

    conn = DatabaseConnection.open(dbPath);
    queries = new QueryBuilder(conn.getDb());
    const changesBefore = totalChanges();

    queries.setMetadata('indexed_at_commit', 'a'.repeat(40));

    expect(row('indexed_at_commit')).toEqual({ value: 'a'.repeat(40), updated_at: SENTINEL });
    expect(totalChanges()).toBe(changesBefore);
  });

  it('updates value and timestamp when the value actually changes', () => {
    seed('index_state', 'indexing');
    const changesBefore = totalChanges();
    const before = Date.now();

    queries.setMetadata('index_state', 'complete');

    const updated = row('index_state');
    expect(updated.value).toBe('complete');
    expect(updated.updated_at).toBeGreaterThanOrEqual(before);
    expect(totalChanges()).toBe(changesBefore + 1);
  });

  it('lands a crash-invalidation clear and dirty receipt, then skips replays of them', () => {
    const receipt = JSON.stringify({ commit: 'b'.repeat(40), paths: ['src/x.ts'] });
    seed('indexed_dirty_paths', receipt);

    // Crash invalidation: a differing clear must land.
    queries.setMetadata('indexed_dirty_paths', '');
    expect(row('indexed_dirty_paths').value).toBe('');

    // Replaying the same clear is a no-op: timestamp stays at the clear's.
    const clearedAt = row('indexed_dirty_paths').updated_at;
    const changesBefore = totalChanges();
    queries.setMetadata('indexed_dirty_paths', '');
    expect(row('indexed_dirty_paths').updated_at).toBe(clearedAt);
    expect(totalChanges()).toBe(changesBefore);

    // The saved dirty receipt after a finished write must land, and replaying
    // it on the next unchanged sync must not dirty the row again.
    queries.setMetadata('indexed_dirty_paths', receipt);
    expect(queries.getMetadata('indexed_dirty_paths')).toBe(receipt);
    const receiptAt = row('indexed_dirty_paths').updated_at;
    queries.setMetadata('indexed_dirty_paths', receipt);
    expect(row('indexed_dirty_paths').updated_at).toBe(receiptAt);
  });
});
