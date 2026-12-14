import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import {
  RVMAP_FORMAT_ID,
  RVMAP_SUPPORTED_SCHEMA_VERSIONS,
  REGIONAL_VECTOR_LAYER_IDS,
  REGIONAL_VECTOR_LAYER_SPEC_BY_ID,
  computeRegionalFeaturesUtmBounds,
  decodeRegionalLayerPayload,
  encodeRegionalLayerPayload,
  formatRegionalChunkKey,
  isSupportedRvmapSchemaVersion,
  utmToRegionalChunkCoord,
  validateRegionalVectorMapMetadata,
  type EncodedRegionalVectorLayerPayload,
  type RegionalVectorChunkIndexTuple,
  type RegionalVectorFeature,
  type RegionalVectorLayerId,
  type RegionalVectorLayerManifestEntry,
  type RegionalVectorLayerStats,
  type RegionalVectorMapMetadata,
} from '../../world/regionalMap/RegionalVectorMapContract';
import {
  OVERIJSSEL_PBF_EXPECTED_SHA256,
  OVERIJSSEL_SNAPSHOT_ID,
} from '../osm/overijsselConfig';

export interface StoredRegionalVectorLayerBlob {
  layerId: RegionalVectorLayerId;
  tier: string;
  encoding: string;
  featureCount: number;
  vertexCount: number;
  rawBytes: number;
  compressedBytes: number;
  sha256: string;
  compressedPayload: Buffer;
}

export interface StoredRegionalVectorChunkBlob {
  layerId: RegionalVectorLayerId;
  cx: number;
  cy: number;
  encoding: string;
  featureCount: number;
  vertexCount: number;
  rawBytes: number;
  compressedBytes: number;
  sha256: string;
  compressedPayload: Buffer;
}

export class RegionalVectorMapPackError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'RVMAP_NOT_FOUND'
      | 'RVMAP_INVALID_SCHEMA'
      | 'RVMAP_SNAPSHOT_MISMATCH'
      | 'RVMAP_CORRUPT_LAYER'
  ) {
    super(message);
    this.name = 'RegionalVectorMapPackError';
  }
}

export interface RegionalVectorMapOpenOptions {
  /** Overrides expected snapshot ID (defaults to canonical `OVERIJSSEL_SNAPSHOT_ID` for canonical packs). */
  expectedSnapshotId?: string;
  /** Overrides expected source SHA-256 (defaults to canonical `OVERIJSSEL_PBF_EXPECTED_SHA256` for canonical packs). */
  expectedSourceSha256?: string;
  /** Explicit opt-in required to open `snapshotMode: 'synthetic'` packs (default: `false`). */
  allowSynthetic?: boolean;
  /** Explicit opt-in required to open `snapshotMode: 'custom'` packs (default: `false`). */
  allowCustomSnapshot?: boolean;
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256String(str: string): string {
  return crypto.createHash('sha256').update(str, 'utf-8').digest('hex');
}

/**
 * Buckets features of a spatially chunked layer by their representative UTM anchor
 * onto the aligned `chunkSizeMeters` grid (deterministic sort by `cy, cx`).
 */
export function partitionFeaturesIntoSpatialChunks(
  features: readonly RegionalVectorFeature[],
  chunkSizeMeters: number
): Array<{ cx: number; cy: number; features: RegionalVectorFeature[] }> {
  const buckets = new Map<string, { cx: number; cy: number; features: RegionalVectorFeature[] }>();
  for (const feat of features) {
    const { cx, cy } = utmToRegionalChunkCoord(
      feat.anchorUtm[0],
      feat.anchorUtm[1],
      chunkSizeMeters
    );
    const key = formatRegionalChunkKey(cx, cy);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { cx, cy, features: [] };
      buckets.set(key, bucket);
    }
    bucket.features.push(feat);
  }
  const ordered = Array.from(buckets.values());
  ordered.sort((a, b) => a.cy - b.cy || a.cx - b.cx);
  for (const b of ordered) {
    b.features.sort((a, bFeat) => bFeat.rank - a.rank || a.id.localeCompare(bFeat.id));
  }
  return ordered;
}

