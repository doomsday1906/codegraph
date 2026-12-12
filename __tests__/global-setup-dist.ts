/**
 * Build what the suite reads from `dist/` before tests spawn the CLI or load
 * workers and the viewer (#1879). Keep the engine first: the viewer build
 * checks the engine's copied grammars.
 *
 * Staged route: when `CODEGRAPH_TEST_DIST` names an already-built dist (the
 * local deployment points it at the release copy it just built and staged,
 * see scripts/deploy-local.mjs), the staged conformance suites load every
 * runtime file from there, so rebuilding the source `dist/` here would only
 * repeat the qualified build. Validate the staged artifacts instead and
 * fail closed on a missing or incomplete staged dist — never fall back to
 * rebuilding the source, which would mask a bad staged runtime. With the
 * variable unset, the ordinary build-or-reuse path below is unchanged.
 */
import { execFileSync, execSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '..');
type BuildPart = 'engine' | 'viewer';
type BuildRunner = (part: BuildPart, root: string) => void;

function filesUnder(root: string, relative: string): string[] {
  const full = path.join(root, relative);
  if (!fs.existsSync(full)) return [];
  if (!fs.statSync(full).isDirectory()) return [relative];
  return fs.readdirSync(full).sort()
    .filter(name => !['node_modules', 'dist', '.git'].includes(name))
    .flatMap(name => filesUnder(root, path.join(relative, name)));
}

function inputFingerprint(root: string, part: BuildPart): string {
  const inputs = [
    'package.json', 'package-lock.json', 'scripts', '__tests__/global-setup-dist.ts',
    ...fs.readdirSync(root).filter(name => /^tsconfig.*\.json$/.test(name)),
    part === 'engine' ? 'src' : 'ui',
  ];
  const hash = createHash('sha256');
  for (const file of inputs.flatMap(input => filesUnder(root, input)).sort()) {
    hash.update(file).update('\0').update(fs.readFileSync(path.join(root, file))).update('\0');
  }
  return hash.digest('hex');
}

function outputSnapshot(root: string, part: BuildPart): Record<string, string> {
  const directory = part === 'engine' ? 'dist' : 'dist/viewer';
  return Object.fromEntries(filesUnder(root, directory)
    .filter(file => !path.basename(file).startsWith('.test-build-'))
    .filter(file => part !== 'engine' || !file.startsWith(`dist${path.sep}viewer${path.sep}`))
    .map(file => {
      const stat = fs.statSync(path.join(root, file));
      return [file, `${stat.size}:${stat.mtimeMs}`];
    }));
}

function build(part: BuildPart, root: string): void {
  if (part === 'engine') {
    // Resolve the installed compiler directly: npx may download an unrelated
    // package named tsc when dependencies are missing.
    const compiler = require.resolve(path.join(root, 'node_modules/typescript/bin/tsc'));
    execFileSync(process.execPath, [compiler], { cwd: root, stdio: 'inherit' });
    execSync('npm run copy-assets', { cwd: root, stdio: 'inherit' });
  } else {
    execSync('npm run build:ui', { cwd: root, stdio: 'inherit' });
  }
}

/** Exported for isolated filesystem fixtures; Vitest calls the default wrapper. */
export function ensureTestDist(root: string, runBuild: BuildRunner = build): void {
  for (const part of ['engine', 'viewer'] as const) {
    const stamp = path.join(root, 'dist', `.test-build-${part}.json`);
    const inputs = inputFingerprint(root, part);
    const outputs = outputSnapshot(root, part);
    let current = false;
    try {
      const previous = JSON.parse(fs.readFileSync(stamp, 'utf8'));
      current = previous.inputs === inputs && Object.keys(outputs).length > 0
        && JSON.stringify(previous.outputs) === JSON.stringify(outputs);
    } catch { /* No valid successful-build record: rebuild. */ }
    if (current) continue;

    process.stderr.write(`[test setup] ${part} build is missing or stale; rebuilding\n`);
    // Never leave a successful stamp behind after a partially failed rebuild.
    fs.rmSync(stamp, { force: true });
    try {
      runBuild(part, root);
      const built = outputSnapshot(root, part);
      const sentinel = part === 'engine' ? 'dist/bin/codegraph.js' : 'dist/viewer/index.html';
      if (!fs.existsSync(path.join(root, sentinel))) throw new Error(`Build did not produce ${sentinel}`);
      fs.writeFileSync(stamp, JSON.stringify({ inputs, outputs: built }));
    } catch (error) {
      throw new Error(`[test setup] ${part} build failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
}

/**
 * Runtime files the staged conformance suites (`source-indexing`,
 * `query-pool`, `kernel-wide-comments`, `explore-guard-grammars`) load from
 * `CODEGRAPH_TEST_DIST`, directly or through the staged engine they spawn:
 * the CLI and entry points they require, the query-pool worker files, and
 * the schema/grammars the staged engine reads from its own dist. No staged
 * suite reads the viewer, so `dist/viewer/` is deliberately not required.
 */
const STAGED_TEST_DIST_FILES = [
  'bin/codegraph.js',
  'index.js',
  'file-limits.js',
  'project-config.js',
  'db/schema.sql',
  'mcp/tools.js',
  'mcp/query-pool.js',
  'mcp/engine.js',
  'mcp/query-worker.js',
  'graph/branch-guards.js',
  'extraction/grammars.js',
  'extraction/tree-sitter.js',
  'extraction/kernel/index.js',
  'extraction/kernel/decode.js',
] as const;

/** Exported for isolated filesystem fixtures; Vitest calls it via `setup`. */
export function ensureStagedTestDist(stagedDist: string): void {
  const fail = (detail: string): never => {
    throw new Error(`[test setup] CODEGRAPH_TEST_DIST=${stagedDist || '(empty)'} ${detail}`);
  };
  if (!stagedDist.trim()) fail('is empty; refusing to fall back to a source-dist build.');
  const root = path.resolve(stagedDist);
  if (!fs.existsSync(root)) fail('does not exist; refusing to fall back to a source-dist build.');
  if (!fs.statSync(root).isDirectory()) fail('is not a directory; refusing to fall back to a source-dist build.');

  const missing: string[] = [];
  for (const file of STAGED_TEST_DIST_FILES) {
    let fileStat: fs.Stats | undefined;
    try {
      fileStat = fs.statSync(path.join(root, file));
    } catch { /* recorded below */ }
    if (!fileStat?.isFile() || fileStat.size === 0) missing.push(file);
  }
  const wasmDir = path.join(root, 'extraction/wasm');
  let hasWasm = false;
  try {
    hasWasm = fs.readdirSync(wasmDir).some(name => name.endsWith('.wasm'));
  } catch { /* recorded below */ }
  if (!hasWasm) missing.push('extraction/wasm/*.wasm');
  if (missing.length > 0) {
    fail(`is missing or empty staged artifact(s): ${missing.join(', ')}; refusing to fall back to a source-dist build.`);
  }
}

export default function setup(): void {
  const stagedDist = process.env.CODEGRAPH_TEST_DIST;
  if (stagedDist !== undefined) {
    ensureStagedTestDist(stagedDist);
    return;
  }
  ensureTestDist(ROOT);
}
