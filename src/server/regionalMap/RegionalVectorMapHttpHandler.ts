import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { Request, Response } from 'express';
import {
  RVMAP_FORMAT_ID,
  REGIONAL_VECTOR_LAYER_IDS,
  REGIONAL_VECTOR_LAYER_SPEC_BY_ID,
  computeRegionalFeaturesUtmBounds,
  encodeRegionalLayerPayload,
  formatRegionalChunkKey,
  type RegionalVectorChunkIndexTuple,
  type RegionalVectorLayerId,
  type RegionalVectorLayerManifestEntry,
  type RegionalVectorMapManifest,
  type RegionalVectorMapMetadata,
} from '../../world/regionalMap/RegionalVectorMapContract';
import { buildSyntheticRegionalVectorMapDataset } from './RegionalVectorMapBuilder';
import {
  RegionalVectorMapPackError,
  RegionalVectorMapSqliteStore,
  partitionFeaturesIntoSpatialChunks,
} from './RegionalVectorMapSqliteStore';

export const DEFAULT_REGIONAL_VECTOR_MAP_CANDIDATES: readonly string[] = Object.freeze([
  'data/osm/regional-vector-map/twente-full.rvmap.sqlite',
  'data/osm/regional-vector-map/twente-pilot.rvmap.sqlite',
]);

const ALLOWED_LAYER_ID_SET = new Set<string>(REGIONAL_VECTOR_LAYER_IDS);
const STRICT_INT_PARAM_RE = /^-?\d{1,7}$/;