/**
 * Writes a complete, immutable `RVMAP1` v1.3.0 SQLite regional vector map package atomically
 * via temporary file rename. Stores monolithic layers in `layers` and spatially chunked
 * close-zoom layers (`buildings_detail`) with conservative per-chunk UTM geometry extents in
 * `layer_chunks` inside the same single SQLite file.
 */
export function writeRegionalVectorMapSqlite(params: {
  outPath: string;
  metadata: Omit<
    RegionalVectorMapMetadata,
    'totalFeatures' | 'totalVertices' | 'totalRawBytes' | 'totalCompressedBytes'
  >;
  featuresByLayer: Readonly<Record<RegionalVectorLayerId, readonly RegionalVectorFeature[]>>;
  force?: boolean;
}): {
  outPath: string;
  fileSizeBytes: number;
  metadata: RegionalVectorMapMetadata;
  layerStats: RegionalVectorLayerStats[];
} {
  const resolvedOut = path.resolve(params.outPath);
  if (fs.existsSync(resolvedOut) && !params.force) {
    throw new Error(
      `Refusing to overwrite existing regional vector map "${resolvedOut}" without --force.`
    );
  }

  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  const tmpPath = `${resolvedOut}.${process.pid}.${Date.now()}.tmp`;

  const layerStats: RegionalVectorLayerStats[] = [];
  const encodedMonolithicRows: Array<{
    layerId: RegionalVectorLayerId;
    tier: string;
    featureCount: number;
    vertexCount: number;
    rawBytes: number;
    compressedBytes: number;
    sha256: string;
    compressedPayload: Buffer;
  }> = [];
  const encodedChunkRows: Array<{
    layerId: RegionalVectorLayerId;
    cx: number;
    cy: number;
    featureCount: number;
    vertexCount: number;
    rawBytes: number;
    compressedBytes: number;
    minEasting: number;
    minNorthing: number;
    maxEasting: number;
    maxNorthing: number;
    sha256: string;
    compressedPayload: Buffer;
  }> = [];

  let totalFeatures = 0;
  let totalVertices = 0;
  let totalRawBytes = 0;
  let totalCompressedBytes = 0;

  for (const layerId of REGIONAL_VECTOR_LAYER_IDS) {
    const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
    const layerFeatures = params.featuresByLayer[layerId] ?? [];

    if (spec.deliveryMode === 'chunked' && spec.chunkSizeMeters !== null) {
      const chunks = partitionFeaturesIntoSpatialChunks(layerFeatures, spec.chunkSizeMeters);
      let layerVertices = 0;
      let layerRawBytes = 0;
      let layerCompressedBytes = 0;
      const chunkDigestParts: string[] = [];

      for (const ch of chunks) {
        const { payload, vertexCount } = encodeRegionalLayerPayload({
          layerId,
          originEasting: params.metadata.originEasting,
          originNorthing: params.metadata.originNorthing,
          features: ch.features,
          chunk: {
            cx: ch.cx,
            cy: ch.cy,
            chunkSizeMeters: spec.chunkSizeMeters,
          },
        });
        const rawBuf = Buffer.from(JSON.stringify(payload), 'utf-8');
        const compressedBuf = zlib.deflateSync(rawBuf, { level: 6 });
        const digest = sha256Buffer(rawBuf);
        const chunkBounds = computeRegionalFeaturesUtmBounds(ch.features) ?? {
          minEasting: ch.cx * spec.chunkSizeMeters,
          minNorthing: ch.cy * spec.chunkSizeMeters,
          maxEasting: (ch.cx + 1) * spec.chunkSizeMeters,
          maxNorthing: (ch.cy + 1) * spec.chunkSizeMeters,
        };

        layerVertices += vertexCount;
        layerRawBytes += rawBuf.byteLength;
        layerCompressedBytes += compressedBuf.byteLength;
        chunkDigestParts.push(`${ch.cx}:${ch.cy}:${digest}`);

        encodedChunkRows.push({
          layerId,
          cx: ch.cx,
          cy: ch.cy,
          featureCount: ch.features.length,
          vertexCount,
          rawBytes: rawBuf.byteLength,
          compressedBytes: compressedBuf.byteLength,
          minEasting: chunkBounds.minEasting,
          minNorthing: chunkBounds.minNorthing,
          maxEasting: chunkBounds.maxEasting,
          maxNorthing: chunkBounds.maxNorthing,
          sha256: digest,
          compressedPayload: compressedBuf,
        });
      }

      const aggregateSha = sha256String(chunkDigestParts.join('|'));
      totalFeatures += layerFeatures.length;
      totalVertices += layerVertices;
      totalRawBytes += layerRawBytes;
      totalCompressedBytes += layerCompressedBytes;

      layerStats.push({
        layerId,
        tier: spec.tier,
        deliveryMode: 'chunked',
        chunkSizeMeters: spec.chunkSizeMeters,
        chunkCount: chunks.length,
        featureCount: layerFeatures.length,
        vertexCount: layerVertices,
        rawBytes: layerRawBytes,
        compressedBytes: layerCompressedBytes,
        sha256: aggregateSha,
      });
    } else {
      const { payload, vertexCount } = encodeRegionalLayerPayload({
        layerId,
        originEasting: params.metadata.originEasting,
        originNorthing: params.metadata.originNorthing,
        features: layerFeatures,
      });
      const rawBuf = Buffer.from(JSON.stringify(payload), 'utf-8');
      const compressedBuf = zlib.deflateSync(rawBuf, { level: 6 });
      const digest = sha256Buffer(rawBuf);

      totalFeatures += layerFeatures.length;
      totalVertices += vertexCount;
      totalRawBytes += rawBuf.byteLength;
      totalCompressedBytes += compressedBuf.byteLength;

      layerStats.push({
        layerId,
        tier: spec.tier,
        deliveryMode: 'monolithic',
        chunkSizeMeters: null,
        chunkCount: 0,
        featureCount: layerFeatures.length,
        vertexCount,
        rawBytes: rawBuf.byteLength,
        compressedBytes: compressedBuf.byteLength,
        sha256: digest,
      });
      encodedMonolithicRows.push({
        layerId,
        tier: spec.tier,
        featureCount: layerFeatures.length,
        vertexCount,
        rawBytes: rawBuf.byteLength,
        compressedBytes: compressedBuf.byteLength,
        sha256: digest,
        compressedPayload: compressedBuf,
      });
    }
  }

  const completeMetadata: RegionalVectorMapMetadata = {
    ...params.metadata,
    totalFeatures,
    totalVertices,
    totalRawBytes,
    totalCompressedBytes,
  };

  const validation = validateRegionalVectorMapMetadata(completeMetadata);
  if (!validation.valid) {
    throw new Error(
      `Invalid RegionalVectorMapMetadata before write: ${validation.errors.join('; ')}`
    );
  }

  const db = new DatabaseSync(tmpPath);
  try {
    db.exec(`
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE layers (
        layer_id TEXT PRIMARY KEY,
        tier TEXT NOT NULL,
        encoding TEXT NOT NULL,
        feature_count INTEGER NOT NULL,
        vertex_count INTEGER NOT NULL,
        raw_bytes INTEGER NOT NULL,
        compressed_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        payload BLOB NOT NULL
      );
      CREATE TABLE layer_chunks (
        layer_id TEXT NOT NULL,
        cx INTEGER NOT NULL,
        cy INTEGER NOT NULL,
        encoding TEXT NOT NULL,
        feature_count INTEGER NOT NULL,
        vertex_count INTEGER NOT NULL,
        raw_bytes INTEGER NOT NULL,
        compressed_bytes INTEGER NOT NULL,
        min_easting REAL NOT NULL,
        min_northing REAL NOT NULL,
        max_easting REAL NOT NULL,
        max_northing REAL NOT NULL,
        sha256 TEXT NOT NULL,
        payload BLOB NOT NULL,
        PRIMARY KEY (layer_id, cx, cy)
      );
    `);

    const insertMeta = db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)');
    const metaEntries: Array<[string, string]> = [
      ['format', completeMetadata.format],
      ['schema_version', completeMetadata.schemaVersion],
      ['region_id', completeMetadata.regionId],
      ['snapshot_id', completeMetadata.snapshotId],
      ['source_sha256', completeMetadata.sourceSha256],
      ['metadata_json', JSON.stringify(completeMetadata)],
      ['layer_stats_json', JSON.stringify(layerStats)],
    ];
    for (const [k, v] of metaEntries) {
      insertMeta.run(k, v);
    }

    const insertLayer = db.prepare(
      `INSERT INTO layers
        (layer_id, tier, encoding, feature_count, vertex_count, raw_bytes, compressed_bytes, sha256, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const row of encodedMonolithicRows) {
      insertLayer.run(
        row.layerId,
        row.tier,
        'json+deflate',
        row.featureCount,
        row.vertexCount,
        row.rawBytes,
        row.compressedBytes,
        row.sha256,
        row.compressedPayload
      );
    }

    const insertChunk = db.prepare(
      `INSERT INTO layer_chunks
        (layer_id, cx, cy, encoding, feature_count, vertex_count, raw_bytes, compressed_bytes,
         min_easting, min_northing, max_easting, max_northing, sha256, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const ch of encodedChunkRows) {
      insertChunk.run(
        ch.layerId,
        ch.cx,
        ch.cy,
        'json+deflate',
        ch.featureCount,
        ch.vertexCount,
        ch.rawBytes,
        ch.compressedBytes,
        ch.minEasting,
        ch.minNorthing,
        ch.maxEasting,
        ch.maxNorthing,
        ch.sha256,
        ch.compressedPayload
      );
    }

    db.close();

    if (fs.existsSync(resolvedOut)) {
      fs.unlinkSync(resolvedOut);
    }
    fs.renameSync(tmpPath, resolvedOut);
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }

  const fileSizeBytes = fs.statSync(resolvedOut).size;
  return {
    outPath: resolvedOut,
    fileSizeBytes,
    metadata: completeMetadata,
    layerStats,
  };
}

