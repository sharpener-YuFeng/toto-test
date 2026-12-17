/** Explicit runtime allow-list loader for the two supported project extension points. */
import { createRequire } from 'node:module';
import { resolveRegisteredExtension } from '../../shared/runtime';

const nodeRequire = createRequire(__filename);
const ALLOWED_MODULES = new Set(['custom-hooks', 'custom-input-handlers']);

export function loadProjectExtension<T>(basename: string, exportName: string): T | undefined {
  if (!ALLOWED_MODULES.has(basename)) return undefined;
  const file = resolveRegisteredExtension(basename, exportName);
  if (!file) return undefined;

  let resolved: string | undefined;
  try {
    resolved = nodeRequire.resolve(file);
    const moduleValue = nodeRequire(file) as Record<string, unknown>;
    const value = moduleValue[exportName] ?? (moduleValue.default as Record<string, unknown> | undefined)?.[exportName];
    if (value === undefined) {
      throw new Error(`[browser-engine] 登記的擴充 ${basename} 未匯出 ${exportName}`);
    }
    return value as T;
  } catch (error) {
    throw new Error(`[browser-engine] 載入已登記擴充失敗 (${basename}.${exportName}): ${(error as Error).message}`);
  } finally {
    if (resolved) delete nodeRequire.cache[resolved];
  }
}

/** Kept for upstream API compatibility; modules are deliberately not cached across runtime scopes. */
export function resetExtensionCache(): void {
  // No process-wide extension cache is used.
}
