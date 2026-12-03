import { afterEach, expect, test, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import CodeGraph from '../src';
import { DatabaseConnection } from '../src/db';
import { WalCheckpointValve, WalValveAbortError } from '../src/db/wal-valve';

const roots: string[] = [];
const graphs: CodeGraph[] = [];

function project(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-incremental-write-'));
  roots.push(root);
  return root;
}

function write(root: string, file: string, source: string): void {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, source);
}

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function initGit(root: string): void {
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'codegraph-test@example.invalid');
  git(root, 'config', 'user.name', 'CodeGraph test');
}

function commit(root: string, message: string): void {
  git(root, 'add', '--', 'src');
  git(root, 'commit', '-qm', message);
}

async function indexed(root: string): Promise<CodeGraph> {
  const cg = CodeGraph.initSync(root, { config: { include: ['**/*.ts'], exclude: [] } });
  graphs.push(cg);
  await cg.indexAll();
  return cg;
}

afterEach(() => {
  for (const cg of graphs.splice(0)) cg.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test('comment-only Git sync uses metadata storage and preserves exact graph and reference rows', async () => {
  const root = project();
  initGit(root);
  write(root, 'src/index.ts', [
    'export function target() { return 2; }',
    'export function caller() { return target(); }',
    'export function unresolved() { return missingCall(); }',
    '',
  ].join('\n'));
  commit(root, 'initial source');
  const cg = await indexed(root);
  const db = cg.db.getDb();
  const rows = () => ({
    nodeIds: db.prepare("SELECT id FROM nodes WHERE file_path = 'src/index.ts' ORDER BY id").all(),
    edges: db.prepare(`SELECT e.id, e.source, e.target, e.kind, e.metadata, e.line, e.col, e.provenance
      FROM edges e JOIN nodes n ON n.id = e.source WHERE n.file_path = 'src/index.ts' ORDER BY e.id`).all(),
    refs: db.prepare(`SELECT id, from_node_id, reference_name, reference_kind, line, col, candidates,
      file_path, language, status, name_tail FROM unresolved_refs WHERE file_path = 'src/index.ts' ORDER BY id`).all(),
    synthesisInputs: db.prepare('SELECT rowid, file_path FROM synthesis_inputs ORDER BY rowid').all(),
  });
  const before = rows();
  const beforeHash = db.prepare("SELECT content_hash FROM files WHERE path = 'src/index.ts'").get();
  expect(before.edges.length).toBeGreaterThan(0);
  expect(before.refs.length).toBeGreaterThan(0);

  fs.appendFileSync(path.join(root, 'src/index.ts'), '// trailing documentation only\n');
  commit(root, 'document source');
  const priorTiming = process.env.CODEGRAPH_SYNTH_TIMINGS;
  process.env.CODEGRAPH_SYNTH_TIMINGS = '1';
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const result = await cg.sync();
    expect(result.filesModified).toBe(1);
    expect(log.mock.calls.some(([line]) => String(line).includes('[phase-write] sync-file-metadata-only: src/index.ts'))).toBe(true);
  } finally {
    log.mockRestore();
    if (priorTiming === undefined) delete process.env.CODEGRAPH_SYNTH_TIMINGS;
    else process.env.CODEGRAPH_SYNTH_TIMINGS = priorTiming;
  }

  expect(rows()).toEqual(before);
  expect(db.prepare("SELECT content_hash FROM files WHERE path = 'src/index.ts'").get()).not.toEqual(beforeHash);
});

test('changed source preserves unchanged edge rows and removes rows for deleted calls and nodes', async () => {
  const root = project();
  initGit(root);
  write(root, 'src/index.ts', [
    'export function keep() { return 1; }',
    'export function drop() { return 2; }',
    'export function caller() { keep(); drop(); }',
    '',
  ].join('\n'));
  commit(root, 'initial source');
  const cg = await indexed(root);
  const db = cg.db.getDb();
  const calls = () => db.prepare(`SELECT e.id, t.name FROM edges e
    JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE s.file_path = 'src/index.ts' AND e.kind = 'calls' ORDER BY t.name`).all() as Array<{ id: number; name: string }>;
  const before = calls();
  const kept = before.find((row) => row.name === 'keep');
  const removed = before.find((row) => row.name === 'drop');
  expect(kept).toBeDefined();
  expect(removed).toBeDefined();

  write(root, 'src/index.ts', [
    'export function keep() { return 1; }',
    'export function caller() { keep(); }',
    '',
  ].join('\n'));
  commit(root, 'remove a call and its target');
  await cg.sync();

  expect(db.prepare("SELECT 1 FROM nodes WHERE file_path = 'src/index.ts' AND name = 'drop'").get()).toBeUndefined();
  expect(db.prepare('SELECT 1 FROM edges WHERE id = ?').get(removed!.id)).toBeUndefined();
  expect(calls()).toEqual([{ id: kept!.id, name: 'keep' }]);
});

test('unchanged pending and failed references retain their row identities during scoped reindex', async () => {
  const root = project();
  initGit(root);
  write(root, 'src/index.ts', [
    'export function unresolved() { missingPending(); missingFailed(); }',
    'export function stable() { return 1; }',
    '',
  ].join('\n'));
  commit(root, 'initial source');
  const cg = await indexed(root);
  const db = cg.db.getDb();
  const before = db.prepare(`SELECT id, reference_name, status FROM unresolved_refs
    WHERE file_path = 'src/index.ts' ORDER BY reference_name`).all() as Array<{ id: number; reference_name: string; status: string }>;
  expect(before.map((row) => row.reference_name)).toEqual(['missingFailed', 'missingPending']);
  db.prepare("UPDATE unresolved_refs SET status = 'pending' WHERE file_path = 'src/index.ts' AND reference_name = 'missingPending'").run();
  db.prepare("UPDATE unresolved_refs SET status = 'failed' WHERE file_path = 'src/index.ts' AND reference_name = 'missingFailed'").run();

  write(root, 'src/index.ts', [
    'export function unresolved() { missingPending(); missingFailed(); }',
    'export function stable() { return 2; }',
    '',
  ].join('\n'));
  commit(root, 'change a separate function body');
  await cg.sync();

  const after = db.prepare(`SELECT id, reference_name FROM unresolved_refs
    WHERE file_path = 'src/index.ts' ORDER BY reference_name`).all();
  expect(after.map(({ reference_name }) => reference_name)).toEqual(before.map(({ reference_name }) => reference_name));
  expect(after.find(({ reference_name }) => reference_name === 'missingPending')!.id)
    .toBe(before.find(({ reference_name }) => reference_name === 'missingPending')!.id);
  expect(after.find(({ reference_name }) => reference_name === 'missingFailed')!.id)
    .toBe(before.find(({ reference_name }) => reference_name === 'missingFailed')!.id);
});

test('a WAL cap crossed inside async sync storage aborts and rolls back the transaction', async () => {
  const root = project();
  const db = DatabaseConnection.initialize(path.join(root, 'rollback.db'));
  try {
    db.setWalAutocheckpoint(0);
    const raw = db.getDb();
    raw.exec('CREATE TABLE writes (id INTEGER PRIMARY KEY, value TEXT)');
    const insert = raw.prepare('INSERT INTO writes(value) VALUES (?)');
    const valve = new WalCheckpointValve(db, 0.001);
    expect(raw.transactionAsync).toBeDefined();
    await expect(raw.transactionAsync!(async () => {
      for (let i = 0; i < 30; i++) insert.run(`${i}:${'x'.repeat(4096)}`);
      expect(raw.inTransaction).toBe(true);
      valve.backpressure();
    })).rejects.toBeInstanceOf(WalValveAbortError);
    expect(raw.prepare('SELECT COUNT(*) AS count FROM writes').get().count).toBe(0);
  } finally {
    db.close();
  }
});

test('scoped synthesis publishes only changed rows and keeps exact existing synthesized rows', async () => {
  const root = project();
  write(root, 'bus.ts', `import { EventEmitter } from 'events';
export const bus = new EventEmitter();
export function fire(): void { bus.emit('ping'); }
export function onPing(): void {}
`);
  write(root, 'wiring.ts', "import { bus, onPing } from './bus';\nbus.on('ping', onPing);\n");
  const cg = await indexed(root);
  const db = cg.db.getDb();
  const synthesis = () => db.prepare(`SELECT id, source, target, kind, metadata, line, col, provenance FROM edges
    WHERE json_extract(metadata, '$.synthesizedBy') IS NOT NULL ORDER BY id`).all();
  const before = synthesis();
  expect(before.length).toBeGreaterThan(0);

  write(root, 'extra.ts', `import { bus } from './bus';
export function extraHandler(): void {}
bus.on('ping', extraHandler);
`);
  await cg.sync({ paths: ['extra.ts'] });

  const after = synthesis();
  expect(after.length).toBeGreaterThan(before.length);
  expect(after.slice(0, before.length)).toEqual(before);
});