/**
 * Read-only SQLite store for serving and verifying `RVMAP1` (`v1.2.0`, `v1.3.0`, and `v1.4.0`) regional vector map packages.
 */
export class RegionalVectorMapSqliteStore {
  private readonly db: DatabaseSync;
  private readonly metadata: RegionalVectorMapMetadata;
  private readonly layerStats: RegionalVectorLayerStats[];
  private readonly chunkIndexByLayer: Map<RegionalVectorLayerId, RegionalVectorChunkIndexTuple[]>;
  private readonly fileSizeBytes: number;
  private closed = false;

  constructor(
    public readonly packPath: string,
    options?: RegionalVectorMapOpenOptions
  ) {
    const resolved = path.resolve(packPath);
    if (!fs.existsSync(resolved)) {
      throw new RegionalVectorMapPackError(
        `Regional vector map pack not found at "${resolved}".`,
        'RVMAP_NOT_FOUND'
      );
    }

    this.fileSizeBytes = fs.statSync(resolved).size;
    try {
      this.db = new DatabaseSync(resolved, { readOnly: true });
    } catch (err: any) {
      throw new RegionalVectorMapPackError(
        `Failed to open regional vector map pack "${resolved}": ${err?.message ?? err}`,
        'RVMAP_INVALID_SCHEMA'
      );
    }

    try {
      const rows = this.db.prepare('SELECT key, value FROM metadata').all() as Array<{
        key: string;
        value: string;
      }>;
      const map = new Map<string, string>();
      for (const r of rows) map.set(r.key, r.value);

      if (map.get('format') !== RVMAP_FORMAT_ID) {
        throw new RegionalVectorMapPackError(
          `Unsupported regional vector map format "${String(map.get('format'))}" (expected "${RVMAP_FORMAT_ID}").`,
          'RVMAP_INVALID_SCHEMA'
        );
      }
      if (!isSupportedRvmapSchemaVersion(map.get('schema_version'))) {
        throw new RegionalVectorMapPackError(
          `Unsupported regional vector map schema "${String(map.get('schema_version'))}" (supported: ${RVMAP_SUPPORTED_SCHEMA_VERSIONS.join(', ')}). Regenerate the pack with "npm run osm:build-regional-map -- --force".`,
          'RVMAP_INVALID_SCHEMA'
        );
      }
      const rawMeta = map.get('metadata_json');
      const rawStats = map.get('layer_stats_json');
      if (!rawMeta || !rawStats) {
        throw new RegionalVectorMapPackError(
          'Missing metadata_json or layer_stats_json in regional vector map pack.',
          'RVMAP_INVALID_SCHEMA'
        );
      }
      const parsedMeta = JSON.parse(rawMeta) as RegionalVectorMapMetadata;
      const validation = validateRegionalVectorMapMetadata(parsedMeta);
      if (!validation.valid) {
        throw new RegionalVectorMapPackError(
          `Regional vector map metadata validation failed: ${validation.errors.join('; ')}`,
          'RVMAP_INVALID_SCHEMA'
        );
      }

      // Cross-check indexed SQLite metadata columns against metadata_json to detect tampering
      if (
        map.get('snapshot_id') !== parsedMeta.snapshotId ||
        (map.get('source_sha256') ?? '').toLowerCase() !== parsedMeta.sourceSha256.toLowerCase()
      ) {
        throw new RegionalVectorMapPackError(
          'Regional vector map metadata columns disagree with metadata_json provenance.',
          'RVMAP_INVALID_SCHEMA'
        );
      }

      if (parsedMeta.snapshotMode === 'synthetic') {
        if (options?.allowSynthetic !== true) {
          throw new RegionalVectorMapPackError(
            'Synthetic regional vector map pack rejected unless allowSynthetic=true is explicitly enabled.',
            'RVMAP_SNAPSHOT_MISMATCH'
          );
        }
      } else if (parsedMeta.snapshotMode === 'custom') {
        const explicitlyPinned = Boolean(
          options?.expectedSnapshotId && options?.expectedSourceSha256
        );
        if (options?.allowCustomSnapshot !== true && !explicitlyPinned) {
          throw new RegionalVectorMapPackError(
            `Custom non-canonical snapshot "${parsedMeta.snapshotId}" rejected unless allowCustomSnapshot=true is explicitly enabled.`,
            'RVMAP_SNAPSHOT_MISMATCH'
          );
        }
      } else if (parsedMeta.snapshotMode === 'canonical') {
        const requiredSnapshotId = options?.expectedSnapshotId ?? OVERIJSSEL_SNAPSHOT_ID;
        const requiredSourceSha = (
          options?.expectedSourceSha256 ?? OVERIJSSEL_PBF_EXPECTED_SHA256
        ).toLowerCase();
        if (parsedMeta.snapshotId !== requiredSnapshotId) {
          throw new RegionalVectorMapPackError(
            `Canonical snapshot ID mismatch: expected "${requiredSnapshotId}", found "${parsedMeta.snapshotId}".`,
            'RVMAP_SNAPSHOT_MISMATCH'
          );
        }
        if (parsedMeta.sourceSha256.toLowerCase() !== requiredSourceSha) {
          throw new RegionalVectorMapPackError(
            `Canonical source SHA-256 mismatch: expected "${requiredSourceSha}", found "${parsedMeta.sourceSha256}".`,
            'RVMAP_SNAPSHOT_MISMATCH'
          );
        }
      } else {
        throw new RegionalVectorMapPackError(
          `Unknown snapshotMode "${String(parsedMeta.snapshotMode)}".`,
          'RVMAP_INVALID_SCHEMA'
        );
      }

      if (options?.expectedSnapshotId && parsedMeta.snapshotId !== options.expectedSnapshotId) {
        throw new RegionalVectorMapPackError(
          `Snapshot mismatch: expected "${options.expectedSnapshotId}", found "${parsedMeta.snapshotId}".`,
          'RVMAP_SNAPSHOT_MISMATCH'
        );
      }
      if (
        options?.expectedSourceSha256 &&
        parsedMeta.sourceSha256.toLowerCase() !== options.expectedSourceSha256.toLowerCase()
      ) {
        throw new RegionalVectorMapPackError(
          `Source SHA-256 mismatch: expected "${options.expectedSourceSha256}", found "${parsedMeta.sourceSha256}".`,
          'RVMAP_SNAPSHOT_MISMATCH'
        );
      }

      this.metadata = parsedMeta;
      this.layerStats = JSON.parse(rawStats) as RegionalVectorLayerStats[];
      this.chunkIndexByLayer = new Map();

      const chunkTableCols = new Set(
        (
          this.db.prepare('PRAGMA table_info(layer_chunks)').all() as Array<{ name: string }>
        ).map((c) => c.name)
      );
      const hasExtentCols =
        chunkTableCols.has('min_easting') &&
        chunkTableCols.has('min_northing') &&
        chunkTableCols.has('max_easting') &&
        chunkTableCols.has('max_northing');

      if (hasExtentCols) {
        const chunkRows = this.db
          .prepare(
            `SELECT layer_id, cx, cy, feature_count, compressed_bytes,
                    min_easting, min_northing, max_easting, max_northing
             FROM layer_chunks
             ORDER BY layer_id ASC, cy ASC, cx ASC`
          )
          .all() as Array<{
          layer_id: RegionalVectorLayerId;
          cx: number;
          cy: number;
          feature_count: number;
          compressed_bytes: number;
          min_easting: number | null;
          min_northing: number | null;
          max_easting: number | null;
          max_northing: number | null;
        }>;
        for (const ch of chunkRows) {
          let list = this.chunkIndexByLayer.get(ch.layer_id);
          if (!list) {
            list = [];
            this.chunkIndexByLayer.set(ch.layer_id, list);
          }
          if (
            typeof ch.min_easting === 'number' &&
            typeof ch.min_northing === 'number' &&
            typeof ch.max_easting === 'number' &&
            typeof ch.max_northing === 'number'
          ) {
            list.push([
              ch.cx,
              ch.cy,
              ch.feature_count,
              ch.compressed_bytes,
              ch.min_easting,
              ch.min_northing,
              ch.max_easting,
              ch.max_northing,
            ]);
          } else {
            list.push([ch.cx, ch.cy, ch.feature_count, ch.compressed_bytes]);
          }
        }
      } else {
        const chunkRows = this.db
          .prepare(
            `SELECT layer_id, cx, cy, feature_count, compressed_bytes
             FROM layer_chunks
             ORDER BY layer_id ASC, cy ASC, cx ASC`
          )
          .all() as Array<{
          layer_id: RegionalVectorLayerId;
          cx: number;
          cy: number;
          feature_count: number;
          compressed_bytes: number;
        }>;
        for (const ch of chunkRows) {
          let list = this.chunkIndexByLayer.get(ch.layer_id);
          if (!list) {
            list = [];
            this.chunkIndexByLayer.set(ch.layer_id, list);
          }
          list.push([ch.cx, ch.cy, ch.feature_count, ch.compressed_bytes]);
        }
      }
    } catch (err) {
      this.close();
      if (err instanceof RegionalVectorMapPackError) throw err;
      throw new RegionalVectorMapPackError(
        `Invalid regional vector map pack "${resolved}": ${err instanceof Error ? err.message : String(err)}`,
        'RVMAP_INVALID_SCHEMA'
      );
    }
  }

