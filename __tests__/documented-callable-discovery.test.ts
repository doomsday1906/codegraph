import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';

describe('documented callable discovery for broad questions', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  afterEach(() => {
    cg?.destroy();
    cg = undefined;
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
    root = '';
  });

  it('surfaces a documented behavior after ordinary name matches return noise', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-documented-callable-'));
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    const decoys = Array.from({ length: 14 }, (_, i) =>
      `export function lease${i}() { return ${i}; }`).join('\n');
    fs.writeFileSync(path.join(root, 'src', 'sessionStore.ts'), [
      '/** Rebuilds the persistent lease index after a worker loses network connectivity. */',
      'export function restoreState() { return "restored"; }',
      decoys,
    ].join('\n'));
    cg = CodeGraph.initSync(root, { config: { include: ['**/*.ts'], exclude: [] } });
    await cg.indexAll();
    const documented = cg.queries.documentedCallables;
    let fallbackCalls = 0;
    cg.queries.documentedCallables = (...args) => {
      fallbackCalls++;
      return documented.apply(cg!.queries, args);
    };

    const result = await new ToolHandler(cg).execute('codegraph_explore', {
      query: 'rebuild persistent lease after worker network loss',
    });

    expect(result.content[0].text).toContain('restoreState');
    expect(result.content[0].text).toContain('Rebuilds the persistent lease index');
    expect(fallbackCalls).toBe(1);
  });

  it('requires nearby documentation terms instead of matching unrelated paragraphs', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-documented-callable-near-'));
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'farApart.ts'), [
      '/** Needleone is discussed here with many words between subjects and details.',
      ' * Several unrelated notes make this sentence much longer than a normal description.',
      ' * Needletwo appears much later, followed by another paragraph of irrelevant material.',
      ' * More filler words separate the concepts, until needlethree is finally mentioned.',
      ' */',
      'export function unrelated() { return 1; }',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'src', 'nearby.ts'), [
      '/** Needleone and needletwo plus needlethree describe this callable. */',
      'export function related() { return 2; }',
    ].join('\n'));
    cg = CodeGraph.initSync(root, { config: { include: ['**/*.ts'], exclude: [] } });
    await cg.indexAll();

    const found = cg.queries.documentedCallables(['needleone', 'needletwo', 'needlethree'], 8);

    expect(found.map((node) => node.name)).toContain('related');
    expect(found.map((node) => node.name)).not.toContain('unrelated');
  });

  it('keeps explicit symbol and kind queries out of the prose fallback', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-documented-callable-anchor-'));
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'named.ts'), [
      '/** Restore persistent lease state after a worker loses network connectivity. */',
      'export function restoreLease() { return 1; }',
    ].join('\n'));
    cg = CodeGraph.initSync(root, { config: { include: ['**/*.ts'], exclude: [] } });
    await cg.indexAll();
    const documented = cg.queries.documentedCallables;
    let fallbackCalls = 0;
    cg.queries.documentedCallables = (...args) => {
      fallbackCalls++;
      return documented.apply(cg!.queries, args);
    };

    await cg.findRelevantContext('restoreLease after worker network loss', {
      exactNamesOnly: true,
      exactNames: ['restoreLease'],
    });
    await cg.findRelevantContext('restore persistent lease after worker network', {
      nodeKinds: ['class'],
    });

    expect(fallbackCalls).toBe(0);
  });
});
