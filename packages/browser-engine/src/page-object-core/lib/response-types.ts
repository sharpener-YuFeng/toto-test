/**
 * 網絡請求共用型別（response-hub 與 option-collector 共用，避免循環 import）
 *
 * 職責：定義「請求時間線/網絡日誌」與「異常請求」的資料結構。
 *  - RequestLogEntry：完整網絡請求日誌條目（response-hub 產生）
 *  - RequestErrorEntry：異常請求條目（HTTP 4xx/5xx 診斷 + success=false 業務失敗；response-hub 產生）
 *
 * 規範依據：page-object-core/DESIGN.md §11、skills/docs/skill-vs-salary-separation.md
 */

/** 完整網絡請求日誌條目（response-hub 產生） */
export interface RequestLogEntry {
  /** 響應到達時間（wall clock，毫秒） */
  ts: number;
  /** 請求發出時間（wall clock，毫秒；由 hub 的 page.on('request') 以 WeakMap<Request, ts> 精確取回） */
  requestTs?: number;
  url: string;
  method: string;
  status: number;
  account: string;
  pageName: string;
  /** 業務 slug（執行器注入 BIZ env；未注入時 'unspecified'） */
  biz?: string;
  /** 本次執行標記（ST_MARKER，區分 run；裸跑時無） */
  run?: string;
  /** 響應耗時（毫秒）= ts - requestTs */
  durationMs?: number;
  /** 響應 Content-Type */
  contentType?: string;
  /** 診斷用 requestId（request-id / x-toto-request-id 頭） */
  requestId?: string;
  /** POST body 摘要（postDataJSON，截斷） */
  postData?: unknown;
  /** 響應 body 摘要（JSON/文本，截斷） */
  responseBody?: unknown;
  /** 響應頭 x-toto-granted-permissions 解碼後的授權快照（features/roles → boolean） */
  grantedPermissions?: GrantedPermissions;
}

/** 異常請求條目（HTTP 4xx/5xx 診斷 或 success=false 業務失敗） */
export interface RequestErrorEntry {
  ts: number;
  url: string;
  method: string;
  status: number;
  account: string;
  pageName: string;
  /** 業務 slug（執行器注入 BIZ env；未注入時 'unspecified'） */
  biz?: string;
  /** 本次執行標記（ST_MARKER，區分 run；裸跑時無） */
  run?: string;
  /** 響應頭 x-toto-error-call-stack（base64 解碼後） */
  errorCallStack?: string;
  /** 響應頭 x-toto-error-message（base64 解碼後） */
  errorMessage?: string;
  /** 與診斷相關的原始響應頭（x-toto-* 前綴 + 含 request-id），供下次直接定位 */
  errorHeaders?: Record<string, string>;
  /** success=false 時的完整響應物件 */
  body?: unknown;
}

/** 授權快照（x-toto-granted-permissions 響應頭解碼結果） */
export interface GrantedPermissions {
  /** 特性權限：featureId → 是否授權 */
  features: Record<string, boolean>;
  /** 角色權限：roleId → 是否授權 */
  roles: Record<string, boolean>;
}
