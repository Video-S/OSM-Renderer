/** Run against two freshly served mosaics. No shared browser or HTTP cache. */
import fs from 'node:fs';
import { chromium } from 'playwright';
import { resolveChromiumLaunchArgs } from './browserRunner';
import { isSoftwareWebGLRenderer } from './environment';
import { createHash } from 'node:crypto';
import { TilePackSqliteStore } from '../src/server/tiles/TilePackSqliteStore';
import path from 'node:path';
import assert from 'node:assert/strict';
const [, , url, dir, out, flag] = process.argv;
const software = flag === '--software';
const index = JSON.parse(fs.readFileSync(path.join(dir, 'mosaic.json'), 'utf8'));
const manifest: any = await (await fetch(url + '/api/tiles-region/manifest')).json();
assert.equal(index.sourceSha256, manifest.metadata.sourceSha256);
assert.equal(manifest.tiles.length, 144);
const keys = new Set(manifest.tiles.map((m: any) => [m.tx, m.ty, m.contentHash].join(':')));
for (const s of index.shards) {
  const pack = new TilePackSqliteStore(path.join(dir, s.file));
  for (const m of pack.listManifestEntries(0))
    assert(keys.delete([m.tx, m.ty, m.contentHash].join(':')), 'Wrong server tiles');
  pack.close();
}
assert.equal(keys.size, 0);
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  args: resolveChromiumLaunchArgs({ useSwiftShader: software }),
});
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.on('pageerror', console.error);
  page.on('response', (r) => {
    if (r.status() >= 400) console.warn(r.status(), r.url());
  });
  await page.goto(url + '/?benchmark=1&dock=collapsed', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => !!(window as any).__BENCHMARK_HARNESS__ && document.querySelector('canvas'),
  );
  const result = await page.evaluate(async (software) => {
    // tsx preserves names on nested callbacks when serializing page.evaluate.
    (window as any).__name ??= (fn: unknown) => fn;
    const w = window as any,
      h = w.__BENCHMARK_HARNESS__;
    const gl = document.querySelector('canvas')!.getContext('webgl2')!;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const gpu = String(gl.getParameter(ext?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER));
    await h.unloadDataset();
    const start = performance.now();
    const target = [-3950, 0, -2600];
    await h.loadM2aStreaming({
      apiBaseUrl: '/api/tiles-region',
      preloadMarginTiles: 0.5,
      retainMarginTiles: 1,
      themeId: 'tactical',
      target,
      zoom: 4,
      azimuthDeg: 45,
      waitForIdle: true,
      timeoutMs: 120000,
    });
    const loadMs = performance.now() - start;
    const phases = [];
    for (const zoom of [4, 1.8]) {
      h.setCameraPose(target, zoom, 45);
      await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      await h.waitForM2aIdle();
      h.resetM2aPerfCounters();
      w.__BENCHMARK_RESET_GPU_TIMERS__?.();
      const frames: any[] = [];
      const count = software ? 12 : 120,
        warm = software ? 4 : 30;
      w.__BENCHMARK_ACTIVE__ = true;
      for (let i = 0; i < warm + count; i++) {
        w.__BENCHMARK_COLLECTOR_META__ = {
          phase: i < warm ? 'warmup' : 'measured',
          frameIndex: i < warm ? i : i - warm,
          totalMeasuredFrames: count,
          samplingStride: 4,
        };
        const sample: any = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error('frame timeout')), 30000);
          w.__BENCHMARK_FRAME_COLLECTOR__ = (s: any) => {
            clearTimeout(timer);
            resolve(s);
          };
        });
        if (i >= warm) frames.push(sample);
      }
      w.__BENCHMARK_FRAME_COLLECTOR__ = null;
      w.__BENCHMARK_ACTIVE__ = false;
      const median = (key: string, arr = frames) => {
        const a = arr
          .map((s) => s[key])
          .filter(Number.isFinite)
          .sort((a, b) => a - b);
        return a[Math.floor(a.length / 2)] ?? null;
      };
      const diagnostics = h.getTileStreamDiagnostics();
      phases.push({
        target,
        zoom,
        count,
        frameMs: median('frameIntervalMs'),
        cpuSubmitMs: median('cpuRenderTimeMs'),
        gpuMs: median(
          'gpuPassTimeMs',
          frames.filter((f) => f.gpuTimerStatus === 'valid' && !f.gpuDisjointOccurred),
        ),
        calls: median('renderCalls'),
        triangles: median('renderTriangles'),
        diagnostics: Object.fromEntries(
          Object.entries(diagnostics).filter(
            ([k, v]) =>
              typeof v === 'number' &&
              /loaded|resident|memory|visible|gpu|failed|attached/i.test(k),
          ),
        ),
      });
    }
    return { gpu, loadMs, phases };
  }, software);
  if (!software && isSoftwareWebGLRenderer(result.gpu)) throw Error('Hardware renderer required');
  assert(result.phases.every((p) => p.calls > 0 && p.triangles > 0));
  const report = {
    ...result,
    provider: index.buildingProvider?.identity ?? 'osm',
    manifest: createHash('sha256').update(JSON.stringify(manifest.tiles)).digest('hex'),
  };
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  console.log(report);
} finally {
  await browser.close();
}
