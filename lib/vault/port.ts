import type {
  ContentLibraryState,
  HazardFollowUp,
  LoadLogsResult,
  TBMLog,
} from '../storage';
import type { SignatureEvidence, SignatureSource } from '../signatures';
export type SaveResult = { ok: true } | { ok: false; error: unknown };
export interface TBMStoragePort {
  loadLogs(): Promise<LoadLogsResult>;
  saveLogs(logs: TBMLog[]): Promise<SaveResult>;
  loadContentLibrary(): Promise<{
    state: ContentLibraryState;
    error?: string;
    blocked?: boolean;
  }>;
  saveContentLibrary(state: ContentLibraryState): Promise<SaveResult>;
  resetLogs(): Promise<SaveResult>;
  hydrateLog(log: TBMLog): Promise<TBMLog>;
  estimateStorageBytes(): number;
  flush(): Promise<void>;
  signatureSource?: (log: TBMLog) => Promise<SignatureSource>;
  signatureEvidence?: (recordId:string,refresh?:boolean) => Promise<SignatureEvidence|null>;
  acknowledgeDiscardedWrite?: () => void;
  saveConflictCopies?: (logs: TBMLog[]) => Promise<{ count: number }>;
  /** Follow-ups by record ID, then hazard ID; read after loadLogs. */
  loadFollowUps?: () => Record<string, Record<string, HazardFollowUp>>;
  saveFollowUp?: (
    logId: string,
    hazardId: string,
    followUp: HazardFollowUp,
  ) => Promise<SaveResult>;
  saveLibraryConflictCopy?: (
    state: ContentLibraryState,
  ) => Promise<{ count: number }>;
}
