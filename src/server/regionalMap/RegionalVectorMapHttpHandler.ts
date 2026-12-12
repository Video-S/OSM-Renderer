import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { Request, Response } from 'express';
import {
  RVMAP_FORMAT_ID,
  RVMAP_SCHEMA_VERSION,
  REGIONAL_VECTOR_LAYER_IDS,
  REGIONAL_VECTOR_LAYER_SPEC_BY_ID,
  encodeRegionalLayerPayload,
  type RegionalVectorLayerId,
  type RegionalVectorLayerManifestEntry,
  type RegionalVectorMapManifest,
  type RegionalVectorMapMetadata,
} from '../../world/regionalMap/RegionalVectorMapContract';
import {
  buildSyntheticRegionalVectorMapDataset,
} from './RegionalVectorMapBuilder';
import {
  RegionalVectorMapPackError,
  RegionalVectorMapSqliteStore,
} from './RegionalVectorMapSqliteStore';

export const DEFAULT_REGIONAL_VECTOR_MAP_CANDIDATES: readonly string[] = Object.freeze([
  'data/osm/regional-vector-map/twente-full.rvmap.sqlite',
  'data/osm/regional-vector-map/twente-pilot.rvmap.sqlite',
]);

const ALLOWED_LAYER_ID_SET = new Set<string>(REGIONAL_VECTOR_LAYER_IDS);

export function resolveRegionalVectorMapPath(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): { packPath: string | null; explicitOverride: boolean } {
  const custom = env.OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH?.trim();
  if (custom) {
    return { packPath: path.resolve(cwd, custom), explicitOverride: true };
  }
  for (const rel of DEFAULT_REGIONAL_VECTOR_MAP_CANDIDATES) {
    const candidate = path.resolve(cwd, rel);
    if (fs.existsSync(candidate)) {
      return { packPath: candidate, explicitOverride: false };
    }
  }
  return { packPath: null, explicitOverride: false };
}

const TRUTHY_ENV_FLAGS = new Set(['1', 'true', 'yes', 'on']);

function isEnvFlagEnabled(val: string | undefined): boolean {
  return Boolean(val && TRUTHY_ENV_FLAGS.has(val.trim().toLowerCase()));
}

export interface RegionalVectorMapHttpHandlerOptions {
  /** Explicit `.rvmap.sqlite` path; if omitted, resolves via env/auto-discovery. */
  packPath?: string | null;
  /**
   * Whether to serve an in-memory synthetic Twente fixture when no `.rvmap.sqlite` is found.
   * Defaults to `true` ONLY in non-production (`NODE_ENV !== 'production'`) with no explicit pack override;
   * outside development (`NODE_ENV === 'production'`), defaults to `false` unless
   * `OVERIJSSEL_REGIONAL_VECTOR_MAP_ALLOW_SYNTHETIC=true` is explicitly configured.
   */
  allowSyntheticFallback?: boolean;
  /** Explicit opt-in required to open `snapshotMode: 'synthetic'` SQLite packs (default: env flag or `false`). */
  allowSyntheticPack?: boolean;
  /** Explicit opt-in required to open `snapshotMode: 'custom'` SQLite packs (default: env flag or `false`). */
  allowCustomSnapshot?: boolean;
  /** Base API URL advertised in manifest layer entries. */
  apiBaseUrl?: string;
  /** Optional snapshot identity enforcement for canonical packs (defaults to canonical Overijssel snapshot). */
  expectedSnapshotId?: string;
  expectedSourceSha256?: string;
  /** Optional process environment override for deterministic testing. */
  env?: NodeJS.ProcessEnv;
}

interface SyntheticRuntimeCache {
  manifest: RegionalVectorMapManifest;
  compressedByLayer: Map<RegionalVectorLayerId, Buffer>;
  rawByLayer: Map<RegionalVectorLayerId, Buffer>;
  shaByLayer: Map<RegionalVectorLayerId, string>;
}

