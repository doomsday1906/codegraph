/**
 * Resolved package version, computed once at module load.
 *
 * The runtime identity is the rendezvous datum between cooperating daemon and
 * proxy processes: the daemon advertises its version in the hello line, and
 * the proxy refuses to share IPC across a mismatch (falls back to direct
 * mode). Keeping the resolution in one place avoids drift between the CLI
 * `--version` output (which reads `package.json` directly) and the base package
 * identity. Maintained deployments add their exact source commit for the
 * daemon handshake so two builds of the same upstream version stay distinct.
 *
 * Resolution strategy: read the bundled `package.json` two levels up from
 * this file — same relative position whether we're loaded from `src/mcp/` or
 * the `dist/mcp/` output, since `tsc` preserves the layout. If reading fails
 * (e.g. the package was unpacked oddly), fall back to "0.0.0-unknown" — a
 * sentinel that will never match a real version, so the proxy harmlessly
 * falls back to direct mode.
 */

import * as fs from 'fs';
import * as path from 'path';

/** The `package.json` of the install this process runs from. */
export const CodeGraphPackageJsonPath = path.join(__dirname, '..', '..', 'package.json');

function readPackageVersion(): string {
  try {
    const raw = fs.readFileSync(CodeGraphPackageJsonPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version === 'string' && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // Fall through to sentinel.
  }
  return '0.0.0-unknown';
}

export const CodeGraphPackageVersion = readPackageVersion();

/** Exact runtime identity of the package whose `package.json` is at `pkgPath`. */
function runtimeIdentity(pkgPath: string): string {
  const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const revision = parsed.agentworkspace?.revision;
  return typeof revision === 'string' && /^[a-f0-9]{40}$/.test(revision)
    ? `${parsed.version}+aw.${revision}` : parsed.version;
}

/** A maintained build must not attach to a different commit's daemon. */
export const CodeGraphRuntimeIdentity = (() => {
  try {
    return runtimeIdentity(CodeGraphPackageJsonPath);
  } catch { /* Ordinary upstream installations use the package version. */ }
  return CodeGraphPackageVersion;
})();

/** Where a maintained deployment keeps the release its launcher starts (scripts/deploy-local.mjs). */
const deployment: { installed?: unknown; launcher?: unknown } = (() => {
  try { return JSON.parse(fs.readFileSync(CodeGraphPackageJsonPath, 'utf8')).agentworkspace ?? {}; } catch { return {}; }
})();

/** The launcher of a maintained deployment; null for other installations. */
export const InstalledLauncher = typeof deployment.launcher === 'string' ? deployment.launcher : null;

/**
 * Identity of the release the launcher starts now, or null when unknown. A
 * process whose own identity differs is superseded: an upgrade happened while it ran.
 */
export function installedRuntimeIdentity(): string | null {
  if (typeof deployment.installed !== 'string') return null;
  try { return runtimeIdentity(path.join(deployment.installed, 'package.json')); } catch { return null; }
}

/**
 * Whether `version` is a CodeGraph release older than `than` — the test a
 * launcher applies before it replaces a running daemon (#2335). Compare the
 * numeric release for plain versions and exact maintained identities. The
 * maintained revision still distinguishes builds for IPC, but it gives
 * neither build precedence within one release. Prereleases, unknown build
 * suffixes and the "0.0.0-unknown" sentinel do not compare.
 */
export function isOlderRelease(version: string, than: string): boolean {
  const a = parseRelease(version);
  const b = parseRelease(than);
  if (!a || !b) return false;
  if (a[0] !== b[0]) return a[0] < b[0];
  if (a[1] !== b[1]) return a[1] < b[1];
  return a[2] < b[2];
}

function parseRelease(version: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:\+aw\.[a-f0-9]{40})?$/.exec(version);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