  getMetadata(): RegionalVectorMapMetadata {
    return this.metadata;
  }

  getFileSizeBytes(): number {
    return this.fileSizeBytes;
  }

  listLayerChunks(layerId: RegionalVectorLayerId): RegionalVectorChunkIndexTuple[] {
    return [...(this.chunkIndexByLayer.get(layerId) ?? [])];
  }

  listManifestLayers(apiBaseUrl = '/api/regional-map'): RegionalVectorLayerManifestEntry[] {
    const cleanBase = apiBaseUrl.replace(/\/+$/, '');
    return this.layerStats.map((stat) => {
      const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[stat.layerId];
      const isChunked = stat.deliveryMode === 'chunked';
      const chunks = isChunked ? this.listLayerChunks(stat.layerId) : undefined;
      return {
        layerId: stat.layerId,
        label: spec.label,
        tier: stat.tier,
        deliveryMode: stat.deliveryMode,
        chunkSizeMeters: stat.chunkSizeMeters,
        chunkCount: stat.chunkCount,
        maxResolutionMetersPerPx: spec.maxResolutionMetersPerPx,
        minResolutionMetersPerPx: spec.minResolutionMetersPerPx,
        featureCount: stat.featureCount,
        vertexCount: stat.vertexCount,
        rawBytes: stat.rawBytes,
        compressedBytes: stat.compressedBytes,
        sha256: stat.sha256,
        url: isChunked ? null : `${cleanBase}/layers/${stat.layerId}`,
        chunkUrlTemplate: isChunked
          ? `${cleanBase}/layers/${stat.layerId}/chunks/{cx}/{cy}`
          : null,
        ...(isChunked ? { availableChunks: chunks } : {}),
      };
    });
  }

