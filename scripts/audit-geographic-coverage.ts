import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  formatGeographicCoverageAuditMarkdown,
  runGeographicCoverageAudit,
  type GeographicCoverageAuditReport,
} from '../src/server/osm/GeographicCoverageAudit';
import {
  OVERIJSSEL_INDEX_FILENAME,
  OVERIJSSEL_PBF_FILENAME,
  resolveOverijsselDataDir,
} from '../src/server/osm/overijsselConfig';

export interface GeographicCoverageAuditCliArgs {
  pbfPath: string | null;
  indexPath: string | null;
  localMosaicPath: string | null;
  regionalMapPath: string | null;
  outJsonPath: string | null;
  outMdPath: string | null;
  allowCustomSnapshot: boolean;
  maxRepresentativeIds: number;
  localMosaicMaxSampleTiles: number;
  strict: boolean;
  quiet: boolean;
  help: boolean;
}

function readArgValue(argv: readonly string[], index: number, flag: string): {
  value: string;
  consumedNext: boolean;
} {
  const token = argv[index];
  const eqIdx = token.indexOf('=');
  if (eqIdx !== -1) {
    return { value: token.slice(eqIdx + 1), consumedNext: false };
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('--')) {
    throw new Error(`Missing value for CLI flag ${flag}`);
  }
  return { value: next, consumedNext: true };
}

export function parseGeographicCoverageAuditCliArgs(
  argv: readonly string[],
  repoRoot: string = process.cwd()
): GeographicCoverageAuditCliArgs {
  const dataDir = resolveOverijsselDataDir(repoRoot);
  let useDefaults = true;
  let pbfPath: string | null | undefined;
  let indexPath: string | null | undefined;
  let localMosaicPath: string | null | undefined;
  let regionalMapPath: string | null | undefined;
  let outJsonPath: string | null = path.join(
    repoRoot,
    'benchmarks',
    'results',
    'tkt047-geographic-coverage-audit.json'
  );
  let outMdPath: string | null = path.join(
    repoRoot,
    'benchmarks',
    'results',
    'tkt047-geographic-coverage-audit.md'
  );
  let allowCustomSnapshot = false;
  let maxRepresentativeIds = 5;
  let localMosaicMaxSampleTiles = 32;
  let strict = false;
  let quiet = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--no-defaults') {
      useDefaults = false;
    } else if (arg === '--allow-custom-snapshot') {
      allowCustomSnapshot = true;
    } else if (arg === '--strict') {
      strict = true;
    } else if (arg === '--quiet') {
      quiet = true;
    } else if (arg === '--no-pbf') {
      pbfPath = null;
    } else if (arg === '--no-index') {
      indexPath = null;
    } else if (arg === '--no-local-mosaic') {
      localMosaicPath = null;
    } else if (arg === '--no-regional-map') {
      regionalMapPath = null;
    } else if (arg === '--pbf' || arg.startsWith('--pbf=')) {
      const r = readArgValue(argv, i, '--pbf');
      pbfPath = r.value.trim() || null;
      if (r.consumedNext) i++;
    } else if (arg === '--index' || arg.startsWith('--index=')) {
      const r = readArgValue(argv, i, '--index');
      indexPath = r.value.trim() || null;
      if (r.consumedNext) i++;
    } else if (arg === '--local-mosaic' || arg.startsWith('--local-mosaic=')) {
      const r = readArgValue(argv, i, '--local-mosaic');
      localMosaicPath = r.value.trim() || null;
      if (r.consumedNext) i++;
    } else if (arg === '--regional-map' || arg.startsWith('--regional-map=')) {
      const r = readArgValue(argv, i, '--regional-map');
      regionalMapPath = r.value.trim() || null;
      if (r.consumedNext) i++;
    } else if (arg === '--out-json' || arg.startsWith('--out-json=')) {
      const r = readArgValue(argv, i, '--out-json');
      outJsonPath = r.value.trim() === 'none' ? null : path.resolve(repoRoot, r.value.trim());
      if (r.consumedNext) i++;
    } else if (arg === '--out-md' || arg.startsWith('--out-md=')) {
      const r = readArgValue(argv, i, '--out-md');
      outMdPath = r.value.trim() === 'none' ? null : path.resolve(repoRoot, r.value.trim());
      if (r.consumedNext) i++;
    } else if (arg === '--max-samples' || arg.startsWith('--max-samples=')) {
      const r = readArgValue(argv, i, '--max-samples');
      const parsed = Number.parseInt(r.value, 10);
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 100) {
        throw new Error(`Invalid --max-samples value: ${r.value}`);
      }
      maxRepresentativeIds = parsed;
      if (r.consumedNext) i++;
    } else if (arg === '--sample-tiles' || arg.startsWith('--sample-tiles=')) {
      const r = readArgValue(argv, i, '--sample-tiles');
      const parsed = Number.parseInt(r.value, 10);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2000) {
        throw new Error(`Invalid --sample-tiles value: ${r.value}`);
      }
      localMosaicMaxSampleTiles = parsed;
      if (r.consumedNext) i++;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return {
    pbfPath:
      pbfPath !== undefined
        ? pbfPath
        : useDefaults
          ? path.join(dataDir, OVERIJSSEL_PBF_FILENAME)
          : null,
    indexPath:
      indexPath !== undefined
        ? indexPath
        : useDefaults
          ? path.join(dataDir, OVERIJSSEL_INDEX_FILENAME)
          : null,
    localMosaicPath:
      localMosaicPath !== undefined
        ? localMosaicPath
        : useDefaults
          ? path.join(dataDir, 'twente-full-1024m', 'mosaic.json')
          : null,
    regionalMapPath:
      regionalMapPath !== undefined
        ? regionalMapPath
        : useDefaults
          ? path.join(dataDir, 'regional-vector-map', 'twente-full-v12.rvmap.sqlite')
          : null,
    outJsonPath,
    outMdPath,
    allowCustomSnapshot,
    maxRepresentativeIds,
    localMosaicMaxSampleTiles,
    strict,
    quiet,
    help,
  };
}

