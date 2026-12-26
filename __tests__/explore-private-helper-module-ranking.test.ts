/** User-facing regressions for inferred private helper names and test intent. */
import { describe, expect, it, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';

function sourcedFiles(text: string): string[] {
  return [...text.matchAll(/^\*\*`(.+?)`\*\* —/gm)].map((match) => match[1].trim());
}

describe('codegraph_explore — private helper and module corroboration', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  afterEach(() => {
    cg?.destroy();
    cg = undefined;
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
    root = '';
  });

  it('surfaces a private helper whose split name and module jointly match the query', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-private-helper-'));
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    for (let i = 0; i < 16; i++) {
      const dir = path.join(root, 'src', `decoy${i}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'cache.ts'), `function _flush_cache() { return "decoy ${i}"; }\n`);
    }
    fs.writeFileSync(path.join(root, 'src', 'cacheStore.ts'), 'function _flush_cache() { return "target"; }\n');
    cg = CodeGraph.initSync(root, { config: { include: ['**/*.ts'], exclude: [] } });
    await cg.indexAll();

    const result = await new ToolHandler(cg).execute('codegraph_explore', { query: 'flush cache store' });
    const sourced = sourcedFiles(result.content[0].text);
    expect(sourced).toContain('src/cacheStore.ts');
    expect(sourced.findIndex((file) => file === 'src/cacheStore.ts')).toBe(0);
  });
});
