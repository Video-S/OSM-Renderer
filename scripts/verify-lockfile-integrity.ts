import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export interface LockfilePackageEntry {
  version?: string;
  resolved?: string;
  integrity?: string;
  optional?: boolean;
  os?: string[];
  cpu?: string[];
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

export interface LockfileJson {
  name?: string;
  lockfileVersion?: number;
  packages?: Record<string, LockfilePackageEntry>;
}

export interface LockfileIntegrityReport {
  ok: boolean;
  lockfileVersion: number | null;
  checkedOptionalParents: number;
  checkedOptionalEntries: number;
  requiredNativeChecks: Array<{
    family: string;
    parentPath: string;
    parentVersion: string;
    depName: string;
    expectedVersion: string;
    resolvedVersion: string | null;
    os: string[];
    cpu: string[];
    ok: boolean;
  }>;
  errors: string[];
}

const REQUIRED_NATIVE_FAMILIES: Array<{
  family: string;
  parentPackage: string;
  requiredTargets: Array<{ depName: string; os: string; cpu: string }>;
}> = [
  {
    family: 'rolldown',
    parentPackage: 'rolldown',
    requiredTargets: [
      { depName: '@rolldown/binding-win32-x64-msvc', os: 'win32', cpu: 'x64' },
      { depName: '@rolldown/binding-linux-x64-gnu', os: 'linux', cpu: 'x64' },
      { depName: '@rolldown/binding-linux-x64-musl', os: 'linux', cpu: 'x64' },
    ],
  },
  {
    family: 'lightningcss',
    parentPackage: 'lightningcss',
    requiredTargets: [
      { depName: 'lightningcss-win32-x64-msvc', os: 'win32', cpu: 'x64' },
      { depName: 'lightningcss-linux-x64-gnu', os: 'linux', cpu: 'x64' },
      { depName: 'lightningcss-linux-x64-musl', os: 'linux', cpu: 'x64' },
    ],
  },
  {
    family: 'tailwindcss-oxide',
    parentPackage: '@tailwindcss/oxide',
    requiredTargets: [
      { depName: '@tailwindcss/oxide-win32-x64-msvc', os: 'win32', cpu: 'x64' },
      { depName: '@tailwindcss/oxide-linux-x64-gnu', os: 'linux', cpu: 'x64' },
      { depName: '@tailwindcss/oxide-linux-x64-musl', os: 'linux', cpu: 'x64' },
    ],
  },
  {
    family: 'esbuild',
    parentPackage: 'esbuild',
    requiredTargets: [
      { depName: '@esbuild/win32-x64', os: 'win32', cpu: 'x64' },
      { depName: '@esbuild/linux-x64', os: 'linux', cpu: 'x64' },
    ],
  },
];

function resolvePackageEntry(
  packages: Record<string, LockfilePackageEntry>,
  parentPath: string,
  depName: string
): { key: string; entry: LockfilePackageEntry } | null {
  // Walk up node_modules hierarchy from parentPath to root, matching npm resolution.
  const segments = parentPath ? parentPath.split('/') : [];
  for (let i = segments.length; i >= 0; i--) {
    const prefix = segments.slice(0, i).join('/');
    if (prefix && !prefix.endsWith('node_modules') && i !== segments.length) {
      continue;
    }
    const candidate = prefix
      ? prefix.endsWith('node_modules')
        ? `${prefix}/${depName}`
        : `${prefix}/node_modules/${depName}`
      : `node_modules/${depName}`;
    const entry = packages[candidate];
    if (entry) {
      return { key: candidate, entry };
    }
  }
  const rootCandidate = `node_modules/${depName}`;
  if (packages[rootCandidate]) {
    return { key: rootCandidate, entry: packages[rootCandidate] };
  }
  return null;
}

function matchesExactOrCaretPin(expectedRange: string, actualVersion: string | undefined): boolean {
  if (!actualVersion) return false;
  if (/^\d+\.\d+\.\d+([-.+].+)?$/.test(expectedRange)) {
    return actualVersion === expectedRange;
  }
  return true;
}

export function verifyLockfileIntegrity(rootDir = process.cwd()): LockfileIntegrityReport {
  const errors: string[] = [];
  const requiredNativeChecks: LockfileIntegrityReport['requiredNativeChecks'] = [];
  const pkgJsonPath = path.join(rootDir, 'package.json');
  const lockPath = path.join(rootDir, 'package-lock.json');

  if (!fs.existsSync(pkgJsonPath)) {
    return {
      ok: false,
      lockfileVersion: null,
      checkedOptionalParents: 0,
      checkedOptionalEntries: 0,
      requiredNativeChecks,
      errors: [`Missing package.json at ${pkgJsonPath}`],
    };
  }
  if (!fs.existsSync(lockPath)) {
    return {
      ok: false,
      lockfileVersion: null,
      checkedOptionalParents: 0,
      checkedOptionalEntries: 0,
      requiredNativeChecks,
      errors: [`Missing package-lock.json at ${lockPath}`],
    };
  }

  const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as LockfileJson;
  const lockfileVersion = typeof lock.lockfileVersion === 'number' ? lock.lockfileVersion : null;

  if (!lockfileVersion || lockfileVersion < 3) {
    errors.push(`Expected lockfileVersion >= 3, got ${String(lockfileVersion)}`);
  }

  const packages = lock.packages ?? {};
  const rootEntry = packages[''];
  if (!rootEntry) {
    errors.push('Lockfile is missing root packages[""] entry.');
  } else {
    for (const field of ['dependencies', 'devDependencies'] as const) {
      const expectedDeps = pkgJson[field] ?? {};
      const lockDeps = rootEntry[field] ?? {};
      for (const [name, spec] of Object.entries(expectedDeps)) {
        if (lockDeps[name] !== spec) {
          errors.push(
            `Root ${field}.${name} mismatch: package.json=${spec}, package-lock.json=${String(lockDeps[name])}`
          );
        }
      }
    }
  }

  let checkedOptionalParents = 0;
  let checkedOptionalEntries = 0;

  // 1. Verify EVERY optionalDependencies entry across top-level AND nested packages.
  for (const [parentPath, meta] of Object.entries(packages)) {
    if (!meta.optionalDependencies || Object.keys(meta.optionalDependencies).length === 0) {
      continue;
    }
    checkedOptionalParents++;
    for (const [depName, expectedRange] of Object.entries(meta.optionalDependencies)) {
      checkedOptionalEntries++;
      const resolved = resolvePackageEntry(packages, parentPath, depName);
      if (!resolved) {
        errors.push(
          `Missing optionalDependency "${depName}@${expectedRange}" required by "${parentPath || '(root)'}" (${meta.version ?? 'unknown'}).`
        );
        continue;
      }
      if (!matchesExactOrCaretPin(expectedRange, resolved.entry.version)) {
        errors.push(
          `Version mismatch for optionalDependency "${depName}" of "${parentPath}": expected ${expectedRange}, resolved ${resolved.entry.version} at "${resolved.key}".`
        );
      }
      if (!resolved.entry.resolved || !resolved.entry.integrity) {
        errors.push(
          `Optional dependency "${resolved.key}" is missing resolved URL or integrity hash.`
        );
      }
    }
  }

  // 2. Verify every occurrence (top-level & nested) of critical native families has win32-x64 & linux-x64 bindings.
  for (const familySpec of REQUIRED_NATIVE_FAMILIES) {
    const suffix = `node_modules/${familySpec.parentPackage}`;
    const matchingParents = Object.entries(packages).filter(
      ([key]) => key === suffix || key.endsWith(`/${suffix}`)
    );
    if (matchingParents.length === 0) {
      errors.push(`Expected package "${familySpec.parentPackage}" not found in package-lock.json.`);
      continue;
    }

    for (const [parentPath, parentMeta] of matchingParents) {
      const parentVersion = parentMeta.version ?? 'unknown';
      const declaredOpts = parentMeta.optionalDependencies ?? {};
      for (const target of familySpec.requiredTargets) {
        const expectedVersion = declaredOpts[target.depName] ?? parentVersion;
        const resolved = resolvePackageEntry(packages, parentPath, target.depName);
        const osList = resolved?.entry.os ?? [];
        const cpuList = resolved?.entry.cpu ?? [];
        const versionOk = Boolean(
          resolved &&
            matchesExactOrCaretPin(expectedVersion, resolved.entry.version) &&
            resolved.entry.resolved &&
            resolved.entry.integrity
        );
        const platformOk =
          osList.includes(target.os) && (cpuList.length === 0 || cpuList.includes(target.cpu));
        const ok = versionOk && platformOk;
        requiredNativeChecks.push({
          family: familySpec.family,
          parentPath,
          parentVersion,
          depName: target.depName,
          expectedVersion,
          resolvedVersion: resolved?.entry.version ?? null,
          os: osList,
          cpu: cpuList,
          ok,
        });
        if (!ok) {
          errors.push(
            `Cross-platform native check failed for ${familySpec.family} (${parentPath}@${parentVersion}) -> ${target.depName}@${expectedVersion} [${target.os}/${target.cpu}]: resolved=${resolved?.entry.version ?? 'MISSING'} os=${JSON.stringify(osList)} cpu=${JSON.stringify(cpuList)}`
          );
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    lockfileVersion,
    checkedOptionalParents,
    checkedOptionalEntries,
    requiredNativeChecks,
    errors,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const report = verifyLockfileIntegrity(process.cwd());
  if (!report.ok) {
    console.error('[verify-lockfile-integrity] FAILED:');
    for (const err of report.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `[verify-lockfile-integrity] PASSED: lockfileVersion=${report.lockfileVersion}, ` +
      `${report.checkedOptionalParents} optional parents, ${report.checkedOptionalEntries} optional entries, ` +
      `${report.requiredNativeChecks.length}/${report.requiredNativeChecks.length} win32-x64 & linux-x64 native checks passed.`
  );
}
