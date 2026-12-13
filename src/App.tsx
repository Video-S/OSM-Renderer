import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Local3DViewerApp from './app/App';
import {
  DualMapBoundedWarmCache,
  DualMapWorkspaceCoordinator,
  type BoundedWarmCacheStats,
  type ContinuousViewportStreamingSnapshot,
  type DualMapReadinessDetail,
  type DualMapReadinessStatus,
  type DualMapTransitionPolicy,
  type DualMapWorkspaceState,
  type LocalCameraSnapshot,
  type MapWorkspaceMode,
  type RegionalCameraSnapshot,
} from './world/dualMap/DualMapNavigationContract';
import type { RegionalDestinationHandoff } from './world/regionalMap/RegionalVectorMapContract';

const LazyRegionalVectorMapView = React.lazy(
  () => import('./components/regionalMap/RegionalVectorMapView')
);

export interface DualMapBrowserHarnessApi {
  getState: () => DualMapWorkspaceState & {
    warmCacheStats: BoundedWarmCacheStats;
    mountedCanvasCount: number;
    hasLocalHarness: boolean;
    hasRegionalHarness: boolean;
  };
  switchMode: (targetMode: MapWorkspaceMode) => { transitionId: number; changed: boolean };
  enterLocalDestination: (handoff: RegionalDestinationHandoff) => {
    transitionId: number;
    requestId: number;
  };
  cancelActiveTransition: (returnToRegional?: boolean) => { transitionId: number };
  setTransitionPolicy: (policy: DualMapTransitionPolicy) => void;
  getLocalCamera: () => LocalCameraSnapshot | null;
  getRegionalCamera: () => RegionalCameraSnapshot | null;
  waitUntilSettled: (timeoutMs?: number) => Promise<DualMapWorkspaceState>;
}

declare global {
  interface Window {
    __DUAL_MAP_HARNESS__?: DualMapBrowserHarnessApi;
  }
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  return Boolean(target.isContentEditable);
}