  getLayerBlob(layerId: RegionalVectorLayerId): StoredRegionalVectorLayerBlob | null {
    if (this.closed) throw new Error('RegionalVectorMapSqliteStore has been closed.');
    const row = this.db
      .prepare(
        `SELECT layer_id, tier, encoding, feature_count, vertex_count, raw_bytes, compressed_bytes, sha256, payload
         FROM layers WHERE layer_id = ?`
      )
      .get(layerId) as
      | {
          layer_id: RegionalVectorLayerId;
          tier: string;
          encoding: string;
          feature_count: number;
          vertex_count: number;
          raw_bytes: number;
          compressed_bytes: number;
          sha256: string;
          payload: Uint8Array;
        }
      | undefined;

    if (!row) return null;
    return {
      layerId: row.layer_id,
      tier: row.tier,
      encoding: row.encoding,
      featureCount: row.feature_count,
      vertexCount: row.vertex_count,
      rawBytes: row.raw_bytes,
      compressedBytes: row.compressed_bytes,
      sha256: row.sha256,
      compressedPayload: Buffer.from(row.payload),
    };
  }

  getLayerChunkBlob(
    layerId: RegionalVectorLayerId,
    cx: number,
    cy: number
  ): StoredRegionalVectorChunkBlob | null {
    if (this.closed) throw new Error('RegionalVectorMapSqliteStore has been closed.');
    if (!Number.isSafeInteger(cx) || !Number.isSafeInteger(cy)) {
      return null;
    }
    const row = this.db
      .prepare(
        `SELECT layer_id, cx, cy, encoding, feature_count, vertex_count, raw_bytes, compressed_bytes, sha256, payload
         FROM layer_chunks WHERE layer_id = ? AND cx = ? AND cy = ?`
      )
      .get(layerId, cx, cy) as
      | {
          layer_id: RegionalVectorLayerId;
          cx: number;
          cy: number;
          encoding: string;
          feature_count: number;
          vertex_count: number;
          raw_bytes: number;
          compressed_bytes: number;
          sha256: string;
          payload: Uint8Array;
        }
      | undefined;

    if (!row) return null;
    return {
      layerId: row.layer_id,
      cx: row.cx,
      cy: row.cy,
      encoding: row.encoding,
      featureCount: row.feature_count,
      vertexCount: row.vertex_count,
      rawBytes: row.raw_bytes,
      compressedBytes: row.compressed_bytes,
      sha256: row.sha256,
      compressedPayload: Buffer.from(row.payload),
    };
  }