function writeAtomicUtf8(targetPath: string, content: string): void {
  const resolved = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf-8');
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function printGeographicCoverageAuditHelp(): void {
  console.log(`
TKT-047 — Reusable Geographic Coverage & Correctness Audit (Read-Only)

Usage:
  npm run osm:audit-coverage -- [options]

Options:
  --pbf <path>              Path to Overijssel .osm.pbf source (default: data/osm/overijssel-261114.osm.pbf)
  --index <path>            Path to SQLite spatial index (default: data/osm/overijssel-261114-8ae28196.sqlite)
  --local-mosaic <path>     Path to baked Local 3D mosaic.json (default: data/osm/twente-full-1024m/mosaic.json)
  --regional-map <path>     Path to baked Regional 2D .rvmap.sqlite (default: data/osm/regional-vector-map/twente-full-v12.rvmap.sqlite)
  --no-pbf                  Skip PBF scan
  --no-index                Skip SQLite index scan
  --no-local-mosaic         Skip Local 3D mosaic inspection
  --no-regional-map         Skip Regional 2D pack inspection
  --no-defaults             Do not populate default data/osm/* input paths
  --out-json <path|none>    Output machine-readable JSON path (default: benchmarks/results/tkt047-geographic-coverage-audit.json)
  --out-md <path|none>      Output human-readable Markdown path (default: benchmarks/results/tkt047-geographic-coverage-audit.md)
  --allow-custom-snapshot   Permit non-canonical snapshots without warning
  --max-samples <N>         Max representative OSM IDs per finding/combination (default: 5)
  --sample-tiles <N>        Max non-empty Local 3D tiles decoded for tag inspection (default: 32)
  --strict                  Exit with code 2 if any requested input asset is unavailable/error
  --quiet                   Suppress progress output
  -h, --help                Show this help text
`.trim());
}

export async function runGeographicCoverageAuditCli(
  argv: readonly string[],
  repoRoot: string = process.cwd()
): Promise<{ exitCode: number; report: GeographicCoverageAuditReport | null }> {
  const args = parseGeographicCoverageAuditCliArgs(argv, repoRoot);
  if (args.help) {
    printGeographicCoverageAuditHelp();
    return { exitCode: 0, report: null };
  }

  const log = args.quiet ? () => {} : (msg: string) => console.log(msg);
  const t0 = performance.now();
  log('[TKT-047] Starting read-only geographic coverage & correctness audit...');

  const report = await runGeographicCoverageAudit({
    pbfPath: args.pbfPath,
    indexPath: args.indexPath,
    localMosaicPath: args.localMosaicPath,
    regionalMapPath: args.regionalMapPath,
    allowCustomSnapshot: args.allowCustomSnapshot,
    maxRepresentativeIds: args.maxRepresentativeIds,
    localMosaicMaxSampleTiles: args.localMosaicMaxSampleTiles,
    onProgress: log,
  });

  const md = formatGeographicCoverageAuditMarkdown(report);

  if (args.outJsonPath) {
    writeAtomicUtf8(args.outJsonPath, `${JSON.stringify(report, null, 2)}\n`);
    log(`[TKT-047] Wrote JSON report: ${args.outJsonPath}`);
  }
  if (args.outMdPath) {
    writeAtomicUtf8(args.outMdPath, md);
    log(`[TKT-047] Wrote Markdown report: ${args.outMdPath}`);
  }

  const elapsedSec = ((performance.now() - t0) / 1000).toFixed(2);
  log(
    `[TKT-047] Completed in ${elapsedSec}s | inputs: ` +
      `pbf=${report.inputs.pbfSource.status}, ` +
      `index=${report.inputs.sqliteIndex.status}, ` +
      `local3d=${report.inputs.local3dMosaic.status}, ` +
      `regional2d=${report.inputs.regional2dPack.status} | ` +
      `matrix rows=${report.coverageMatrix.length}, findings=${report.findingsRegister.length}`
  );

  if (args.strict) {
    const requestedInputs = [
      args.pbfPath ? report.inputs.pbfSource : null,
      args.indexPath ? report.inputs.sqliteIndex : null,
      args.localMosaicPath ? report.inputs.local3dMosaic : null,
      args.regionalMapPath ? report.inputs.regional2dPack : null,
    ].filter((x): x is NonNullable<typeof x> => x !== null);
    const hasMissing = requestedInputs.some((i) => i.status !== 'available');
    if (hasMissing) {
      log('[TKT-047] --strict mode: one or more requested inputs were unavailable or errored.');
      return { exitCode: 2, report };
    }
  }

  return { exitCode: 0, report };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  runGeographicCoverageAuditCli(process.argv.slice(2))
    .then(({ exitCode }) => {
      if (exitCode !== 0) process.exit(exitCode);
    })
    .catch((err) => {
      console.error(`[TKT-047] Audit failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
