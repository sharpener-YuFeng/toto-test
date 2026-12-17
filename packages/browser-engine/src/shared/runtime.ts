import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface EvidenceRecord {
  identity: string;
  kind: 'dom' | 'screenshot' | 'options' | 'network' | 'diagnostic';
  name: string;
  mimeType: string;
  content: string | Uint8Array;
  metadata?: Record<string, unknown>;
}

export interface EvidenceSinkResult {
  reference?: string;
}

export type EvidenceSink = (record: EvidenceRecord) => void | EvidenceSinkResult | Promise<void | EvidenceSinkResult>;

export interface RegisteredExtension {
  /** Absolute or root-relative file path. The resolved file must stay under runtime.root. */
  path: string;
  /** Exports the host has explicitly allowed the core to load. */
  exports: readonly string[];
}

export interface BrowserEngineRuntime {
  root: string;
  modelsRoot: string;
  outputDirectory: string;
  identity: string;
  signal?: AbortSignal;
  onEvidence?: EvidenceSink;
  /** Only these named extension modules and exports may be loaded. */
  extensions?: Partial<Record<'custom-hooks' | 'custom-input-handlers', RegisteredExtension>>;
  /** Optional frozen configuration supplied by the host. */
  optimisticLock?: Record<string, unknown>;
  /** Collect raw option values in memory and emit them only through onEvidence on context close. */
  collectOptions?: boolean;
  /** Must be explicitly enabled by a reviewed host capability before retries may run. */
  allowOptimisticLockRetry?: boolean;
}

const runtimeStorage = new AsyncLocalStorage<Readonly<BrowserEngineRuntime>>();

function absolutePath(value: string, name: string): string {
  if (typeof value !== 'string' || !value.trim() || !path.isAbsolute(value)) {
    throw new Error(`[browser-engine] runtime.${name} 必须是非空绝对路径`);
  }
  return path.resolve(value);
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function assertInsideRoot(root: string, candidate: string, name: string): void {
  if (!isWithin(root, candidate)) {
    throw new Error(`[browser-engine] runtime.${name} 必須位於 runtime.root 內`);
  }
}

function validateRuntime(input: BrowserEngineRuntime): Readonly<BrowserEngineRuntime> {
  if (!input || typeof input !== 'object') throw new Error('[browser-engine] 必須提供 runtime');
  const root = absolutePath(input.root, 'root');
  const modelsRoot = absolutePath(input.modelsRoot, 'modelsRoot');
  const outputDirectory = absolutePath(input.outputDirectory, 'outputDirectory');
  if (typeof input.identity !== 'string' || !input.identity.trim()) {
    throw new Error('[browser-engine] runtime.identity 必須是非空字串');
  }
  assertInsideRoot(root, modelsRoot, 'modelsRoot');
  assertInsideRoot(root, outputDirectory, 'outputDirectory');

  const extensions: BrowserEngineRuntime['extensions'] = {};
  for (const [name, extension] of Object.entries(input.extensions ?? {})) {
    if (name !== 'custom-hooks' && name !== 'custom-input-handlers') {
      throw new Error(`[browser-engine] 未登記的擴充模組名稱: ${name}`);
    }
    if (!extension || typeof extension.path !== 'string' || !Array.isArray(extension.exports)) {
      throw new Error(`[browser-engine] runtime.extensions.${name} 格式錯誤`);
    }
    const resolved = path.resolve(root, extension.path);
    assertInsideRoot(root, resolved, `extensions.${name}.path`);
    if (extension.exports.some((entry) => typeof entry !== 'string' || !entry.trim())) {
      throw new Error(`[browser-engine] runtime.extensions.${name}.exports 必須是非空字串陣列`);
    }
    extensions[name] = Object.freeze({ path: resolved, exports: Object.freeze([...extension.exports]) });
  }

  return Object.freeze({
    ...input,
    root,
    modelsRoot,
    outputDirectory,
    identity: input.identity.trim(),
    extensions: Object.freeze(extensions),
  });
}

export function withRuntime<T>(runtime: BrowserEngineRuntime, callback: () => T): T {
  if (typeof callback !== 'function') throw new Error('[browser-engine] withRuntime 需要 callback');
  return runtimeStorage.run(validateRuntime(runtime), callback);
}

export function getRuntime(): Readonly<BrowserEngineRuntime> {
  const runtime = runtimeStorage.getStore();
  if (!runtime) throw new Error('[browser-engine] 尚未設定執行上下文，請在 withRuntime(runtime, ...) 內呼叫');
  return runtime;
}

export function resolveRuntimePath(base: string, ...parts: string[]): string {
  const runtime = getRuntime();
  const resolvedBase = path.resolve(base);
  if (!isWithin(runtime.root, resolvedBase)) throw new Error('[browser-engine] 路徑基準必須位於 runtime.root 內');
  const result = path.resolve(resolvedBase, ...parts);
  if (!isWithin(resolvedBase, result)) throw new Error('[browser-engine] 路徑不得離開指定目錄');
  return result;
}

export function resolveRootPath(...parts: string[]): string {
  return resolveRuntimePath(getRuntime().root, ...parts);
}

export function assertNotAborted(): void {
  const signal = runtimeStorage.getStore()?.signal;
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('[browser-engine] 執行已取消');
  }
}

