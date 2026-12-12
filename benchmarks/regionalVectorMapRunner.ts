/**
 * Reproducible Regional Vector Map Benchmark Runner (TKT-043)
 *
 * Evaluates the standalone offline Regional Vector Map (`?view=regional-map`) under
 * air-gapped network conditions (all non-localhost requests aborted and audited):
 * - Package disk size, raw/compressed layer payload sizes, feature/vertex counts
 * - Manifest & initial overview startup latency
 * - Pan & zoom responsiveness across overview (42 m/px), regional (16 m/px), and district (5 m/px) scales
 * - Coordinate round-trip accuracy between OpenLayers EPSG:25832 and RegionalProjection / TileGrid
 * - Dynamic synthetic operational overlay update cost (baseline & stressed unit counts)
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { createServer as createViteServer, type ViteDevServer } from 'vite';
import { computeSampleStatistics } from './stats';
import { resolveChromiumLaunchArgs } from './browserRunner';
import { parseChromiumGpuBackend } from './cliAndServer';
import type { ChromiumGpuBackend } from './types';
import { createRegionalVectorMapHttpHandler } from '../src/server/regionalMap/RegionalVectorMapHttpHandler';
import { writeSyntheticRegionalVectorMapPack } from '../src/server/regionalMap/RegionalVectorMapBuilder';
import { RegionalVectorMapSqliteStore } from '../src/server/regionalMap/RegionalVectorMapSqliteStore';
import { geoToUtm32N } from '../src/world/tiling/RegionalProjection';
import { isPointInOverijssel } from '../src/server/osm/overijsselBoundary';
import type { RegionalMosaicPresetId } from '../src/world/tiling/RegionalMosaicPlan';
import type { RegionalVectorMapDiagnostics } from '../src/components/regionalMap/RegionalVectorMapView';

export interface RegionalVectorMapBenchmarkCli {
  packPath: string | null;
  synthetic: boolean;
  preset: RegionalMosaicPresetId;
  viewportWidth: number;
  viewportHeight: number;
  panStepsPerScale: number;
  overlaySteps: number;
  stressUnitCount: number;
  gpuBackend: ChromiumGpuBackend;
  outputPath: string;
  markdownPath: string;
}

export interface RegionalScalePanResult {
  scaleId: 'overview' | 'regional' | 'district';
  resolutionMetersPerPx: number;
  loadedLayersAfterZoom: string[];
  loadedFeatureCount: number;
  loadedVertexCount: number;
  panStepCount: number;
  panAvgMs: number;
  panP50Ms: number;
  panP95Ms: number;
  panP99Ms: number;
  panMaxMs: number;
}

export interface RegionalCoordinateRoundTripFixtureResult {
  name: string;
  inputLon: number;
  inputLat: number;
  expectedUtmEasting: number;
  expectedUtmNorthing: number;
  roundTripUtmEasting: number;
  roundTripUtmNorthing: number;
  utmErrorMeters: number;
  expectedWithinExtract: boolean;
  destinationTileId: string | null;
  withinRegionGrid: boolean;
  passed: boolean;
}

export interface RegionalVectorMapBenchmarkReport {
  ticket: 'TKT-043';
  generatedAtIso: string;
  environment: {
    platform: string;
    arch: string;
    nodeVersion: string;
    gpuBackend: ChromiumGpuBackend;
    viewport: { width: number; height: number };
    executionContext: 'synthetic_harness' | 'real_osm_pack';
    offlineAirGappedVerified: boolean;
    externalMapRequestsAttempted: string[];
    externalFontOrOtherRequestsBlocked: string[];
    pageErrors: string[];
  };
  packageMetrics: {
    packPath: string;
    regionId: string;
    snapshotId: string;
    snapshotMode: string;
    fileSizeBytes: number;
    fileSizeKiB: number;
    totalFeatures: number;
    totalVertices: number;
    totalRawBytes: number;
    totalCompressedBytes: number;
    compressionRatio: number;
    omittedCounts: Record<string, number>;
    layers: Array<{
      layerId: string;
      tier: string;
      featureCount: number;
      vertexCount: number;
      rawBytes: number;
      compressedBytes: number;
    }>;
  };
  startup: {
    pageLoadToReadyMs: number;
    manifestLoadMs: number;
    initialOverviewLoadMs: number;
    jsHeapUsedMiB: number | null;
  };
  panZoomScales: RegionalScalePanResult[];
  coordinateRoundTrip: {
    maxUtmErrorMeters: number;
    toleranceMeters: number;
    allPassed: boolean;
    fixtures: RegionalCoordinateRoundTripFixtureResult[];
  };
  dynamicOverlays: {
    baselineUnits: {
      unitCount: number;
      steps: number;
      avgStepMs: number;
      maxStepMs: number;
    };
    stressedUnits: {
      unitCount: number;
      steps: number;
      avgStepMs: number;
      maxStepMs: number;
    };
  };
  validation: {
    status: 'passed' | 'failed';
    checks: {
      zeroExternalMapRequests: boolean;
      zeroPageErrors: boolean;
      packIntegrityValid: boolean;
      allDetailTiersLoadedOnZoom: boolean;
      coordinateRoundTripPassed: boolean;
    };
    reasons: string[];
  };
}

export function parseRegionalVectorMapBenchmarkCli(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): RegionalVectorMapBenchmarkCli {
  let packPath: string | null =
    env.OVERIJSSEL_REGIONAL_VECTOR_MAP_PATH?.trim() ||
    env.npm_config_pack?.trim() ||
    null;
  let synthetic = packPath === null;
  let preset: RegionalMosaicPresetId = 'twente-full';
  let viewportWidth = 1280;
  let viewportHeight = 720;
  let panStepsPerScale = 18;
  let overlaySteps = 45;
  let stressUnitCount = 60;
  let gpuBackend: ChromiumGpuBackend = parseChromiumGpuBackend(
    env.BENCH_GPU_BACKEND ?? 'auto'
  );
  let outputPath = path.resolve(
    cwd,
    'benchmarks',
    'results',
    'tkt043-regional-vector-map.json'
  );
  let markdownPath = path.resolve(
    cwd,
    'benchmarks',
    'results',
    'tkt043-regional-vector-map.md'
  );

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
    if (arg === '--pack' || arg.startsWith('--pack=')) {
      const res = readVal(i, '--pack');
      if (res.value) {
        packPath = path.resolve(cwd, res.value);
        synthetic = false;
      }
      i = res.nextIdx;
    } else if (arg === '--synthetic') {
      synthetic = true;
      packPath = null;
    } else if (arg === '--preset' || arg.startsWith('--preset=')) {
      const res = readVal(i, '--preset');
      if (res.value === 'twente-pilot' || res.value === 'twente-full') {
        preset = res.value;
      } else if (res.value) {
        throw new Error(
          `Unsupported --preset "${res.value}" (supported: twente-pilot, twente-full).`
        );
      }
      i = res.nextIdx;
    } else if (arg === '--viewport' || arg.startsWith('--viewport=')) {
      const res = readVal(i, '--viewport');
      const m = /^(\d+)x(\d+)$/i.exec(res.value);
      if (m) {
        viewportWidth = Math.max(640, Number(m[1]));
        viewportHeight = Math.max(480, Number(m[2]));
      }
      i = res.nextIdx;
    } else if (arg === '--pan-steps' || arg.startsWith('--pan-steps=')) {
      const res = readVal(i, '--pan-steps');
      const n = Number(res.value);
      if (Number.isFinite(n) && n >= 4) panStepsPerScale = Math.round(n);
      i = res.nextIdx;
    } else if (arg === '--stress-units' || arg.startsWith('--stress-units=')) {
      const res = readVal(i, '--stress-units');
      const n = Number(res.value);
      if (Number.isFinite(n) && n >= 10) stressUnitCount = Math.round(n);
      i = res.nextIdx;
    } else if (arg === '--gpu-backend' || arg.startsWith('--gpu-backend=')) {
      const res = readVal(i, '--gpu-backend');
      if (res.value) gpuBackend = parseChromiumGpuBackend(res.value);
      i = res.nextIdx;
    } else if (arg === '--output' || arg.startsWith('--output=')) {
      const res = readVal(i, '--output');
      if (res.value) outputPath = path.resolve(cwd, res.value);
      i = res.nextIdx;
    } else if (arg === '--markdown' || arg.startsWith('--markdown=')) {
      const res = readVal(i, '--markdown');
      if (res.value) markdownPath = path.resolve(cwd, res.value);
      i = res.nextIdx;
    } else if (arg === '--quick') {
      panStepsPerScale = 8;
      overlaySteps = 20;
    }
  }

  return {
    packPath,
    synthetic,
    preset,
    viewportWidth,
    viewportHeight,
    panStepsPerScale,
    overlaySteps,
    stressUnitCount,
    gpuBackend,
    outputPath,
    markdownPath,
  };
}

export function renderRegionalVectorMapMarkdown(
  report: RegionalVectorMapBenchmarkReport
): string {
  const lines: string[] = [];
  lines.push('# TKT-043 Regional Vector Map Benchmark Report');
  lines.push('');
  lines.push(`- **Generated:** ${report.generatedAtIso}`);
  lines.push(`- **Context:** \`${report.environment.executionContext}\` (${report.environment.platform} / ${report.environment.arch}, Node ${report.environment.nodeVersion})`);
  lines.push(`- **Viewport:** ${report.environment.viewport.width}×${report.environment.viewport.height}`);
  lines.push(`- **Validation:** **${report.validation.status.toUpperCase()}**`);
  lines.push(`- **Offline Air-Gapped Check:** ${report.environment.offlineAirGappedVerified ? 'PASSED (0 external map requests)' : 'FAILED'}`);
  lines.push('');
  lines.push('## Package Metrics');
  lines.push('');
  lines.push(`- **Region:** \`${report.packageMetrics.regionId}\` (\`${report.packageMetrics.snapshotId}\`, mode \`${report.packageMetrics.snapshotMode}\`)`);
  lines.push(`- **SQLite Pack Size:** ${report.packageMetrics.fileSizeKiB.toFixed(1)} KiB (${report.packageMetrics.fileSizeBytes.toLocaleString()} bytes)`);
  lines.push(`- **Totals:** ${report.packageMetrics.totalFeatures.toLocaleString()} features, ${report.packageMetrics.totalVertices.toLocaleString()} vertices, ${(report.packageMetrics.totalRawBytes / 1024).toFixed(1)} KiB raw → ${(report.packageMetrics.totalCompressedBytes / 1024).toFixed(1)} KiB deflated (${report.packageMetrics.compressionRatio.toFixed(2)}×)`);
  lines.push('');
  lines.push('| Layer | Tier | Features | Vertices | Raw (KiB) | Compressed (KiB) |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: |');
  for (const l of report.packageMetrics.layers) {
    lines.push(
      `| \`${l.layerId}\` | ${l.tier} | ${l.featureCount.toLocaleString()} | ${l.vertexCount.toLocaleString()} | ${(l.rawBytes / 1024).toFixed(1)} | ${(l.compressedBytes / 1024).toFixed(1)} |`
    );
  }
  lines.push('');
  lines.push('## Startup & Pan/Zoom Responsiveness');
  lines.push('');
  lines.push(`- **Page Load → Overview Ready:** ${report.startup.pageLoadToReadyMs.toFixed(1)} ms (manifest ${report.startup.manifestLoadMs.toFixed(1)} ms, overview layers ${report.startup.initialOverviewLoadMs.toFixed(1)} ms)`);
  if (report.startup.jsHeapUsedMiB !== null) {
    lines.push(`- **JS Heap Used (Post-Load):** ${report.startup.jsHeapUsedMiB.toFixed(1)} MiB`);
  }
  lines.push('');
  lines.push('| Scale | Res (m/px) | Loaded Layers | Features | Vertices | Pan Avg (ms) | Pan P95 (ms) | Pan Max (ms) |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const s of report.panZoomScales) {
    lines.push(
      `| ${s.scaleId} | ${s.resolutionMetersPerPx} | ${s.loadedLayersAfterZoom.length} | ${s.loadedFeatureCount.toLocaleString()} | ${s.loadedVertexCount.toLocaleString()} | ${s.panAvgMs.toFixed(2)} | ${s.panP95Ms.toFixed(2)} | ${s.panMaxMs.toFixed(2)} |`
    );
  }
  lines.push('');
  lines.push('## Dynamic Synthetic Operational Overlays');
  lines.push('');
  lines.push('| Profile | Units | Steps | Avg Tick + Render (ms) | Max Tick + Render (ms) |');
  lines.push('| --- | ---: | ---: | ---: | ---: |');
  lines.push(
    `| Baseline Demo | ${report.dynamicOverlays.baselineUnits.unitCount} | ${report.dynamicOverlays.baselineUnits.steps} | ${report.dynamicOverlays.baselineUnits.avgStepMs.toFixed(2)} | ${report.dynamicOverlays.baselineUnits.maxStepMs.toFixed(2)} |`
  );
  lines.push(
    `| Stressed Demo | ${report.dynamicOverlays.stressedUnits.unitCount} | ${report.dynamicOverlays.stressedUnits.steps} | ${report.dynamicOverlays.stressedUnits.avgStepMs.toFixed(2)} | ${report.dynamicOverlays.stressedUnits.maxStepMs.toFixed(2)} |`
  );
  lines.push('');
  lines.push('## Coordinate Round-Trip Interoperability (`EPSG:25832`)');
  lines.push('');
  lines.push(`- **Max UTM Error:** ${report.coordinateRoundTrip.maxUtmErrorMeters.toFixed(4)} m (tolerance <= ${report.coordinateRoundTrip.toleranceMeters} m)`);
  lines.push('');
  lines.push('| Fixture | Expected UTM (E, N) | Error (m) | Tile ID | In Grid | In Overijssel | Status |');
  lines.push('| --- | --- | ---: | --- | --- | --- | --- |');
  for (const f of report.coordinateRoundTrip.fixtures) {
    lines.push(
      `| ${f.name} | ${f.expectedUtmEasting.toFixed(1)}, ${f.expectedUtmNorthing.toFixed(1)} | ${f.utmErrorMeters.toFixed(4)} | \`${f.destinationTileId ?? 'n/a'}\` | ${f.withinRegionGrid ? 'yes' : 'no'} | ${f.expectedWithinExtract ? 'yes' : 'no'} | ${f.passed ? 'PASS' : 'FAIL'} |`
    );
  }
  lines.push('');
  return lines.join('\n');
}

export async function runRegionalVectorMapBenchmark(
  cli: RegionalVectorMapBenchmarkCli
): Promise<RegionalVectorMapBenchmarkReport> {
  const { chromium } = await import('playwright');

  let tempDir: string | null = null;
  let activePackPath = cli.packPath;
  if (cli.synthetic || !activePackPath) {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt043-rvmap-bench-'));
    activePackPath = path.join(tempDir, `${cli.preset}-synthetic.rvmap.sqlite`);
    writeSyntheticRegionalVectorMapPack({
      outPath: activePackPath,
      preset: cli.preset,
      force: true,
    });
  }

  const verifyStore = new RegionalVectorMapSqliteStore(activePackPath, { allowSynthetic: true });
  const packIntegrity = verifyStore.verifyAllLayersIntegrity();
  const packMeta = verifyStore.getMetadata();
  const packLayers = verifyStore.listManifestLayers('/api/regional-map');
  const packFileSizeBytes = verifyStore.getFileSizeBytes();
  verifyStore.close();

  const app = express();
  const regionalController = createRegionalVectorMapHttpHandler({
    packPath: activePackPath,
    allowSyntheticFallback: false,
  });
  app.get('/api/regional-map/manifest', regionalController.manifestHandler);
  app.get('/api/regional-map/layers/:layerId', regionalController.layerHandler);

  const vite: ViteDevServer = await createViteServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'spa',
    logLevel: 'error',
  });
  app.use(vite.middlewares);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 3000;
  const baseUrl = `http://127.0.0.1:${port}`;

  const externalMapRequestsAttempted: string[] = [];
  const externalFontOrOtherRequestsBlocked: string[] = [];
  const pageErrors: string[] = [];

  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    const launchArgs = resolveChromiumLaunchArgs({ gpuBackend: cli.gpuBackend });
    let executablePath: string | undefined = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim() || undefined;
    if (!executablePath) {
      const defaultPath = chromium.executablePath();
      if (!fs.existsSync(defaultPath)) {
        const fallbackCandidates = [
          '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
        ];
        for (const cand of fallbackCandidates) {
          if (fs.existsSync(cand)) {
            executablePath = cand;
            break;
          }
        }
      }
    }
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: launchArgs,
    });
    const context = await browser.newContext({
      viewport: { width: cli.viewportWidth, height: cli.viewportHeight },
    });
    const page = await context.newPage();

    page.on('pageerror', (err) => {
      pageErrors.push(err.message || String(err));
    });

    // Strict air-gapped offline enforcement: abort all non-localhost requests and classify them
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (
        url.startsWith(baseUrl) ||
        url.startsWith('data:') ||
        url.startsWith('blob:')
      ) {
        return route.continue();
      }
      if (url.includes('fonts.googleapis.com') || url.includes('fonts.gstatic.com')) {
        externalFontOrOtherRequestsBlocked.push(url);
      } else {
        externalMapRequestsAttempted.push(url);
      }
      return route.abort('internetdisconnected');
    });

    const tNav0 = performance.now();
    await page.goto(`${baseUrl}/?view=regional-map`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean((window as any).__REGIONAL_VECTOR_MAP_HARNESS__), {
      timeout: 20_000,
    });
    const readyDiag = (await page.evaluate(async () => {
      return await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.waitUntilReady(15000);
    })) as RegionalVectorMapDiagnostics;
    const pageLoadToReadyMs = Number((performance.now() - tNav0).toFixed(2));

    const jsHeapUsedMiB = await page.evaluate(() => {
      const mem = (performance as any).memory;
      return mem && typeof mem.usedJSHeapSize === 'number'
        ? Number((mem.usedJSHeapSize / (1024 * 1024)).toFixed(2))
        : null;
    });

    // Pan/zoom responsiveness across 3 representative scales
    const centerE = (packMeta.utmBounds.minEasting + packMeta.utmBounds.maxEasting) * 0.5;
    const centerN = (packMeta.utmBounds.minNorthing + packMeta.utmBounds.maxNorthing) * 0.5;
    const scaleDefs: Array<{
      scaleId: 'overview' | 'regional' | 'district';
      resolutionMetersPerPx: number;
      stepMeters: number;
    }> = [
      { scaleId: 'overview', resolutionMetersPerPx: 42, stepMeters: 1_800 },
      { scaleId: 'regional', resolutionMetersPerPx: 16, stepMeters: 750 },
      { scaleId: 'district', resolutionMetersPerPx: 5, stepMeters: 280 },
    ];

    const panZoomScales: RegionalScalePanResult[] = [];
    for (const s of scaleDefs) {
      await page.evaluate(
        async ({ cx, cy, res }) => {
          await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.setView([cx, cy], res);
        },
        { cx: centerE, cy: centerN, res: s.resolutionMetersPerPx }
      );

      const samples: number[] = [];
      for (let i = 0; i < cli.panStepsPerScale; i++) {
        const angle = (i / cli.panStepsPerScale) * Math.PI * 2;
        const dx = Math.cos(angle) * s.stepMeters;
        const dy = Math.sin(angle) * s.stepMeters;
        const ms = (await page.evaluate(
          async ({ dxm, dym }) => {
            return await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.panStep(dxm, dym);
          },
          { dxm: dx, dym: dy }
        )) as number;
        samples.push(ms);
      }

      const diagAfter = (await page.evaluate(() =>
        (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.getDiagnostics()
      )) as RegionalVectorMapDiagnostics;
      const stats = computeSampleStatistics(samples);

      panZoomScales.push({
        scaleId: s.scaleId,
        resolutionMetersPerPx: s.resolutionMetersPerPx,
        loadedLayersAfterZoom: diagAfter.loadedLayers,
        loadedFeatureCount: diagAfter.loadedFeatureCount,
        loadedVertexCount: diagAfter.loadedVertexCount,
        panStepCount: samples.length,
        panAvgMs: stats.mean,
        panP50Ms: stats.median,
        panP95Ms: stats.p95,
        panP99Ms: stats.p99,
        panMaxMs: stats.max,
      });
    }

    // Coordinate round-trip verification at regional scale
    await page.evaluate(
      async ({ cx, cy }) => {
        await (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.setView([cx, cy], 32);
      },
      { cx: centerE, cy: centerN }
    );

    const coordFixtures: Array<{ name: string; lon: number; lat: number }> = [
      { name: 'Hengelo Center', lon: 6.7935, lat: 52.2625 },
      { name: 'Enschede Center', lon: 6.8937, lat: 52.2215 },
      { name: 'Almelo Center', lon: 6.6625, lat: 52.3567 },
      { name: 'Oldenzaal Center', lon: 6.9293, lat: 52.3132 },
      { name: 'East Extract Border (DE)', lon: 7.065, lat: 52.295 },
    ];

    // Tolerance accounts for sub-pixel CSS pixel quantization at 32 m/px (<= 0.05 m with float pixels)
    const coordToleranceMeters = 0.25;
    const fixtureResults: RegionalCoordinateRoundTripFixtureResult[] = [];
    let maxUtmErrorMeters = 0;

    for (const fx of coordFixtures) {
      const [expE, expN] = geoToUtm32N(fx.lon, fx.lat);
      const res = (await page.evaluate(
        ({ e, n }) => (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.pickAtUtm(e, n),
        { e: expE, n: expN }
      )) as {
        roundTripUtm: [number, number];
        utmErrorMeters: number;
        destination: { tileId: string; withinRegionGrid: boolean } | null;
      };
      if (res.utmErrorMeters > maxUtmErrorMeters) {
        maxUtmErrorMeters = res.utmErrorMeters;
      }
      fixtureResults.push({
        name: fx.name,
        inputLon: fx.lon,
        inputLat: fx.lat,
        expectedUtmEasting: expE,
        expectedUtmNorthing: expN,
        roundTripUtmEasting: res.roundTripUtm[0],
        roundTripUtmNorthing: res.roundTripUtm[1],
        utmErrorMeters: Number(res.utmErrorMeters.toFixed(5)),
        expectedWithinExtract: isPointInOverijssel(fx.lat, fx.lon),
        destinationTileId: res.destination?.tileId ?? null,
        withinRegionGrid: Boolean(res.destination?.withinRegionGrid),
        passed: res.utmErrorMeters <= coordToleranceMeters,
      });
    }

    // Dynamic synthetic operational overlay benchmark (baseline + stressed unit count)
    const baselineOverlay = (await page.evaluate(
      (steps) => (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.stepSyntheticOverlays(1.0, steps),
      cli.overlaySteps
    )) as { avgStepMs: number; maxStepMs: number; unitCount: number };

    const stressedCount = (await page.evaluate(
      (n) => (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.setStressUnitCount(n),
      cli.stressUnitCount
    )) as number;

    const stressedOverlay = (await page.evaluate(
      (steps) => (window as any).__REGIONAL_VECTOR_MAP_HARNESS__.stepSyntheticOverlays(1.0, steps),
      cli.overlaySteps
    )) as { avgStepMs: number; maxStepMs: number; unitCount: number };

    const allDetailTiersLoadedOnZoom =
      (panZoomScales[panZoomScales.length - 1]?.loadedLayersAfterZoom.length ?? 0) === 7;
    const coordinateRoundTripPassed = fixtureResults.every((f) => f.passed);
    const zeroExternalMapRequests = externalMapRequestsAttempted.length === 0;
    const zeroPageErrors = pageErrors.length === 0;

    const reasons: string[] = [];
    if (!zeroExternalMapRequests) {
      reasons.push(`External map requests attempted: ${externalMapRequestsAttempted.join(', ')}`);
    }
    if (!zeroPageErrors) reasons.push(`Page errors observed: ${pageErrors.join(' | ')}`);
    if (!packIntegrity.valid) reasons.push(`Pack integrity failed: ${packIntegrity.errors.join('; ')}`);
    if (!allDetailTiersLoadedOnZoom) reasons.push('Not all 7 regional detail layers loaded upon zooming to district scale');
    if (!coordinateRoundTripPassed) reasons.push(`Coordinate round-trip exceeded ${coordToleranceMeters} m tolerance`);

    const report: RegionalVectorMapBenchmarkReport = {
      ticket: 'TKT-043',
      generatedAtIso: new Date().toISOString(),
      environment: {
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        gpuBackend: cli.gpuBackend,
        viewport: { width: cli.viewportWidth, height: cli.viewportHeight },
        executionContext: packMeta.snapshotMode === 'synthetic' ? 'synthetic_harness' : 'real_osm_pack',
        offlineAirGappedVerified: zeroExternalMapRequests,
        externalMapRequestsAttempted,
        externalFontOrOtherRequestsBlocked,
        pageErrors,
      },
      packageMetrics: {
        packPath: activePackPath,
        regionId: packMeta.regionId,
        snapshotId: packMeta.snapshotId,
        snapshotMode: packMeta.snapshotMode,
        fileSizeBytes: packFileSizeBytes,
        fileSizeKiB: Number((packFileSizeBytes / 1024).toFixed(2)),
        totalFeatures: packMeta.totalFeatures,
        totalVertices: packMeta.totalVertices,
        totalRawBytes: packMeta.totalRawBytes,
        totalCompressedBytes: packMeta.totalCompressedBytes,
        compressionRatio:
          packMeta.totalCompressedBytes > 0
            ? Number((packMeta.totalRawBytes / packMeta.totalCompressedBytes).toFixed(2))
            : 1,
        omittedCounts: { ...packMeta.omittedCounts },
        layers: packLayers.map((l) => ({
          layerId: l.layerId,
          tier: l.tier,
          featureCount: l.featureCount,
          vertexCount: l.vertexCount,
          rawBytes: l.rawBytes,
          compressedBytes: l.compressedBytes,
        })),
      },
      startup: {
        pageLoadToReadyMs,
        manifestLoadMs: readyDiag.manifestLoadMs,
        initialOverviewLoadMs: readyDiag.initialOverviewLoadMs,
        jsHeapUsedMiB,
      },
      panZoomScales,
      coordinateRoundTrip: {
        maxUtmErrorMeters: Number(maxUtmErrorMeters.toFixed(5)),
        toleranceMeters: coordToleranceMeters,
        allPassed: coordinateRoundTripPassed,
        fixtures: fixtureResults,
      },
      dynamicOverlays: {
        baselineUnits: {
          unitCount: baselineOverlay.unitCount,
          steps: cli.overlaySteps,
          avgStepMs: baselineOverlay.avgStepMs,
          maxStepMs: baselineOverlay.maxStepMs,
        },
        stressedUnits: {
          unitCount: stressedCount,
          steps: cli.overlaySteps,
          avgStepMs: stressedOverlay.avgStepMs,
          maxStepMs: stressedOverlay.maxStepMs,
        },
      },
      validation: {
        status: reasons.length === 0 ? 'passed' : 'failed',
        checks: {
          zeroExternalMapRequests,
          zeroPageErrors,
          packIntegrityValid: packIntegrity.valid,
          allDetailTiersLoadedOnZoom,
          coordinateRoundTripPassed,
        },
        reasons,
      },
    };

    fs.mkdirSync(path.dirname(cli.outputPath), { recursive: true });
    fs.writeFileSync(cli.outputPath, JSON.stringify(report, null, 2), 'utf-8');
    fs.mkdirSync(path.dirname(cli.markdownPath), { recursive: true });
    fs.writeFileSync(cli.markdownPath, renderRegionalVectorMapMarkdown(report), 'utf-8');

    return report;
  } finally {
    if (browser) await browser.close();
    regionalController.close();
    await vite.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

const isMain =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const cli = parseRegionalVectorMapBenchmarkCli();
  runRegionalVectorMapBenchmark(cli)
    .then((report) => {
      console.log(
        `[bench:regional-map] Status=${report.validation.status.toUpperCase()} | ` +
          `Pack=${report.packageMetrics.fileSizeKiB} KiB | ` +
          `Ready=${report.startup.pageLoadToReadyMs} ms | ` +
          `OverviewPanP95=${report.panZoomScales[0]?.panP95Ms.toFixed(2)} ms | ` +
          `DistrictPanP95=${report.panZoomScales[2]?.panP95Ms.toFixed(2)} ms | ` +
          `Overlay(${report.dynamicOverlays.stressedUnits.unitCount}u)Avg=${report.dynamicOverlays.stressedUnits.avgStepMs.toFixed(2)} ms`
      );
      console.log(`[bench:regional-map] JSON: ${cli.outputPath}`);
      console.log(`[bench:regional-map] Markdown: ${cli.markdownPath}`);
      if (report.validation.status !== 'passed') {
        console.error('[bench:regional-map] Validation failures:', report.validation.reasons);
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error('[bench:regional-map] Fatal error:', err);
      process.exit(1);
    });
}
