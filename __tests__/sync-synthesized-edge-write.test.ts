import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { CodeGraph } from '../src';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

type EdgeWrite = { op: string; oldSite: string | null; newSite: string | null };

describe('scoped sync writes only changed synthesized event-emitter edges', () => {
  it('preserves unrelated cross-file listeners through add, move, and remove', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-sync-synth-write-'));
    roots.push(root);
    const write = (file: string, contents: string) => fs.writeFileSync(path.join(root, file), contents);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    write('bus.ts',
      "export function dispatchSave() { process.emit('save'); }\n" +
      'export function handleSave() { return 1; }\n' +
      'export function handleExtra() { return 2; }\n');
    const wiring = "import { handleSave } from './bus';\nprocess.on('save', handleSave);\n";
    write('wiring.ts', wiring);
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');

    const graph = await CodeGraph.init(root, { index: true, silent: true });
    const audit = new DatabaseSync(path.join(root, '.codegraph', 'codegraph.db'));
    try {
      const edges = () => audit.prepare(`SELECT n.name AS target,
          json_extract(e.metadata, '$.registeredAt') AS site
        FROM edges e JOIN nodes n ON n.id=e.target
        WHERE json_extract(e.metadata, '$.synthesizedBy')='event-emitter'
        ORDER BY site, target`).all() as Array<{ target: string; site: string }>;
      const writes = (): EdgeWrite[] => audit.prepare('SELECT op, old_site AS oldSite, new_site AS newSite FROM edge_write_audit ORDER BY seq').all() as EdgeWrite[];
      const resetWrites = () => audit.exec('DELETE FROM edge_write_audit');
      const observedWrites: Record<string, EdgeWrite[]> = {};
      audit.exec('CREATE TABLE edge_write_audit(seq INTEGER PRIMARY KEY, op TEXT, old_site TEXT, new_site TEXT)');
      audit.exec(`CREATE TRIGGER audit_insert AFTER INSERT ON edges
        WHEN json_valid(NEW.metadata) AND json_extract(NEW.metadata,'$.synthesizedBy')='event-emitter'
        BEGIN INSERT INTO edge_write_audit(op, new_site) VALUES ('INSERT', json_extract(NEW.metadata,'$.registeredAt')); END`);
      audit.exec(`CREATE TRIGGER audit_delete AFTER DELETE ON edges
        WHEN json_valid(OLD.metadata) AND json_extract(OLD.metadata,'$.synthesizedBy')='event-emitter'
        BEGIN INSERT INTO edge_write_audit(op, old_site) VALUES ('DELETE', json_extract(OLD.metadata,'$.registeredAt')); END`);
      audit.exec(`CREATE TRIGGER audit_update AFTER UPDATE ON edges
        WHEN (json_valid(OLD.metadata) AND json_extract(OLD.metadata,'$.synthesizedBy')='event-emitter')
          OR (json_valid(NEW.metadata) AND json_extract(NEW.metadata,'$.synthesizedBy')='event-emitter')
        BEGIN INSERT INTO edge_write_audit(op, old_site, new_site)
          VALUES ('UPDATE', json_extract(OLD.metadata,'$.registeredAt'), json_extract(NEW.metadata,'$.registeredAt')); END`);
      expect(edges()).toEqual([{ target: 'handleSave', site: 'wiring.ts:2' }]);

      write('extra.ts', "import { handleExtra } from './bus';\n\nprocess.on('save', handleExtra);\n");
      await graph.sync({ paths: ['extra.ts'] });
      expect(edges()).toEqual([
        { target: 'handleExtra', site: 'extra.ts:3' },
        { target: 'handleSave', site: 'wiring.ts:2' },
      ]);
      observedWrites.add = writes();

      resetWrites();
      write('wiring.ts', wiring.replace('\nprocess', '\n\nprocess'));
      await graph.sync({ paths: ['wiring.ts'] });
      expect(edges()).toEqual([
        { target: 'handleExtra', site: 'extra.ts:3' },
        { target: 'handleSave', site: 'wiring.ts:3' },
      ]);
      observedWrites.move = writes();

      resetWrites();
      fs.unlinkSync(path.join(root, 'extra.ts'));
      await graph.sync({ paths: ['extra.ts'] });
      expect(edges()).toEqual([{ target: 'handleSave', site: 'wiring.ts:3' }]);
      observedWrites.remove = writes();
      expect(observedWrites).toEqual({
        add: [{ op: 'INSERT', oldSite: null, newSite: 'extra.ts:3' }],
        move: [{ op: 'UPDATE', oldSite: 'wiring.ts:2', newSite: 'wiring.ts:3' }],
        remove: [{ op: 'DELETE', oldSite: 'extra.ts:3', newSite: null }],
      });
    } finally {
      audit.close();
      await graph.close();
    }
  });
});