  readEncodedLayerPayload(layerId: RegionalVectorLayerId): EncodedRegionalVectorLayerPayload {
    const blob = this.getLayerBlob(layerId);
    if (!blob) {
      throw new RegionalVectorMapPackError(
        `Layer "${layerId}" not found in regional vector map pack.`,
        'RVMAP_CORRUPT_LAYER'
      );
    }
    const rawBuf = zlib.inflateSync(blob.compressedPayload);
    const actualSha = sha256Buffer(rawBuf);
    if (actualSha !== blob.sha256) {
      throw new RegionalVectorMapPackError(
        `Layer "${layerId}" SHA-256 mismatch (expected ${blob.sha256}, got ${actualSha}).`,
        'RVMAP_CORRUPT_LAYER'
      );
    }
    return JSON.parse(rawBuf.toString('utf-8')) as EncodedRegionalVectorLayerPayload;
  }

  readEncodedLayerChunkPayload(
    layerId: RegionalVectorLayerId,
    cx: number,
    cy: number
  ): EncodedRegionalVectorLayerPayload {
    const blob = this.getLayerChunkBlob(layerId, cx, cy);
    if (!blob) {
      throw new RegionalVectorMapPackError(
        `Chunk (${cx}, ${cy}) of layer "${layerId}" not found in regional vector map pack.`,
        'RVMAP_CORRUPT_LAYER'
      );
    }
    const rawBuf = zlib.inflateSync(blob.compressedPayload);
    const actualSha = sha256Buffer(rawBuf);
    if (actualSha !== blob.sha256) {
      throw new RegionalVectorMapPackError(
        `Chunk (${cx}, ${cy}) of layer "${layerId}" SHA-256 mismatch (expected ${blob.sha256}, got ${actualSha}).`,
        'RVMAP_CORRUPT_LAYER'
      );
    }
    return JSON.parse(rawBuf.toString('utf-8')) as EncodedRegionalVectorLayerPayload;
  }

