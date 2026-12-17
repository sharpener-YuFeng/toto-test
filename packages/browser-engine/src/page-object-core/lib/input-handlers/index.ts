/**
 * 輸入處理統一入口
 * re-export fill-by-type / fill-form / fill-table / collection 的公開 API。
 * 原子 fill 函數（text/select/date/tree/radio/textarea/switch）不從此處導出。
 */
export { fillByType } from './fill-by-type';
export type { FillByTypeOptions } from './fill-by-type';
export { fillForm, setDefaultFieldHooks, resolveFieldHooks } from './fill-form';
export type { FillFormOptions, FieldHooks, FieldHookContext } from './fill-form';
export { fillTable, fillTableRow } from './fill-table';
export type { FillTableOptions, FillTableRowOptions, RowHooks, RowHookContext } from './fill-table';
export { setDefaultRowHooks, resolveRowHooks } from './fill-table';
export { fillCollectionItem, fillCollectionItems } from './collection';
export type {
  FillCollectionItemOptions,
  FillCollectionItemsOptions,
  CollectionItemAnchor,
  CollectionItemHooks,
  CollectionItemHookContext,
} from './collection';
export { ensureRowExpanded, getExpandContent, EXPAND_TRIGGER_SELECTOR, EXPANDED_ROW_CLASS } from './expand';
export { resolveScope, validateScopeChain } from './nested-scope';
export type { ScopeChainStep, ScopeStepInput, ResolveScopeOptions } from './nested-scope';
