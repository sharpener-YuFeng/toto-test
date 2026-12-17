import * as core from './page-object-core';

export { core };
export { withRuntime } from './shared/runtime';
export type {
  BrowserEngineRuntime,
  EvidenceRecord,
  EvidenceSink,
  EvidenceSinkResult,
  RegisteredExtension,
} from './shared/runtime';
export { fillTree } from './page-object-core/lib/input-handlers/tree';
export type { FillTreeOptions } from './page-object-core/lib/input-handlers/tree';
export { fillSelect } from './page-object-core/lib/input-handlers/select';
export type { FillSelectOptions } from './page-object-core/lib/input-handlers/select';
export { fillDate } from './page-object-core/lib/input-handlers/date';
export type { FillDateOptions } from './page-object-core/lib/input-handlers/date';