function parseStrictChunkCoord(raw: unknown): number | null {
  if (typeof raw !== 'string' || !STRICT_INT_PARAM_RE.test(raw)) {
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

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

interface EncodedBlobEntry {
  compressedBuf: Buffer;
  rawBuf: Buffer;
  sha256: string;
}

interface SyntheticRuntimeCache {
  manifest: RegionalVectorMapManifest;
  byLayer: Map<RegionalVectorLayerId, EncodedBlobEntry>;
  byLayerChunk: Map<string, EncodedBlobEntry>;
}

function buildSyntheticRuntimeCache(apiBaseUrl: string): SyntheticRuntimeCache {
  const cleanBase = apiBaseUrl.replace(/\/+$/, '');
  const { metadata: baseMeta, featuresByLayer } =
    buildSyntheticRegionalVectorMapDataset('twente-full');

  const byLayer = new Map<RegionalVectorLayerId, EncodedBlobEntry>();
  const byLayerChunk = new Map<string, EncodedBlobEntry>();
  const layers: RegionalVectorLayerManifestEntry[] = [];

  let totalRawBytes = 0;
  let totalCompressedBytes = 0;

  for (const layerId of REGIONAL_VECTOR_LAYER_IDS) {
    const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
    const feats = featuresByLayer[layerId] ?? [];

    if (spec.deliveryMode === 'chunked' && spec.chunkSizeMeters !== null) {
      const chunks = partitionFeaturesIntoSpatialChunks(feats, spec.chunkSizeMeters);
      let layerVertices = 0;
      let layerRawBytes = 0;
      let layerCompressedBytes = 0;
      const availableChunks: RegionalVectorChunkIndexTuple[] = [];
      const digestParts: string[] = [];

      for (const ch of chunks) {
        const { payload, vertexCount } = encodeRegionalLayerPayload({
          layerId,
          originEasting: baseMeta.originEasting,
          originNorthing: baseMeta.originNorthing,
          features: ch.features,
          chunk: {
            cx: ch.cx,
            cy: ch.cy,
            chunkSizeMeters: spec.chunkSizeMeters,
          },
        });
        const rawBuf = Buffer.from(JSON.stringify(payload), 'utf-8');
        const compressedBuf = zlib.deflateSync(rawBuf, { level: 6 });
        const sha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');

        layerVertices += vertexCount;
        layerRawBytes += rawBuf.byteLength;
        layerCompressedBytes += compressedBuf.byteLength;
        digestParts.push(`${ch.cx}:${ch.cy}:${sha256}`);
        const chunkBounds = computeRegionalFeaturesUtmBounds(ch.features);
        if (chunkBounds) {
          availableChunks.push([
            ch.cx,
            ch.cy,
            ch.features.length,
            compressedBuf.byteLength,
            chunkBounds.minEasting,
            chunkBounds.minNorthing,
            chunkBounds.maxEasting,
            chunkBounds.maxNorthing,
          ]);
        } else {
          availableChunks.push([ch.cx, ch.cy, ch.features.length, compressedBuf.byteLength]);
        }

        byLayerChunk.set(`${layerId}/${formatRegionalChunkKey(ch.cx, ch.cy)}`, {
          compressedBuf,
          rawBuf,
          sha256,
        });
      }

      totalRawBytes += layerRawBytes;
      totalCompressedBytes += layerCompressedBytes;
      const aggregateSha = crypto
        .createHash('sha256')
        .update(digestParts.join('|'), 'utf-8')
        .digest('hex');

      layers.push({
        layerId,
        label: spec.label,
        tier: spec.tier,
        deliveryMode: 'chunked',
        chunkSizeMeters: spec.chunkSizeMeters,
        chunkCount: chunks.length,
        maxResolutionMetersPerPx: spec.maxResolutionMetersPerPx,
        minResolutionMetersPerPx: spec.minResolutionMetersPerPx,
        featureCount: feats.length,
        vertexCount: layerVertices,
        rawBytes: layerRawBytes,
        compressedBytes: layerCompressedBytes,
        sha256: aggregateSha,
        url: null,
        chunkUrlTemplate: `${cleanBase}/layers/${layerId}/chunks/{cx}/{cy}`,
        availableChunks,
      });
    } else {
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
      byLayer.set(layerId, { compressedBuf, rawBuf, sha256 });

      layers.push({
        layerId,
        label: spec.label,
        tier: spec.tier,
        deliveryMode: 'monolithic',
        chunkSizeMeters: null,
        chunkCount: 0,
        maxResolutionMetersPerPx: spec.maxResolutionMetersPerPx,
        minResolutionMetersPerPx: spec.minResolutionMetersPerPx,
        featureCount: feats.length,
        vertexCount,
        rawBytes: rawBuf.byteLength,
        compressedBytes: compressedBuf.byteLength,
        sha256,
        url: `${cleanBase}/layers/${layerId}`,
        chunkUrlTemplate: null,
      });
    }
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
    byLayer,
    byLayerChunk,
  };
}

/**
 * Offline HTTP controller for serving `RVMAP1` v1.2.0 regional vector maps (`/api/regional-map/*`).
 *
 * Security & correctness guarantees:
 * - Zero external network calls or third-party tile/font/basemap dependencies.
 * - No user-supplied filesystem paths; pack path comes solely from server configuration.
 * - `:layerId` route parameter validated strictly against closed `REGIONAL_VECTOR_LAYER_IDS` allowlist.
 * - `:cx` / `:cy` chunk coordinates strictly validated as base-10 safe integers and queried via parameterized SQL.
 * - Explicit `OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH` failures return 503 rather than silently falling back.
 */
export function createRegionalVectorMapHttpHandler(
  options?: RegionalVectorMapHttpHandlerOptions
): {
  manifestHandler: (req: Request, res: Response) => Promise<void>;
  layerHandler: (req: Request, res: Response) => Promise<void>;
  chunkHandler: (req: Request, res: Response) => Promise<void>;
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

  const sendEncodedPayload = (params: {
    req: Request;
    res: Response;
    compressedBuf: Buffer;
    rawBuf: Buffer | null;
    sha256: string;
    snapshotId: string;
    snapshotMode: string;
    sourceSha256: string;
    sourceKind: string;
  }): void => {
    const { req, res, compressedBuf, rawBuf, sha256, snapshotId, snapshotMode, sourceSha256, sourceKind } = params;
    const acceptEncoding = String(req.headers['accept-encoding'] ?? '').toLowerCase();
    const wantsDeflate =
      req.query.compressed === '1' ||
      req.query.compressed === 'true' ||
      acceptEncoding.includes('deflate');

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
      res.setHeader('X-RVMAP-Schema-Version', manifest.metadata.schemaVersion);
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
      const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
      if (spec.deliveryMode === 'chunked') {
        res.status(400).json({
          code: 'RVMAP_LAYER_IS_CHUNKED',
          error: `Regional vector layer "${layerId}" uses spatial chunk delivery (/layers/${layerId}/chunks/:cx/:cy).`,
        });
        return;
      }

      const source = ensureSource();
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
        sendEncodedPayload({
          req,
          res,
          compressedBuf: blob.compressedPayload,
          rawBuf: null,
          sha256: blob.sha256,
          snapshotId: meta.snapshotId,
          snapshotMode: meta.snapshotMode,
          sourceSha256: meta.sourceSha256,
          sourceKind: 'sqlite_pack',
        });
      } else {
        const entry = source.cache.byLayer.get(layerId);
        if (!entry) {
          res.status(404).json({
            code: 'RVMAP_LAYER_NOT_FOUND',
            error: `Regional vector layer "${layerId}" missing from synthetic fallback.`,
          });
          return;
        }
        const meta = source.cache.manifest.metadata;
        sendEncodedPayload({
          req,
          res,
          compressedBuf: entry.compressedBuf,
          rawBuf: entry.rawBuf,
          sha256: entry.sha256,
          snapshotId: meta.snapshotId,
          snapshotMode: meta.snapshotMode,
          sourceSha256: meta.sourceSha256,
          sourceKind: 'synthetic_fallback',
        });
      }
    } catch (err) {
      sendUnavailable(res, err);
    }
  };

  const chunkHandler = async (req: Request, res: Response): Promise<void> => {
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
      const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
      if (spec.deliveryMode !== 'chunked') {
        res.status(400).json({
          code: 'RVMAP_LAYER_NOT_CHUNKED',
          error: `Regional vector layer "${layerId}" does not use chunked delivery.`,
        });
        return;
      }

      const cx = parseStrictChunkCoord(req.params.cx);
      const cy = parseStrictChunkCoord(req.params.cy);
      if (cx === null || cy === null) {
        res.status(400).json({
          code: 'RVMAP_INVALID_CHUNK_COORDS',
          error: 'Chunk coordinates cx and cy must be valid base-10 integers.',
        });
        return;
      }

      const source = ensureSource();
      if (source.kind === 'sqlite') {
        const blob = source.store.getLayerChunkBlob(layerId, cx, cy);
        if (!blob) {
          res.status(404).json({
            code: 'RVMAP_CHUNK_NOT_FOUND',
            error: `Spatial chunk (${cx}, ${cy}) not found for layer "${layerId}".`,
          });
          return;
        }
        const meta = source.store.getMetadata();
        sendEncodedPayload({
          req,
          res,
          compressedBuf: blob.compressedPayload,
          rawBuf: null,
          sha256: blob.sha256,
          snapshotId: meta.snapshotId,
          snapshotMode: meta.snapshotMode,
          sourceSha256: meta.sourceSha256,
          sourceKind: 'sqlite_pack',
        });
      } else {
        const key = `${layerId}/${formatRegionalChunkKey(cx, cy)}`;
        const entry = source.cache.byLayerChunk.get(key);
        if (!entry) {
          res.status(404).json({
            code: 'RVMAP_CHUNK_NOT_FOUND',
            error: `Spatial chunk (${cx}, ${cy}) not found for layer "${layerId}".`,
          });
          return;
        }
        const meta = source.cache.manifest.metadata;
        sendEncodedPayload({
          req,
          res,
          compressedBuf: entry.compressedBuf,
          rawBuf: entry.rawBuf,
          sha256: entry.sha256,
          snapshotId: meta.snapshotId,
          snapshotMode: meta.snapshotMode,
          sourceSha256: meta.sourceSha256,
          sourceKind: 'synthetic_fallback',
        });
      }
    } catch (err) {
      sendUnavailable(res, err);
    }
  };

  return {
    manifestHandler,
    layerHandler,
    chunkHandler,
    close,
  };
}
