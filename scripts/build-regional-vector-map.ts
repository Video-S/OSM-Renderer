import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveOverijsselIndexPath } from '../src/server/osm/overijsselConfig';
import type { RegionalMosaicPresetId } from '../src/world/tiling/RegionalMosaicPlan';
import {
  buildRegionalVectorMapFromOsmStore,
  writeSyntheticRegionalVectorMapPack,
} from '../src/server/regionalMap/RegionalVectorMapBuilder';

export interface BuildRegionalVectorMapCliOptions {
  preset: RegionalMosaicPresetId;
  synthetic: boolean;
  indexPath: string;
  outPath: string;
  force: boolean;
  allowCustomSnapshot: boolean;
}

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

function isTruthy(val: string | undefined): boolean {
  return Boolean(val && TRUTHY.has(val.trim().toLowerCase()));
}

export function defaultRegionalVectorMapOutPath(
  preset: RegionalMosaicPresetId,
  synthetic: boolean,
  cwd: string = process.cwd()
): string {
  const suffix = synthetic ? `${preset}-synthetic.rvmap.sqlite` : `${preset}.rvmap.sqlite`;
  return path.resolve(cwd, 'data', 'osm', 'regional-vector-map', suffix);
}

/**
 * Parses CLI flags and environment variables for `scripts/build-regional-vector-map.ts`.
 * Supports both `--flag=value` and `--flag value` forms plus `OVERIJSSEL_RVMAP_*` and
 * `npm_config_*` fallbacks for PowerShell compatibility.
 */
export function parseBuildRegionalVectorMapCli(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): BuildRegionalVectorMapCliOptions {
  let preset: RegionalMosaicPresetId = 'twente-full';
  let synthetic =
    isTruthy(env.OVERIJSSEL_RVMAP_SYNTHETIC) || isTruthy(env.npm_config_synthetic);
  let indexPath =
    env.OVERIJSSEL_INDEX_PATH?.trim() ||
    env.npm_config_index?.trim() ||
    resolveOverijsselIndexPath(cwd);
  let outPathExplicit: string | null =
    env.OVERIJSSEL_REGIONAL_VECTOR_MAP_OUT?.trim() ||
    env.npm_config_out?.trim() ||
    null;
  let force = isTruthy(env.OVERIJSSEL_FORCE) || isTruthy(env.npm_config_force);
  let allowCustomSnapshot =
    isTruthy(env.OVERIJSSEL_ALLOW_CUSTOM_SNAPSHOT) ||
    isTruthy(env.npm_config_allow_custom_snapshot);

  const envPreset =
    env.OVERIJSSEL_RVMAP_PRESET?.trim() || env.npm_config_preset?.trim();
  if (envPreset === 'twente-pilot' || envPreset === 'twente-full') {
    preset = envPreset;
  }

  const readVal = (idx: number, flag: string): { value: string; nextIdx: number } => {
    const arg = argv[idx];
    if (arg.startsWith(`${flag}=`)) {
      return { value: arg.slice(flag.length + 1).trim(), nextIdx: idx };
    }
    const next = argv[idx + 1];
    if (typeof next === 'string' && !next.startsWith('--')) {
      return { value: next.trim(), nextIdx: idx + 1 };
    }
    return { value: '', nextIdx: idx };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--preset' || arg.startsWith('--preset=')) {
      const res = readVal(i, '--preset');
      if (res.value === 'twente-pilot' || res.value === 'twente-full') {
        preset = res.value;
      } else if (res.value) {
        throw new Error(
          `Unsupported --preset "${res.value}" (supported: twente-pilot, twente-full).`
        );
      }
      i = res.nextIdx;
    } else if (arg === '--index' || arg.startsWith('--index=')) {
      const res = readVal(i, '--index');
      if (res.value) indexPath = path.resolve(cwd, res.value);
      i = res.nextIdx;
    } else if (arg === '--out' || arg.startsWith('--out=')) {
      const res = readVal(i, '--out');
      if (res.value) outPathExplicit = path.resolve(cwd, res.value);
      i = res.nextIdx;
    } else if (arg === '--synthetic') {
      synthetic = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--allow-custom-snapshot') {
      allowCustomSnapshot = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: npx tsx scripts/build-regional-vector-map.ts [options]',
          '  --preset=twente-full|twente-pilot   Regional extent preset (default: twente-full)',
          '  --index=<path>                      Canonical Overijssel SQLite index path',
          '  --out=<path>                        Output .rvmap.sqlite path (does not overwrite without --force)',
          '  --synthetic                         Build deterministic synthetic Twente fixture pack instead of reading OSM SQLite',
          '  --force                             Overwrite existing output .rvmap.sqlite file',
          '  --allow-custom-snapshot             Allow non-canonical Overijssel SQLite snapshot',
        ].join('\n')
      );
      process.exit(0);
    }
  }

  const outPath = outPathExplicit ?? defaultRegionalVectorMapOutPath(preset, synthetic, cwd);
  return {
    preset,
    synthetic,
    indexPath,
    outPath,
    force,
    allowCustomSnapshot,
  };
}

export async function runBuildRegionalVectorMapCli(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const opts = parseBuildRegionalVectorMapCli(argv, env);
  const result = opts.synthetic
    ? writeSyntheticRegionalVectorMapPack({
        outPath: opts.outPath,
        preset: opts.preset,
        force: opts.force,
      })
    : buildRegionalVectorMapFromOsmStore({
        spatialIndexPath: opts.indexPath,
        outPath: opts.outPath,
        preset: opts.preset,
        force: opts.force,
        storeOptions: { allowCustomSnapshot: opts.allowCustomSnapshot },
        onProgress: (msg) => console.log(`[regional-map] ${msg}`),
      });

  console.log(
    JSON.stringify(
      {
        status: 'ok',
        outPath: result.outPath,
        fileSizeBytes: result.fileSizeBytes,
        elapsedMs: result.elapsedMs,
        regionId: result.metadata.regionId,
        snapshotId: result.metadata.snapshotId,
        snapshotMode: result.metadata.snapshotMode,
        totalFeatures: result.metadata.totalFeatures,
        totalVertices: result.metadata.totalVertices,
        totalRawBytes: result.metadata.totalRawBytes,
        totalCompressedBytes: result.metadata.totalCompressedBytes,
        omittedCounts: result.metadata.omittedCounts,
      },
      null,
      2
    )
  );
}

const isMain =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  runBuildRegionalVectorMapCli().catch((err) => {
    console.error('[regional-map] Build failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