const DualMapWorkspaceShell: React.FC<{
  initialMode: MapWorkspaceMode;
  initialPolicy: DualMapTransitionPolicy;
}> = ({ initialMode, initialPolicy }) => {
  const warmCacheRef = useRef<DualMapBoundedWarmCache | null>(null);
  if (!warmCacheRef.current) {
    warmCacheRef.current = new DualMapBoundedWarmCache({
      enabled: initialPolicy === 'bounded_warm_cache',
      maxTileCount: 12,
      maxTileBytes: 16 * 1024 * 1024,
    });
  }

  const coordinatorRef = useRef<DualMapWorkspaceCoordinator | null>(null);
  if (!coordinatorRef.current) {
    coordinatorRef.current = new DualMapWorkspaceCoordinator({
      initialMode,
      transitionPolicy: initialPolicy,
    });
  }

  const [workspaceState, setWorkspaceState] = useState<DualMapWorkspaceState>(() =>
    coordinatorRef.current!.getState()
  );
  const workspaceStateRef = useRef<DualMapWorkspaceState>(workspaceState);
  workspaceStateRef.current = workspaceState;

  const localCameraReaderRef = useRef<(() => LocalCameraSnapshot | null) | null>(null);
  const regionalCameraReaderRef = useRef<(() => RegionalCameraSnapshot | null) | null>(null);
  const settledWaitersRef = useRef<Array<() => void>>([]);

  const syncFromCoordinator = useCallback(() => {
    const next = coordinatorRef.current!.getState();
    workspaceStateRef.current = next;
    setWorkspaceState(next);
    if (next.readinessStatus !== 'loading' && settledWaitersRef.current.length > 0) {
      const waiters = settledWaitersRef.current.splice(0);
      for (const resolve of waiters) resolve();
    }
  }, []);

  const handleRegisterLocalCameraReader = useCallback(
    (reader: (() => LocalCameraSnapshot | null) | null) => {
      localCameraReaderRef.current = reader;
    },
    []
  );

  const handleRegisterRegionalCameraReader = useCallback(
    (reader: (() => RegionalCameraSnapshot | null) | null) => {
      regionalCameraReaderRef.current = reader;
    },
    []
  );

  const handleSwitchMode = useCallback(
    (targetMode: MapWorkspaceMode) => {
      const coord = coordinatorRef.current!;
      const curMode = coord.getState().activeMode;
      const outgoingLocalCamera =
        curMode === 'local' ? localCameraReaderRef.current?.() ?? null : null;
      const outgoingRegionalCamera =
        curMode === 'regional' ? regionalCameraReaderRef.current?.() ?? null : null;
      const result = coord.requestModeSwitch(targetMode, {
        outgoingLocalCamera,
        outgoingRegionalCamera,
      });
      syncFromCoordinator();
      return result;
    },
    [syncFromCoordinator]
  );

  const handleEnterLocalDestination = useCallback(
    (handoff: RegionalDestinationHandoff) => {
      const coord = coordinatorRef.current!;
      const outgoingRegionalCamera = regionalCameraReaderRef.current?.() ?? null;
      const result = coord.requestEnterLocalDestination(handoff, {
        outgoingRegionalCamera,
      });
      syncFromCoordinator();
      return result;
    },
    [syncFromCoordinator]
  );

  const handleCancelTransition = useCallback(
    (returnToRegional: boolean = true) => {
      const coord = coordinatorRef.current!;
      const result = coord.cancelActiveTransition({ returnToRegional });
      syncFromCoordinator();
      return result;
    },
    [syncFromCoordinator]
  );

  const handleSetTransitionPolicy = useCallback(
    (policy: DualMapTransitionPolicy) => {
      warmCacheRef.current?.setEnabled(policy === 'bounded_warm_cache');
      coordinatorRef.current?.setTransitionPolicy(policy);
      syncFromCoordinator();
    },
    [syncFromCoordinator]
  );

  const handleLocalReadinessChange = useCallback(
    (
      transitionId: number,
      status: DualMapReadinessStatus,
      options?: { message?: string | null; detail?: DualMapReadinessDetail | null }
    ) => {
      const accepted = coordinatorRef.current?.reportReadiness(transitionId, status, options);
      if (accepted) {
        syncFromCoordinator();
      }
    },
    [syncFromCoordinator]
  );

  const handleLocalContinuousStreamingChange = useCallback(
    (transitionId: number, snapshot: ContinuousViewportStreamingSnapshot) => {
      coordinatorRef.current?.reportContinuousStreaming(transitionId, snapshot);
    },
    []
  );

  const handleRegionalReadinessChange = useCallback(
    (transitionId: number, status: 'loading' | 'ready' | 'failed', message?: string | null) => {
      const accepted = coordinatorRef.current?.reportReadiness(transitionId, status, {
        message: message ?? null,
      });
      if (accepted) {
        syncFromCoordinator();
      }
    },
    [syncFromCoordinator]
  );

  // Non-conflicting keyboard shortcut: press `M` to toggle Local 3D <-> Regional 2D Map
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.repeat || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (isEditableKeyboardTarget(ev.target)) return;
      if (ev.key === 'm' || ev.key === 'M') {
        ev.preventDefault();
        const cur = workspaceStateRef.current.activeMode;
        handleSwitchMode(cur === 'local' ? 'regional' : 'local');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [handleSwitchMode]);

  // Expose deterministic dual-map browser harness for TKT-044 benchmarks (cleaned up on unmount)
  useEffect(() => {
    window.__DUAL_MAP_HARNESS__ = {
      getState: () => ({
        ...coordinatorRef.current!.getState(),
        warmCacheStats: warmCacheRef.current!.getStats(),
        mountedCanvasCount: document.querySelectorAll('canvas').length,
        hasLocalHarness: Boolean((window as any).__BENCHMARK_HARNESS__),
        hasRegionalHarness: Boolean(window.__REGIONAL_VECTOR_MAP_HARNESS__),
      }),
      switchMode: (targetMode) => handleSwitchMode(targetMode),
      enterLocalDestination: (handoff) => {
        const res = handleEnterLocalDestination(handoff);
        return { transitionId: res.transitionId, requestId: res.request.requestId };
      },
      cancelActiveTransition: (returnToRegional = true) =>
        handleCancelTransition(returnToRegional),
      setTransitionPolicy: (policy) => handleSetTransitionPolicy(policy),
      getLocalCamera: () =>
        workspaceStateRef.current.activeMode === 'local'
          ? localCameraReaderRef.current?.() ?? workspaceStateRef.current.savedLocalCamera
          : workspaceStateRef.current.savedLocalCamera,
      getRegionalCamera: () =>
        workspaceStateRef.current.activeMode === 'regional'
          ? regionalCameraReaderRef.current?.() ?? workspaceStateRef.current.savedRegionalCamera
          : workspaceStateRef.current.savedRegionalCamera,
      waitUntilSettled: async (timeoutMs = 30_000) => {
        if (workspaceStateRef.current.readinessStatus !== 'loading') {
          return coordinatorRef.current!.getState();
        }
        await new Promise<void>((resolve, reject) => {
          const timer = window.setTimeout(() => {
            settledWaitersRef.current = settledWaitersRef.current.filter((fn) => fn !== onSettled);
            reject(
              new Error(
                `Dual-map transition ${workspaceStateRef.current.transitionId} (${workspaceStateRef.current.activeMode}) timed out after ${timeoutMs}ms`
              )
            );
          }, timeoutMs);
          const onSettled = () => {
            window.clearTimeout(timer);
            resolve();
          };
          settledWaitersRef.current.push(onSettled);
        });
        return coordinatorRef.current!.getState();
      },
    };

    return () => {
      const pending = settledWaitersRef.current.splice(0);
      for (const resolve of pending) resolve();
      delete window.__DUAL_MAP_HARNESS__;
    };
  }, [
    handleCancelTransition,
    handleEnterLocalDestination,
    handleSetTransitionPolicy,
    handleSwitchMode,
  ]);

  const activeTransitionId = workspaceState.transitionId;

  if (workspaceState.activeMode === 'regional') {
    const cachedRegionalManifest = warmCacheRef.current.isEnabled()
      ? warmCacheRef.current.getRegionalManifest()
      : null;

    return (
      <Suspense
        fallback={
          <div className="h-screen w-screen bg-slate-950 text-slate-200 flex items-center justify-center text-xs font-mono">
            Loading Regional Vector Map...
          </div>
        }
      >
        <LazyRegionalVectorMapView
          key={`regional-${activeTransitionId}`}
          initialCamera={workspaceState.savedRegionalCamera}
          onRegisterCameraReader={handleRegisterRegionalCameraReader}
          onSwitchToLocal={() => handleSwitchMode('local')}
          onEnterLocalDestination={handleEnterLocalDestination}
          onReadinessChange={(status, message) =>
            handleRegionalReadinessChange(activeTransitionId, status, message)
          }
          cachedManifest={cachedRegionalManifest}
          onManifestLoaded={(m) => {
            if (warmCacheRef.current?.isEnabled()) {
              warmCacheRef.current.setRegionalManifest(m);
            }
          }}
        />
      </Suspense>
    );
  }

  return (
    <Local3DViewerApp
      key={`local-${activeTransitionId}`}
      dualMapIntegrated
      transitionId={activeTransitionId}
      initialCameraSnapshot={workspaceState.savedLocalCamera}
      destinationRequest={workspaceState.activeDestinationRequest}
      onRegisterLocalCameraReader={handleRegisterLocalCameraReader}
      onSwitchToRegional={() => handleSwitchMode('regional')}
      onCancelTransition={() => handleCancelTransition(true)}
      onReadinessChange={handleLocalReadinessChange}
      onContinuousStreamingChange={handleLocalContinuousStreamingChange}
      warmCache={warmCacheRef.current.isEnabled() ? warmCacheRef.current : null}
    />
  );
};