  /**
   * Decodes all features belonging to a layer — reading either the monolithic blob
   * or concatenating all spatial chunks for chunked layers (`buildings_detail`).
   */
  readDecodedLayerFeatures(layerId: RegionalVectorLayerId): RegionalVectorFeature[] {
    const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
    if (spec.deliveryMode === 'chunked') {
      const out: RegionalVectorFeature[] = [];
      for (const [cx, cy] of this.listLayerChunks(layerId)) {
        const chunkFeats = decodeRegionalLayerPayload(
          this.readEncodedLayerChunkPayload(layerId, cx, cy)
        );
        for (const f of chunkFeats) out.push(f);
      }
      return out;
    }
    return decodeRegionalLayerPayload(this.readEncodedLayerPayload(layerId));
  }

  readDecodedLayerChunkFeatures(
    layerId: RegionalVectorLayerId,
    cx: number,
    cy: number
  ): RegionalVectorFeature[] {
    return decodeRegionalLayerPayload(this.readEncodedLayerChunkPayload(layerId, cx, cy));
  }

  verifyAllLayersIntegrity(): {
    valid: boolean;
    verifiedLayers: number;
    verifiedChunks: number;
    errors: string[];
  } {
    const errors: string[] = [];
    let verifiedLayers = 0;
    let verifiedChunks = 0;
    const presentLayerIds = new Set<RegionalVectorLayerId>(
      this.layerStats.map((s) => s.layerId)
    );
    const layersToVerify =
      this.metadata.schemaVersion === '1.2.0' ||
      this.metadata.schemaVersion === '1.3.0' ||
      this.metadata.schemaVersion === '1.4.0'
        ? REGIONAL_VECTOR_LAYER_IDS.filter((id) => presentLayerIds.has(id))
        : REGIONAL_VECTOR_LAYER_IDS;

    for (const layerId of layersToVerify) {
      const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[layerId];
      try {
        if (spec.deliveryMode === 'chunked') {
          const chunks = this.listLayerChunks(layerId);
          for (const [cx, cy] of chunks) {
            const encoded = this.readEncodedLayerChunkPayload(layerId, cx, cy);
            decodeRegionalLayerPayload(encoded);
            verifiedChunks += 1;
          }
          verifiedLayers += 1;
        } else {
          const encoded = this.readEncodedLayerPayload(layerId);
          decodeRegionalLayerPayload(encoded);
          verifiedLayers += 1;
        }
      } catch (err) {
        errors.push(`${layerId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { valid: errors.length === 0, verifiedLayers, verifiedChunks, errors };
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      try {
        this.db.close();
      } catch {
        // ignore
      }
    }
  }
}
