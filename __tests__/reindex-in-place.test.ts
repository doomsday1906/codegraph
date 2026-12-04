import { afterEach, expect, test } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src';

const roots: string[] = [];

function project(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-reindex-in-place-'));
  roots.push(root);
  return root;
}

function write(root: string, file: string, source: string): void {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, source);
}

const initialCallee = `"""The service definitions."""
def target(value):
    return value + 1

def other_target(value):
    return value + 2
`;

const caller = `from callee import target, other_target

def first():
    return target(1)

def second():
    return other_target(2)
`;

async function index(root: string) {
  const cg = await CodeGraph.init(root, { index: true });
  return cg;
}

type Db = ReturnType<CodeGraph['db']['getDb']>;

function incoming(db: Db) {
  return db.prepare(`
    SELECT e.id, e.source, e.target, e.kind, e.metadata, e.line, e.col, e.provenance
    FROM edges e JOIN nodes t ON t.id = e.target
    WHERE t.file_path = 'callee.py' AND e.source IN (SELECT id FROM nodes WHERE file_path <> 'callee.py')
    ORDER BY e.id
  `).all() as Array<Record<string, unknown> & { id: number; target: string }>;
}

function graph(db: Db) {
  return {
    nodes: db.prepare(`SELECT id, kind, name, qualified_name, file_path, language,
      start_line, end_line, start_column, end_column, docstring, signature, visibility,
      is_exported, is_async, is_static, is_abstract, decorators, type_parameters, return_type
      FROM nodes ORDER BY id`).all(),
    edges: db.prepare(`SELECT source, target, kind, metadata, line, col, provenance
      FROM edges ORDER BY source, target, kind, metadata, line, col, provenance`).all(),
    refs: db.prepare(`SELECT from_node_id, reference_name, reference_kind, line, col,
      candidates, file_path, language, status, name_tail FROM unresolved_refs
      ORDER BY from_node_id, reference_name, reference_kind, line, col, file_path, status`).all(),
    fts: db.prepare(`SELECT id, name, qualified_name, docstring, signature FROM nodes_fts ORDER BY id`).all(),
    synthesisInputs: db.prepare('SELECT file_path FROM synthesis_inputs ORDER BY file_path').all(),
    foreignKeyErrors: db.prepare('PRAGMA foreign_key_check').all(),
  };
}

