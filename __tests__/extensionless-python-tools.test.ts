import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { detectLanguage, initGrammars, isSourceFile } from '../src/extraction/grammars';
import { __emitWatchEventForTests } from '../src/sync/watcher';

let root = '';
let graph: CodeGraph | undefined;

beforeAll(async () => {
  await initGrammars();
});

afterEach(() => {
  graph?.destroy();
  graph = undefined;
  if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  root = '';
});

function project(): string {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-extensionless-python-'));
  return root;
}

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('extensionless Python tool discovery', () => {
  it('identifies Python shebangs without treating arbitrary extensionless files as source', () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, 'tool'), '#!/usr/bin/env python3\ndef run():\n    return 1\n');
    fs.writeFileSync(path.join(dir, 'plain'), 'ordinary extensionless text\n');

    expect(isSourceFile('tool', undefined, dir)).toBe(true);
    expect(detectLanguage('tool', '#!/usr/bin/env python3\ndef run(): pass\n', undefined, dir)).toBe('python');
    expect(isSourceFile('plain', undefined, dir)).toBe(false);
    expect(detectLanguage('plain', 'ordinary extensionless text\n', undefined, dir)).toBe('unknown');
    expect(detectLanguage('tool.py', 'def run(): pass\n', undefined, dir)).toBe('python');
  });

  it('indexes extensionless Python tools and their calls through the normal project scan', async () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, 'tool'), [
      '#!/usr/bin/env -S python3 -u',
      'def helper():',
      '    return 7',
      '',
      'def run_tool():',
      '    return helper()',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'ordinary'), 'not source code\n');
    fs.writeFileSync(path.join(dir, 'regular.py'), 'def regular_tool():\n    return 3\n');
    graph = CodeGraph.initSync(dir);

    await graph.indexAll();
    graph.resolveReferences();

    const toolNodes = graph.getNodesInFile('tool');
    expect(toolNodes.map((node) => node.name)).toEqual(expect.arrayContaining(['helper', 'run_tool']));
    const run = toolNodes.find((node) => node.name === 'run_tool');
    const helper = toolNodes.find((node) => node.name === 'helper');
    expect(run).toBeDefined();
    expect(helper).toBeDefined();
    expect(graph.getCallees(run!.id).map(({ node }) => node.name)).toContain('helper');
    expect(graph.getNodesInFile('regular.py').some((node) => node.name === 'regular_tool')).toBe(true);
    expect(graph.getFile('ordinary')).toBeNull();
  });

  it('removes stale Python nodes when a watched extensionless file loses its shebang', async () => {
    const dir = project();
    const sourcePath = path.join(dir, 'tool');
    fs.writeFileSync(sourcePath, '#!/usr/bin/env python3\ndef run_tool():\n    return 7\n');
    graph = CodeGraph.initSync(dir);
    await graph.indexAll();
    expect(graph.getNodesInFile('tool').some((node) => node.name === 'run_tool')).toBe(true);
    expect(graph.watch({ inertForTests: true, debounceMs: 25 })).toBe(true);

    fs.writeFileSync(sourcePath, 'plain text after removing the shebang\n');
    expect(__emitWatchEventForTests(dir, 'tool')).toBe(true);
    await waitFor(() => graph!.getNodesInFile('tool').length === 0);

    expect(graph.getFile('tool')).toBeNull();
  });

  it.runIf(process.platform !== 'win32')('does not follow an extensionless symlink outside the project root', () => {
    const dir = project();
    const outside = path.join(os.tmpdir(), `codegraph-outside-python-${process.pid}`);
    fs.writeFileSync(outside, '#!/usr/bin/env python3\ndef outside(): pass\n');
    try {
      fs.symlinkSync(outside, path.join(dir, 'external-tool'));
      expect(isSourceFile('external-tool', undefined, dir)).toBe(false);
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });
});
