#!/usr/bin/env node
/**
 * build-zip.mjs — stage the built plugin into an uploadable ZIP.
 *
 *     npm run package                      # → out/<id>-<version>.zip
 *
 * Plain `tsc` output, shipped as-is: the only network call goes through the
 * host's own `fetch`, so nothing needs bundling.
 *
 * ## Archive layout: FLAT, on purpose
 *
 * The archive root holds `manifest.yaml`, `package.json` and `dist/` directly —
 * no wrapping directory, the same shape the other idaria plugins publish.
 */

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const pkgRoot = process.cwd();

/** Everything the host needs at runtime. `node_modules` must never be in here. */
const REQUIRED_FILES = ['manifest.yaml'];
const REQUIRED_DIRS = ['dist'];
const OPTIONAL_FILES = ['README.md', 'LICENSE', 'NOTICE'];
const OPTIONAL_DIRS = ['assets', 'skills'];

/** The manifest's `lifecycle.entry`. Its absence means `tsc` did not finish. */
const REQUIRED_IN_DIST = ['plugin.js'];

const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));
if (!pkg.name || !pkg.version) {
  throw new Error('package.json: "name" and "version" are required');
}

// --- version drift guard ---------------------------------------------------
// The version lives in two files and the idaria Hub reads the MANIFEST, not
// package.json. When they disagree, the published artifact carries a different
// version than the repository believes it cut — which is how a release ends up
// unattributable to a commit. Measured drift of exactly this kind is why the
// check is here rather than in a reviewer's head.
const manifestText = readFileSync(join(pkgRoot, 'manifest.yaml'), 'utf8');
const manifestVersion = manifestText.match(/^\s{2}version:\s*["']?([^"'\s]+)/m)?.[1];
if (!manifestVersion) {
  throw new Error('manifest.yaml: could not read identity.version');
}
if (manifestVersion !== pkg.version) {
  throw new Error(
    `version drift: package.json says ${pkg.version}, manifest.yaml says ${manifestVersion}. ` +
      'The idaria Hub reads the manifest — bump both.',
  );
}

// --- clean build (idaria-plugin-starter#15) -------------------------------
// The ZIP must hold exactly what this run compiled. `tsc` never deletes
// output, and a leftover *.tsbuildinfo makes it skip files it believes are
// already emitted: the ZIP would miss a module (the plugin then fails to load
// on the host) or carry files of deleted sources. So every run empties dist/,
// drops the build-info files and runs the steps of `npm run build` before
// anything is staged; a type error stops it. The ZIP of this version goes
// first, so a failed run cannot leave the previous one looking current.
const BUILD_STEPS = ['node_modules/typescript/bin/tsc'];
for (const step of BUILD_STEPS) assertBuildStepInstalled(step);
rmSync(join(pkgRoot, 'out', `${pkg.name.replace(/^@/, '').replace(/\//g, '-')}-${pkg.version}.zip`), { force: true });
rmSync(join(pkgRoot, 'dist'), { recursive: true, force: true });
for (const file of readdirSync(pkgRoot)) {
  if (file.endsWith('.tsbuildinfo')) rmSync(join(pkgRoot, file), { force: true });
}
for (const step of BUILD_STEPS) runBuildStep(step);

// --- stage -----------------------------------------------------------------
const safeName = pkg.name.replace(/^@/, '').replace(/\//g, '-');
const outDir = join(pkgRoot, 'out');
const stageDir = join(outDir, `${safeName}-${pkg.version}-stage`);
rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });

for (const rel of REQUIRED_FILES) {
  const src = join(pkgRoot, rel);
  if (!existsSync(src)) throw new Error(`missing required file: ${rel}`);
  cpSync(src, join(stageDir, rel));
  console.log(`  + ${rel}`);
}

// --- package.json, without devDependencies ---------------------------------
// devDependencies are meaningless inside a published artifact — nothing ever
// installs them from a plugin ZIP — and some of them point at sibling
// checkouts (`file:../odoo-bot/middleware/...`). Shipping those paths embeds
// one machine's directory layout in a public artifact, and any host that did
// run an install against it would fail on a path that exists nowhere but on
// the machine that cut the release. Every artifact the idaria Hub holds today was cut
// from the monorepo, whose package.json carried no devDependencies at all — so
// stripping keeps the output matching what has always been published instead
// of silently changing it on the first release cut from this repo.
const stagedPkg = { ...pkg };
delete stagedPkg.devDependencies;
writeFileSync(join(stageDir, 'package.json'), `${JSON.stringify(stagedPkg, null, 2)}\n`);
console.log('  + package.json (devDependencies stripped)');

for (const rel of REQUIRED_DIRS) {
  const src = join(pkgRoot, rel);
  if (!existsSync(src)) {
    throw new Error(`missing required dir: ${rel}/ — \`tsc\` emitted no dist/, check outDir/noEmit in tsconfig.json`);
  }
  cpSync(src, join(stageDir, rel), { recursive: true });
  console.log(`  + ${rel}/`);
}

for (const rel of [...OPTIONAL_FILES, ...OPTIONAL_DIRS]) {
  const src = join(pkgRoot, rel);
  if (!existsSync(src)) continue;
  cpSync(src, join(stageDir, rel), { recursive: true });
  console.log(`  + ${rel}${statSync(src).isDirectory() ? '/' : ''}`);
}

for (const rel of REQUIRED_IN_DIST) {
  if (!existsSync(join(stageDir, 'dist', rel))) {
    throw new Error(`staged dist/ is missing ${rel} — the build artefact is incomplete`);
  }
}

// --- zip -------------------------------------------------------------------
const zipPath = join(outDir, `${safeName}-${pkg.version}.zip`);
rmSync(zipPath, { force: true });
createFlatZip({ zipPath, stageDir });

console.log(`✓ built ${zipPath} (${statSync(zipPath).size} bytes)`);

/**
 * Archive the CONTENTS of `stageDir` at the archive root, using whichever
 * zipper this machine has. `zip` is tried first; on Windows it is usually
 * absent, so 7-Zip and PowerShell's `Compress-Archive` follow. All three are
 * invoked so the payload lands flat — `Compress-Archive` needs the `/*` glob
 * for that, since pointing it at the directory itself would nest one level.
 */
function createFlatZip({ zipPath, stageDir }) {
  const EXCLUDES = ['*.DS_Store', 'node_modules/*', '*.tsbuildinfo'];
  const strategies = [
    {
      label: 'zip',
      cmd: 'zip',
      args: ['-r', '-q', zipPath, '.', ...EXCLUDES.flatMap((p) => ['-x', p])],
      opts: { cwd: stageDir, stdio: 'inherit' },
    },
    {
      label: '7z',
      cmd: '7z',
      args: ['a', '-tzip', '-bd', '-bso0', zipPath, '.'],
      opts: { cwd: stageDir, stdio: 'inherit' },
    },
    {
      label: 'Compress-Archive',
      cmd: process.platform === 'win32' ? 'powershell' : 'pwsh',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Compress-Archive -Path '${stageDir.replace(/'/g, "''")}/*' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`,
      ],
      opts: { stdio: 'inherit' },
    },
  ];

  const attempted = [];
  for (const s of strategies) {
    const res = spawnSync(s.cmd, s.args, s.opts);
    if (res.error?.code === 'ENOENT') {
      attempted.push(`${s.label} (not found)`);
      continue;
    }
    if (res.error) {
      attempted.push(`${s.label} (${res.error.message})`);
      continue;
    }
    if (res.status === 0 && existsSync(zipPath)) return;
    attempted.push(`${s.label} (exit ${res.status})`);
  }

  throw new Error(
    `could not create ${zipPath} — no working zip tool. Tried: ${attempted.join(', ')}. ` +
      'Install `zip`, install 7-Zip (`7z`), or ensure PowerShell (Compress-Archive) is available.',
  );
}

/** Checked before anything is deleted, so a missing `npm ci` costs nothing. */
function assertBuildStepInstalled(script) {
  if (!existsSync(join(pkgRoot, script))) {
    console.error(`✗ no ZIP built: ${script} not found — run \`npm ci\` first.`);
    process.exit(1);
  }
}

/**
 * Run one build step (a Node script, relative to the package root) with this
 * Node, without a shell. Exits instead of throwing: the step has printed its
 * own errors, a stack trace would only bury them.
 */
function runBuildStep(script) {
  const res = spawnSync(process.execPath, [join(pkgRoot, script)], { cwd: pkgRoot, stdio: 'inherit' });
  if (res.status !== 0) {
    const why = res.error?.message ?? (res.signal ? `signal ${res.signal}` : `exit ${res.status}`);
    console.error(`✗ no ZIP built: ${script} failed (${why}) — fix the errors above.`);
    process.exit(1);
  }
}