export async function abortableDelay(ms: number, signal = runtimeStorage.getStore()?.signal): Promise<void> {
  assertNotAborted();
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function cleanup(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
    function done(): void {
      cleanup();
      resolve();
    }
    function abort(): void {
      cleanup();
      reject(signal?.reason instanceof Error ? signal.reason : new Error('[browser-engine] 執行已取消'));
    }
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

export interface PollOptions<T> {
  condition: () => T | Promise<T>;
  timeoutMs: number;
  /** Reuse one absolute deadline across a multi-stage operation. */
  deadline?: number;
  intervalMs?: number;
  description: string;
  signal?: AbortSignal;
}

/** Deadline-bound condition polling shared by controls and wait helpers. */
export async function pollUntil<T>(options: PollOptions<T>): Promise<T | undefined> {
  const { condition, timeoutMs, intervalMs = 100, description, signal = runtimeStorage.getStore()?.signal } = options;
  const deadline = options.deadline ?? Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error(`[browser-engine] 等待已取消: ${description}`);
    }
    const value = await condition();
    if (value) return value;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return undefined;
    await abortableDelay(Math.min(intervalMs, remaining), signal);
  }
}

export function remainingTime(deadline: number): number {
  assertNotAborted();
  return Math.max(0, deadline - Date.now());
}

export async function emitEvidence(record: Omit<EvidenceRecord, 'identity'>): Promise<EvidenceSinkResult | undefined> {
  const runtime = getRuntime();
  if (!runtime.onEvidence) return undefined;
  const result = await runtime.onEvidence({ ...record, identity: runtime.identity });
  return result && typeof result === 'object' ? result : undefined;
}

export async function emitRequiredEvidence(record: Omit<EvidenceRecord, 'identity'>): Promise<EvidenceSinkResult | undefined> {
  const runtime = getRuntime();
  if (!runtime.onEvidence) throw new Error(`[browser-engine] 請求產出 ${record.kind} 證據，但 runtime.onEvidence 未配置`);
  return emitEvidence(record);
}

export function resolveRegisteredExtension(name: string, exportName: string): string | undefined {
  const runtime = getRuntime();
  if (name !== 'custom-hooks' && name !== 'custom-input-handlers') return undefined;
  const entry = runtime.extensions?.[name];
  if (!entry || !entry.exports.includes(exportName)) return undefined;
  const resolved = path.resolve(entry.path);
  const root = path.resolve(runtime.root);
  assertInsideRoot(root, resolved, `extensions.${name}.path`);
  let realRoot: string;
  let realFile: string;
  try {
    realRoot = fs.realpathSync(root);
    realFile = fs.realpathSync(resolved);
  } catch {
    return undefined;
  }
  if (!isWithin(realRoot, realFile)) throw new Error(`[browser-engine] 擴充檔案經 symlink 離開 runtime.root: ${name}`);
  return realFile;
}
