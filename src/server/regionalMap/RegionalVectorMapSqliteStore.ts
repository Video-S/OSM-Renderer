import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import {
  RVMAP_FORMAT_ID,
  RVMAP_SCHEMA_VERSION,
  REGIONAL_VECTOR_LAYER_IDS,
  REGIONAL_VECTOR_LAYER_SPEC_BY_ID,
  decodeRegionalLayerPayload,
  encodeRegionalLayerPayload,
  validateRegionalVectorMapMetadata,
  type EncodedRegionalVectorLayerPayload,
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

/**
 * Writes a complete, immutable `RVMAP1` SQLite regional vector map package atomically
 * via temporary file rename. Never modifies or overwrites unrelated baked assets.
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
  const encodedRows: Array<{
    layerId: RegionalVectorLayerId;
    tier: string;
    featureCount: number;
    vertexCount: number;
    rawBytes: number;
    compressedBytes: number;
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
      featureCount: layerFeatures.length,
      vertexCount,
      rawBytes: rawBuf.byteLength,
      compressedBytes: compressedBuf.byteLength,
      sha256: digest,
    });
    encodedRows.push({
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
    for (const row of encodedRows) {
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
 * Read-only SQLite store for serving and verifying `RVMAP1` regional vector map packages.
 */
export class RegionalVectorMapSqliteStore {
  private readonly db: DatabaseSync;
  private readonly metadata: RegionalVectorMapMetadata;
  private readonly layerStats: RegionalVectorLayerStats[];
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
      if (map.get('schema_version') !== RVMAP_SCHEMA_VERSION) {
        throw new RegionalVectorMapPackError(
          `Unsupported regional vector map schema "${String(map.get('schema_version'))}" (expected "${RVMAP_SCHEMA_VERSION}").`,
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

  listManifestLayers(apiBaseUrl = '/api/regional-map'): RegionalVectorLayerManifestEntry[] {
    const cleanBase = apiBaseUrl.replace(/\/+$/, '');
    return this.layerStats.map((stat) => {
      const spec = REGIONAL_VECTOR_LAYER_SPEC_BY_ID[stat.layerId];
      return {
        layerId: stat.layerId,
        label: spec.label,
        tier: stat.tier,
        maxResolutionMetersPerPx: spec.maxResolutionMetersPerPx,
        minResolutionMetersPerPx: spec.minResolutionMetersPerPx,
        featureCount: stat.featureCount,
        vertexCount: stat.vertexCount,
        rawBytes: stat.rawBytes,
        compressedBytes: stat.compressedBytes,
        sha256: stat.sha256,
        url: `${cleanBase}/layers/${stat.layerId}`,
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

  readDecodedLayerFeatures(layerId: RegionalVectorLayerId): RegionalVectorFeature[] {
    return decodeRegionalLayerPayload(this.readEncodedLayerPayload(layerId));
  }

  verifyAllLayersIntegrity(): { valid: boolean; verifiedLayers: number; errors: string[] } {
    const errors: string[] = [];
    let verifiedLayers = 0;
    for (const layerId of REGIONAL_VECTOR_LAYER_IDS) {
      try {
        const encoded = this.readEncodedLayerPayload(layerId);
        decodeRegionalLayerPayload(encoded);
        verifiedLayers += 1;
      } catch (err) {
        errors.push(`${layerId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { valid: errors.length === 0, verifiedLayers, errors };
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