function buildSyntheticRuntimeCache(apiBaseUrl: string): SyntheticRuntimeCache {
  const cleanBase = apiBaseUrl.replace(/\/+$/, '');
  const { metadata: baseMeta, featuresByLayer } =
    buildSyntheticRegionalVectorMapDataset('twente-full');

  const compressedByLayer = new Map<RegionalVectorLayerId, Buffer>();
  const rawByLayer = new Map<RegionalVectorLayerId, Buffer>();
  const shaByLayer = new Map<RegionalVectorLayerId, string>();
  const layers: RegionalVectorLayerManifestEntry[] = [];

  let totalRawBytes = 0;
  let totalCompressedBytes = 0;

  for (const layerId of REGIONAL_VECTOR_LAYER_IDS) {
    const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
    const feats = featuresByLayer[layerId] ?? [];
    const { payload, vertexCount } = encodeRegionalLayerPayload({
      layerId,
      originEasting: baseMeta.originEasting,
      originNorthing: baseMeta.originNorthing,
      features: feats,
    });
    const rawBuf = Buffer.from(JSON.stringify(payload), 'utf-8');
    const compressedBuf = zlib.deflateSync(rawBuf, { level: 6 });
    const sha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');

    totalRawBytes += rawBuf.byteLength;
    totalCompressedBytes += compressedBuf.byteLength;

    rawByLayer.set(layerId, rawBuf);
    compressedByLayer.set(layerId, compressedBuf);
    shaByLayer.set(layerId, sha256);

    layers.push({
      layerId,
      label: spec.label,
      tier: spec.tier,
      maxResolutionMetersPerPx: spec.maxResolutionMetersPerPx,
      minResolutionMetersPerPx: spec.minResolutionMetersPerPx,
      featureCount: feats.length,
      vertexCount,
      rawBytes: rawBuf.byteLength,
      compressedBytes: compressedBuf.byteLength,
      sha256,
      url: `${cleanBase}/layers/${layerId}`,
    });
  }

  const metadata: RegionalVectorMapMetadata = {
    ...baseMeta,
    totalRawBytes,
    totalCompressedBytes,
  };

  return {
    manifest: {
      available: true,
      sourceKind: 'synthetic_fallback',
      packPath: null,
      fileSizeBytes: totalCompressedBytes,
      metadata,
      layers,
    },
    compressedByLayer,
    rawByLayer,
    shaByLayer,
  };
}

/**
 * Offline HTTP controller for serving `RVMAP1` regional vector maps (`/api/regional-map/*`).
 *
 * Security & correctness guarantees:
 * - Zero external network calls or third-party tile/font/basemap dependencies.
 * - No user-supplied filesystem paths; pack path comes solely from server configuration.
 * - `:layerId` route parameter validated strictly against closed `REGIONAL_VECTOR_LAYER_IDS` allowlist.
 * - Explicit `OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH` failures return 503 rather than silently falling back.
 */