export default function App() {
  const routeMode = useMemo(() => {
    if (typeof window === 'undefined') {
      return { kind: 'dual' as const, initialMode: 'local' as MapWorkspaceMode, initialPolicy: 'full_release' as DualMapTransitionPolicy };
    }
    const params = new URLSearchParams(window.location.search);
    const viewParam = params.get('view')?.trim().toLowerCase();

    // Preserve standalone TKT-043 regional map URL untouched
    if (viewParam === 'regional-map' || viewParam === 'regional') {
      return { kind: 'regional_standalone' as const };
    }

    // Preserve standalone local 3D benchmarks, fixtures, and historical diagnostic URLs untouched
    const isStandaloneLocalDiagnostic =
      viewParam === 'local-standalone' ||
      params.get('benchmark') === '1' ||
      params.get('benchmark') === 'true' ||
      Boolean(params.get('fixture')) ||
      params.get('m1a') === '1' ||
      params.get('m1a') === 'true' ||
      params.get('streamingMode') === 'hierarchical';

    if (isStandaloneLocalDiagnostic) {
      return { kind: 'local_standalone' as const };
    }

    const modeParam = params.get('mode')?.trim().toLowerCase();
    const initialMode: MapWorkspaceMode = modeParam === 'regional' ? 'regional' : 'local';
    const policyParam = params.get('transitionPolicy')?.trim().toLowerCase();
    const initialPolicy: DualMapTransitionPolicy =
      policyParam === 'bounded_warm_cache' ? 'bounded_warm_cache' : 'full_release';

    return {
      kind: 'dual' as const,
      initialMode,
      initialPolicy,
    };
  }, []);

  if (routeMode.kind === 'regional_standalone') {
    return (
      <Suspense
        fallback={
          <div className="h-screen w-screen bg-slate-950 text-slate-200 flex items-center justify-center text-xs font-mono">
            Loading Regional Vector Map...
          </div>
        }
      >
        <LazyRegionalVectorMapView />
      </Suspense>
    );
  }

  if (routeMode.kind === 'local_standalone') {
    return <Local3DViewerApp />;
  }

  return (
    <DualMapWorkspaceShell
      initialMode={routeMode.initialMode}
      initialPolicy={routeMode.initialPolicy}
    />
  );
}
