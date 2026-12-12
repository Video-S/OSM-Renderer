import React, { Suspense, lazy } from 'react';
import Local3DViewerApp from './app/App';

const RegionalVectorMapView = lazy(
  () => import('./components/regionalMap/RegionalVectorMapView')
);

/**
 * Root view dispatcher.
 *
 * Keeps the TKT-043 standalone Regional Vector Map (`?view=regional-map`) cleanly
 * code-split and isolated from the local 3D Three.js viewer (`src/app/App.tsx`).
 * Full dual-map mode switching & lifecycle integration remain scoped to TKT-044.
 */
export default function App() {
  const isStandaloneRegionalMap =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('view') === 'regional-map';

  if (isStandaloneRegionalMap) {
    return (
      <Suspense
        fallback={
          <div className="h-screen w-screen bg-slate-950 text-slate-200 flex items-center justify-center text-xs">
            Loading standalone regional vector map...
          </div>
        }
      >
        <RegionalVectorMapView />
      </Suspense>
    );
  }

  return <Local3DViewerApp />;
}