export function createRegionalVectorMapHttpHandler(
  options?: RegionalVectorMapHttpHandlerOptions
): {
  manifestHandler: (req: Request, res: Response) => Promise<void>;
  layerHandler: (req: Request, res: Response) => Promise<void>;
  close: () => void;
} {
  const env = options?.env ?? process.env;
  const isProduction = (env.NODE_ENV ?? '').trim().toLowerCase() === 'production';
  const envAllowSynthetic = isEnvFlagEnabled(env.OVERIJSSEL_REGIONAL_VECTOR_MAP_ALLOW_SYNTHETIC);
  const envAllowCustom = isEnvFlagEnabled(env.OVERIJSSEL_ALLOW_CUSTOM_SNAPSHOT);

  const apiBaseUrl = options?.apiBaseUrl ?? '/api/regional-map';
  const resolvedConfig =
    options?.packPath !== undefined
      ? {
          packPath: options.packPath ? path.resolve(options.packPath) : null,
          explicitOverride: Boolean(options.packPath),
        }
      : resolveRegionalVectorMapPath(env);

  // Automatic synthetic fallback is restricted to development unless explicitly opted in
  const allowSyntheticFallback =
    options?.allowSyntheticFallback ??
    (!resolvedConfig.explicitOverride && (!isProduction || envAllowSynthetic));
  const allowSyntheticPack = options?.allowSyntheticPack ?? envAllowSynthetic;
  const allowCustomSnapshot = options?.allowCustomSnapshot ?? envAllowCustom;

  let openStore: RegionalVectorMapSqliteStore | null = null;
  let syntheticCache: SyntheticRuntimeCache | null = null;

  const close = (): void => {
    if (openStore) {
      openStore.close();
      openStore = null;
    }
    syntheticCache = null;
  };

  const ensureSource = ():
    | { kind: 'sqlite'; store: RegionalVectorMapSqliteStore }
    | { kind: 'synthetic'; cache: SyntheticRuntimeCache } => {
    if (openStore) {
      return { kind: 'sqlite', store: openStore };
    }

    const candidatePath = resolvedConfig.packPath;
    if (candidatePath) {
      if (!candidatePath.toLowerCase().endsWith('.rvmap.sqlite')) {
        throw new RegionalVectorMapPackError(
          `Regional vector map path "${candidatePath}" must have a .rvmap.sqlite extension.`,
          'RVMAP_INVALID_SCHEMA'
        );
      }
      if (fs.existsSync(candidatePath)) {
        openStore = new RegionalVectorMapSqliteStore(candidatePath, {
          expectedSnapshotId: options?.expectedSnapshotId,
          expectedSourceSha256: options?.expectedSourceSha256,
          allowSynthetic: allowSyntheticPack,
          allowCustomSnapshot,
        });
        return { kind: 'sqlite', store: openStore };
      }
      if (!allowSyntheticFallback) {
        throw new RegionalVectorMapPackError(
          `Configured regional vector map pack not found at "${candidatePath}". Run "npm run osm:build-regional-map" to generate it.`,
          'RVMAP_NOT_FOUND'
        );
      }
    }

    if (!allowSyntheticFallback) {
      throw new RegionalVectorMapPackError(
        isProduction
          ? 'No canonical regional vector map pack (.rvmap.sqlite) configured or found (synthetic fallback is disabled in production). Run "npm run osm:build-regional-map" and configure OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH.'
          : 'No regional vector map pack (.rvmap.sqlite) found. Run "npm run osm:build-regional-map" first.',
        'RVMAP_NOT_FOUND'
      );
    }

    if (!syntheticCache) {
      syntheticCache = buildSyntheticRuntimeCache(apiBaseUrl);
    }
    return { kind: 'synthetic', cache: syntheticCache };
  };

  const sendUnavailable = (res: Response, err: unknown): void => {
    close();
    const code =
      err instanceof RegionalVectorMapPackError ? err.code : 'RVMAP_UNAVAILABLE';
    res.status(503).json({
      available: false,
      code,
      error: err instanceof Error ? err.message : String(err),
    });
  };

  const manifestHandler = async (_req: Request, res: Response): Promise<void> => {
    try {
      const source = ensureSource();
      let manifest: RegionalVectorMapManifest;
      if (source.kind === 'sqlite') {
        const meta = source.store.getMetadata();
        manifest = {
          available: true,
          sourceKind: 'sqlite_pack',
          packPath: source.store.packPath,
          fileSizeBytes: source.store.getFileSizeBytes(),
          metadata: meta,
          layers: source.store.listManifestLayers(apiBaseUrl),
        };
      } else {
        manifest = source.cache.manifest;
      }

      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('X-RVMAP-Format', RVMAP_FORMAT_ID);
      res.setHeader('X-RVMAP-Schema-Version', RVMAP_SCHEMA_VERSION);
      res.setHeader('X-RVMAP-Source-Kind', manifest.sourceKind);
      res.setHeader('X-RVMAP-Snapshot-Mode', manifest.metadata.snapshotMode);
      res.setHeader('X-OSM-Snapshot-Id', manifest.metadata.snapshotId);
      res.setHeader('X-OSM-Source-Sha256', manifest.metadata.sourceSha256);
      res.status(200).json(manifest);
    } catch (err) {
      sendUnavailable(res, err);
    }
  };

  const layerHandler = async (req: Request, res: Response): Promise<void> => {
    try {
      const rawLayerId = String(req.params.layerId ?? '');
      if (!ALLOWED_LAYER_ID_SET.has(rawLayerId)) {
        res.status(400).json({
          code: 'RVMAP_INVALID_LAYER_ID',
          error: `Unknown regional vector layer "${rawLayerId}".`,
        });
        return;
      }
      const layerId = rawLayerId as RegionalVectorLayerId;
      const source = ensureSource();

      const acceptEncoding = String(req.headers['accept-encoding'] ?? '').toLowerCase();
      const wantsDeflate =
        req.query.compressed === '1' ||
        req.query.compressed === 'true' ||
        acceptEncoding.includes('deflate');

      let compressedBuf: Buffer;
      let rawBuf: Buffer | null = null;
      let sha256: string;
      let snapshotId: string;
      let snapshotMode: string;
      let sourceSha256: string;
      let sourceKind: string;

      if (source.kind === 'sqlite') {
        const blob = source.store.getLayerBlob(layerId);
        if (!blob) {
          res.status(404).json({
            code: 'RVMAP_LAYER_NOT_FOUND',
            error: `Regional vector layer "${layerId}" missing from pack.`,
          });
          return;
        }
        const meta = source.store.getMetadata();
        compressedBuf = blob.compressedPayload;
        sha256 = blob.sha256;
        snapshotId = meta.snapshotId;
        snapshotMode = meta.snapshotMode;
        sourceSha256 = meta.sourceSha256;
        sourceKind = 'sqlite_pack';
      } else {
        const cBuf = source.cache.compressedByLayer.get(layerId);
        const rBuf = source.cache.rawByLayer.get(layerId);
        const digest = source.cache.shaByLayer.get(layerId);
        if (!cBuf || !rBuf || !digest) {
          res.status(404).json({
            code: 'RVMAP_LAYER_NOT_FOUND',
            error: `Regional vector layer "${layerId}" missing from synthetic fallback.`,
          });
          return;
        }
        const meta = source.cache.manifest.metadata;
        compressedBuf = cBuf;
        rawBuf = rBuf;
        sha256 = digest;
        snapshotId = meta.snapshotId;
        snapshotMode = meta.snapshotMode;
        sourceSha256 = meta.sourceSha256;
        sourceKind = 'synthetic_fallback';
      }

      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.setHeader('ETag', `"${sha256}"`);
      res.setHeader('X-RVMAP-Format', RVMAP_FORMAT_ID);
      res.setHeader('X-RVMAP-Source-Kind', sourceKind);
      res.setHeader('X-RVMAP-Snapshot-Mode', snapshotMode);
      res.setHeader('X-OSM-Snapshot-Id', snapshotId);
      res.setHeader('X-OSM-Source-Sha256', sourceSha256);
      res.setHeader('Vary', 'Accept-Encoding');

      if (wantsDeflate) {
        res.setHeader('Content-Encoding', 'deflate');
        res.status(200).send(compressedBuf);
      } else {
        const inflated = rawBuf ?? zlib.inflateSync(compressedBuf);
        res.status(200).send(inflated);
      }
    } catch (err) {
      sendUnavailable(res, err);
    }
  };

  return {
    manifestHandler,
    layerHandler,
    close,
  };
}
