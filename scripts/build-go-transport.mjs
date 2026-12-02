import { execFileSync } from 'node:child_process';
import console from 'node:console';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceDir = path.join(rootDir, 'transport-go');
const outDir = path.join(rootDir, 'dist', 'bin');
const outBinary = path.join(outDir, process.platform === 'win32' ? 'go-upstream-transport.exe' : 'go-upstream-transport');

function resolveGoBinary() {
  const candidates = [
    process.env.GO_BIN,
    'go',
    '/usr/local/go/bin/go',
    '/usr/bin/go',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['version'], { stdio: 'ignore' });
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

if (!fs.existsSync(path.join(sourceDir, 'go.mod'))) {
  process.exit(0);
}

const goBin = resolveGoBinary();
if (!goBin) {
  if (process.env.AG_PROXY_REQUIRE_GO_TRANSPORT === 'true') {
    console.error('Go toolchain not found while AG_PROXY_REQUIRE_GO_TRANSPORT=true');
    process.exit(1);
  }
  console.warn('[build-go-transport] Go toolchain not found; skipping native Go transport binary build.');
  process.exit(0);
}

fs.mkdirSync(outDir, { recursive: true });
execFileSync(
  goBin,
  ['build', '-trimpath', '-ldflags=-s -w', '-o', outBinary, '.'],
  {
    cwd: sourceDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      CGO_ENABLED: '0',
    },
  },
);
if (process.platform !== 'win32') {
  fs.chmodSync(outBinary, 0o755);
}
console.log(`[build-go-transport] Built ${path.relative(rootDir, outBinary)}`);