async function expectMatchesFreshIndex(
  actual: Awaited<ReturnType<typeof index>>,
  sourceRoot: string,
  previousNameSegments: Array<{ segment: string; name: string }>,
) {
  const freshRoot = project();
  for (const file of ['callee.py', 'caller.py']) {
    const sourcePath = path.join(sourceRoot, file);
    if (fs.existsSync(sourcePath)) write(freshRoot, file, fs.readFileSync(sourcePath, 'utf8'));
  }
  const fresh = await index(freshRoot);
  try {
    expect(graph(actual.db.getDb())).toEqual(graph(fresh.db.getDb()));
    const actualNameSegments = actual.db.getDb()
      .prepare('SELECT segment, name FROM name_segment_vocab ORDER BY segment, name').all();
    const freshNameSegments = fresh.db.getDb()
      .prepare('SELECT segment, name FROM name_segment_vocab ORDER BY segment, name').all() as Array<{ segment: string; name: string }>;
    const expectedNameSegments = new Map<string, { segment: string; name: string }>();
    for (const row of [...previousNameSegments, ...freshNameSegments]) {
      expectedNameSegments.set(`${row.segment}\0${row.name}`, row);
    }
    expect(actualNameSegments).toEqual([...expectedNameSegments.values()]
      .sort((a, b) => a.segment.localeCompare(b.segment) || a.name.localeCompare(b.name)));
  } finally {
    fresh.close();
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test('same-line reindex keeps every incoming edge row and matches a fresh full index', async () => {
  const root = project();
  write(root, 'callee.py', initialCallee);
  write(root, 'caller.py', caller);
  const cg = await index(root);
  try {
    const before = incoming(cg.db.getDb());
    expect(before.length).toBeGreaterThan(0);
    const edgeKinds = new Set(before.map((edge) => edge.kind));
    const previousNameSegments = cg.db.getDb()
      .prepare('SELECT segment, name FROM name_segment_vocab').all() as Array<{ segment: string; name: string }>;

    write(root, 'callee.py', initialCallee.replace('The service definitions.', 'Edited service documentation.'));
    await cg.sync();

    const after = incoming(cg.db.getDb());
    expect(new Set(after.map((edge) => edge.kind))).toEqual(edgeKinds);
    expect(after.map((edge) => edge.id)).toEqual(before.map((edge) => edge.id));
    expect(after.map(({ id: _id, ...edge }) => edge)).toEqual(before.map(({ id: _id, ...edge }) => edge));
    await expectMatchesFreshIndex(cg, root, previousNameSegments);
  } finally {
    cg.close();
  }
});

test('reindex preserves an exact ID while duplicate import identities move', async () => {
  const root = project();
  write(root, 'guard.ts', 'export function left() { return 1; }\nexport function right() { return 2; }\n');
  write(root, 'consumer.ts', [
    "import { left } from './guard';",
    "import { right } from './guard';",
    'export function useBoth() { return left() + right(); }',
    '',
  ].join('\n'));
  const cg = await index(root);
  try {
    const db = cg.db.getDb();
    const importRows = () => db.prepare(`SELECT id, kind, name, signature FROM nodes
      WHERE file_path = 'consumer.ts' AND kind = 'import' ORDER BY id`).all() as Array<{
        id: string; kind: string; name: string; signature: string | null;
      }>;
    const before = importRows();
    expect(before).toHaveLength(2);
    expect(new Set(before.map(({ name }) => name))).toEqual(new Set(['./guard']));
    const firstImportId = before.find(({ signature }) => signature?.includes('{ left }'))?.id;
    expect(firstImportId).toBeDefined();
    const containingImportRows = () => db.prepare(`SELECT e.id, e.target FROM edges e
      JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.kind = 'contains' AND s.kind = 'file' AND s.file_path = 'consumer.ts'
        AND t.kind = 'import' ORDER BY e.id`).all() as Array<{ id: number; target: string }>;
    const exactIdContainsRow = containingImportRows().find(({ target }) => target === firstImportId);
    expect(exactIdContainsRow).toBeDefined();

    write(root, 'consumer.ts', [
      "import { right } from './guard';",
      '// Keep the second duplicate import at a new line-based ID.',
      "import { left } from './guard';",
      'export function useBoth() { return left() + right(); }',
      '',
    ].join('\n'));
    await cg.sync();

    const after = importRows();
    expect(after).toHaveLength(2);
    // The first line keeps its old ID, now with the other import's signature;
    // the old semantic matcher must not also remap that ID to the moved import.
    expect(after.find(({ id }) => id === firstImportId)?.signature).toContain('{ right }');
    expect(after.some(({ id, signature }) => id !== firstImportId && signature?.includes('{ left }'))).toBe(true);
    expect(containingImportRows().find(({ id }) => id === exactIdContainsRow!.id)?.target).toBe(firstImportId);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    const freshRoot = project();
    for (const file of ['guard.ts', 'consumer.ts']) {
      write(freshRoot, file, fs.readFileSync(path.join(root, file), 'utf8'));
    }
    const fresh = await index(freshRoot);
    try {
      expect(graph(db)).toEqual(graph(fresh.db.getDb()));
    } finally {
      fresh.close();
    }
  } finally {
    cg.close();
  }
});

test('same-line reindex backfills missing name segments for the re-indexed file', async () => {
  const root = project();
  write(root, 'callee.py', initialCallee);
  write(root, 'caller.py', caller);
  let cg = await index(root);
  try {
    const db = cg.db.getDb();
    // Reproduce an existing index whose graph is intact but whose auxiliary
    // vocabulary is missing these names; the previous reinsert path filled it.
    db.prepare("DELETE FROM name_segment_vocab WHERE name IN ('target', 'other_target')").run();
    expect(db.prepare("SELECT name FROM name_segment_vocab WHERE name IN ('target', 'other_target')").all()).toEqual([]);
    cg.close();
    cg = await CodeGraph.open(root);
    const reopenedDb = cg.db.getDb();

    write(root, 'callee.py', initialCallee.replace('The service definitions.', 'Edited service documentation.'));
    await cg.sync();

    expect(reopenedDb.prepare("SELECT DISTINCT name FROM name_segment_vocab WHERE name IN ('target', 'other_target') ORDER BY name").all())
      .toEqual([{ name: 'other_target' }, { name: 'target' }]);
  } finally {
    cg.close();
  }
});

test('line-shift reindex retargets incoming edges without losing their rows', async () => {
  const root = project();
  write(root, 'callee.py', initialCallee);
  write(root, 'caller.py', caller);
  const cg = await index(root);
  try {
    const before = incoming(cg.db.getDb());
    const oldTargets = new Set(before.map((edge) => edge.target));
    const previousNameSegments = cg.db.getDb()
      .prepare('SELECT segment, name FROM name_segment_vocab').all() as Array<{ segment: string; name: string }>;
    write(root, 'callee.py', `# inserted line one\n# inserted line two\n${initialCallee}`);
    await cg.sync();

    const after = incoming(cg.db.getDb());
    expect(after).toHaveLength(before.length);
    expect(after.map((edge) => edge.id)).toEqual(before.map((edge) => edge.id));
    expect(after.every((edge) => !oldTargets.has(edge.target))).toBe(true);
    await expectMatchesFreshIndex(cg, root, previousNameSegments);
  } finally {
    cg.close();
  }
});

test('renaming a callee drops stale incoming edges and restores unresolved refs', async () => {
  const root = project();
  write(root, 'callee.py', initialCallee);
  write(root, 'caller.py', caller);
  const cg = await index(root);
  try {
    expect(incoming(cg.db.getDb()).length).toBeGreaterThan(0);
    const previousNameSegments = cg.db.getDb()
      .prepare('SELECT segment, name FROM name_segment_vocab').all() as Array<{ segment: string; name: string }>;
    write(root, 'callee.py', initialCallee.replaceAll('target', 'renamed_target'));
    await cg.sync();

    expect(incoming(cg.db.getDb())).toEqual([]);
    const refs = cg.db.getDb().prepare(`SELECT reference_name, file_path, status FROM unresolved_refs
      WHERE file_path = 'caller.py' ORDER BY reference_name, status`).all() as Array<{ reference_name: string }>;
    expect(refs.some((ref) => ref.reference_name.includes('target'))).toBe(true);
    await expectMatchesFreshIndex(cg, root, previousNameSegments);
  } finally {
    cg.close();
  }
});

async function remapFileNodeIds(
  cg: Awaited<ReturnType<typeof index>>,
  remap: Map<string, string>,
): Promise<void> {
  const current = cg.getNodesInFile('callee.py');
  const latest = current.map((node) => ({ ...node, id: remap.get(node.id) ?? node.id }));
  const queries = (cg as unknown as { queries: {
    reindexFileNodesInPlace: (...args: unknown[]) => void;
    getCrossFileIncomingEdgesWithTarget: (filePath: string) => Array<{ edgeId: number; target: string }>;
    getOutgoingEdgeRowsByFile: (filePath: string) => Array<{ edgeId: number; edge: {
      source: string; target: string; kind: string; metadata?: unknown;
      line?: number; column?: number; provenance?: string;
    } }>;
    getFileUnresolvedReferences: (filePath: string) => Array<{
      rowId?: number; fromNodeId: string; line: number; column: number;
    }>;
  } }).queries;
  const db = cg.db.getDb();
  const incomingMoves = queries.getCrossFileIncomingEdgesWithTarget('callee.py').map((edge) => ({
    edgeId: edge.edgeId,
    from: edge.target,
    target: remap.get(edge.target) ?? edge.target,
  }));
  const outgoing = queries.getOutgoingEdgeRowsByFile('callee.py');
  const preservedEdgeIds = new Set(outgoing.map((edge) => edge.edgeId));
  const reindexedEdges = outgoing.map(({ edgeId, edge }) => ({
    edgeId,
    edge: {
      ...edge,
      source: remap.get(edge.source) ?? edge.source,
      target: remap.get(edge.target) ?? edge.target,
    },
  }));
  const refs = queries.getFileUnresolvedReferences('callee.py');
  const preservedRefIds = new Set(refs.flatMap((ref) => ref.rowId === undefined ? [] : [ref.rowId]));
  const referenceMoves = refs.flatMap((ref) => ref.rowId === undefined ? [] : [{
    rowId: ref.rowId,
    fromNodeId: remap.get(ref.fromNodeId) ?? ref.fromNodeId,
    line: ref.line,
    column: ref.column,
  }]);
  db.transaction(() => {
    queries.reindexFileNodesInPlace(
      'callee.py', latest, incomingMoves, preservedEdgeIds, preservedRefIds,
      reindexedEdges, referenceMoves, remap,
    );
  })();
}

function reindexableCallee(): string {
  return initialCallee.replace('return value + 1', 'return value + missing_helper()');
}

function incomingSemantics(db: Db) {
  return db.prepare(`SELECT e.id, e.source, e.target, e.kind, e.metadata, e.line, e.col, e.provenance
    FROM edges e JOIN nodes t ON t.id = e.target
    WHERE t.file_path = 'callee.py' AND e.source IN (SELECT id FROM nodes WHERE file_path <> 'callee.py')
    ORDER BY e.id`).all();
}

function unresolvedSemantics(db: Db) {
  return db.prepare(`SELECT id, from_node_id, reference_name, reference_kind, line, col,
    candidates, file_path, language, status, name_tail
    FROM unresolved_refs WHERE file_path = 'callee.py' ORDER BY id`).all();
}

function expectRemappedRows(
  beforeIncoming: Array<{ id: number; target: string }>,
  afterIncoming: Array<{ id: number; target: string }>,
  beforeRefs: Array<{ id: number; from_node_id: string }>,
  afterRefs: Array<{ id: number; from_node_id: string }>,
  remap: Map<string, string>,
) {
  expect(afterIncoming).toEqual(beforeIncoming.map((edge) => ({
    ...edge,
    target: remap.get(edge.target) ?? edge.target,
  })));
  expect(afterRefs).toEqual(beforeRefs.map((ref) => ({
    ...ref,
    from_node_id: remap.get(ref.from_node_id) ?? ref.from_node_id,
  })));
}

test('lineage ID moves drain a chain from the free destination backward', async () => {
  const root = project();
  write(root, 'callee.py', reindexableCallee());
  write(root, 'caller.py', caller);
  const cg = await index(root);
  try {
    const db = cg.db.getDb();
    const methods = cg.getNodesInFile('callee.py').filter((node) => node.kind === 'function' && ['target', 'other_target'].includes(node.name));
    expect(methods).toHaveLength(2);
    const [first, second] = methods;
    const freeId = 'function:chain-destination';
    const remap = new Map([[first!.id, second!.id], [second!.id, freeId]]);
    const beforeIncoming = incomingSemantics(db) as Array<{ id: number; target: string }>;
    const beforeRefs = unresolvedSemantics(db) as Array<{ id: number; from_node_id: string }>;
    expect(beforeIncoming.length).toBeGreaterThan(0);
    expect(beforeRefs.some((ref) => ref.from_node_id === first!.id)).toBe(true);
    await remapFileNodeIds(cg, remap);

    const ids = new Set(cg.getNodesInFile('callee.py').map((node) => node.id));
    expect(ids).toContain(second!.id);
    expect(ids).toContain(freeId);
    expect(ids).not.toContain(first!.id);
    expectRemappedRows(beforeIncoming, incomingSemantics(db) as Array<{ id: number; target: string }>,
      beforeRefs, unresolvedSemantics(db) as Array<{ id: number; from_node_id: string }>, remap);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    cg.close();
  }
});

test('lineage ID moves break a cycle with one temporary identity', async () => {
  const root = project();
  write(root, 'callee.py', reindexableCallee());
  write(root, 'caller.py', caller);
  const cg = await index(root);
  try {
    const db = cg.db.getDb();
    const methods = cg.getNodesInFile('callee.py').filter((node) => node.kind === 'function' && ['target', 'other_target'].includes(node.name));
    expect(methods).toHaveLength(2);
    const [first, second] = methods;
    const remap = new Map([[first!.id, second!.id], [second!.id, first!.id]]);
    const beforeIncoming = incomingSemantics(db) as Array<{ id: number; target: string }>;
    const beforeRefs = unresolvedSemantics(db) as Array<{ id: number; from_node_id: string }>;
    expect(beforeIncoming.length).toBeGreaterThan(0);
    expect(beforeRefs.some((ref) => ref.from_node_id === first!.id)).toBe(true);
    await remapFileNodeIds(cg, remap);

    const ids = new Set(cg.getNodesInFile('callee.py').map((node) => node.id));
    expect(ids).toContain(first!.id);
    expect(ids).toContain(second!.id);
    expect([...ids].some((id) => id.startsWith('__codegraph_reindex__:'))).toBe(false);
    expectRemappedRows(beforeIncoming, incomingSemantics(db) as Array<{ id: number; target: string }>,
      beforeRefs, unresolvedSemantics(db) as Array<{ id: number; from_node_id: string }>, remap);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    cg.close();
  }
});
