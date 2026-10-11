'use client';

import { flushSync } from 'react-dom';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
  type SubmitEvent,
} from 'react';
import {
  LockKeyhole,
  ShieldCheck,
  LogOut,
  RefreshCw,
  Download,
  Upload,
  Users,
} from 'lucide-react';
import {
  InputOTP,
  InputOTPGroup,
  InputOTPSlot,
} from '@/components/ui/input-otp';
import TBMApp from './lazy-tbm-app';
import { AuthShell, LoginStatus } from './auth-shell';
import {
  api as requestApi,
  ApiError,
  bytesFromJSON,
  bytesToJSON,
  type Account,
} from '@/lib/vault/api';
import { VaultDB } from '@/lib/vault/idb';
import {
  createVault,
  rewrapVault,
  unlockVault,
  unlockDeviceKey,
  wrapDeviceKey,
  type DeviceEnvelope,
  type UnlockedVault,
  type VaultKeyBundle,
} from '@/lib/vault/crypto';
import {
  VaultRepository,
  readBackupBundle,
  type VaultStatus,
} from '@/lib/vault/repository';
import type { ContentLibraryState, TBMLog } from '@/lib/storage';
import type { Employee } from '@/lib/signatures';
import {fetchSignatureEvidence} from '@/lib/signature-evidence';
import {SignatureArchive} from './signature-archive';
import { EmployeeManager } from './employee-manager';
import { DomainMoveNotice } from './domain-move-notice';
import { movedAppOrigin, moveReadiness } from '@/lib/domain-move';

type Phase =
  | 'boot'
  | 'login'
  | 'otp'
  | 'pending'
  | 'locked'
  | 'ready'
  | 'backup'
  | 'retry';
type BundleResponse = {
  vaultId: string;
  bundle: unknown;
  version: number;
  managed?: boolean;
};
type ManagedAccess = BundleResponse & { recoveryCode: string };
type PendingSetup = { bundle: VaultKeyBundle; deviceEnvelope: DeviceEnvelope };
function sameBundle(left: VaultKeyBundle, right: VaultKeyBundle): boolean {
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, item]) => [key, canonical(item)]),
          )
        : value;
  return (
    JSON.stringify(canonical(bytesToJSON(left))) ===
    JSON.stringify(canonical(bytesToJSON(right)))
  );
}
const subscribeNever = () => () => {};
const EMPTY_STATUS: VaultStatus = {
  state: 'idle',
  pending: 0,
  message: '',
  bytes: 0,
};
const inputClass =
  'w-full rounded-xl border border-slate-300 bg-white px-3 py-3 text-base outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100';
const buttonClass =
  'inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-emerald-800 px-4 py-3 text-sm font-semibold text-white disabled:cursor-wait disabled:opacity-50';
const secondaryClass =
  'inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-700 disabled:opacity-50';
function CodeInput({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <InputOTP
      maxLength={6}
      value={value}
      onChange={onChange}
      pattern="^[0-9]*$"
      inputMode="numeric"
      autoComplete="one-time-code"
      aria-label="이메일 인증번호 6자리"
    >
      <InputOTPGroup>
        {Array.from({ length: 6 }, (_, index) => (
          <InputOTPSlot
            key={index}
            index={index}
            className="h-12 w-11 text-lg sm:w-12"
          />
        ))}
      </InputOTPGroup>
    </InputOTP>
  );
}
const UNREGISTERED_EMAIL_MESSAGE =
  '등록된 이메일이 아닙니다. 관리자에게 문의하세요.';

function safeMessage(error: unknown): string {
  if (error instanceof ApiError && error.code === 'EMAIL_NOT_REGISTERED')
    return UNREGISTERED_EMAIL_MESSAGE;
  if (error instanceof ApiError) return error.message;
  if (
    error instanceof Error &&
    /conflict|충돌|다른|저장되지 않은 입력/.test(error.message)
  )
    return error.message;
  return '처리하지 못했습니다. 입력 내용과 연결 상태를 확인해 주세요.';
}
function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export default function SecureTBMApp() {
  const [phase, setPhase] = useState<Phase>('boot');
  const [signaturesEnabled,setSignaturesEnabled]=useState(false);
  const [employeesOpen,setEmployeesOpen]=useState(false);
  const [employees,setEmployees]=useState<Employee[]>([]);
  const [employeeVersion,setEmployeeVersion]=useState(0);
  const [account, setAccount] = useState<Account | null>(null);
  useEffect(()=>{
    let alive=true;
    if(phase!=='ready'||account?.role!=='user'||!account.vaultId){
      void Promise.resolve().then(()=>{if(alive){setSignaturesEnabled(false);setEmployees([]);setEmployeesOpen(false);}});
      return()=>{alive=false;};
    }
    void requestApi<{enabled:boolean}>('/api/v1/signatures/config',undefined,'GET',account).then(async config=>{
      if(!alive)return;setSignaturesEnabled(config.enabled);if(!config.enabled){setEmployees([]);return;}
      const result=await requestApi<{employees:Employee[]}>('/api/v1/employees',undefined,'GET',account);
      if(alive)setEmployees(result.employees);
    }).catch(()=>undefined);
    return()=>{alive=false;};
  },[account,phase,employeeVersion]);
  const api = <T,>(path: string, body?: unknown, method?: string) =>
    requestApi<T>(path, body, method, account ?? undefined);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [organization, setOrganization] = useState('');
  const [mode, setMode] = useState<
    'login' | 'registration' | 'registration_status'
  >('login');
  const [requestId, setRequestId] = useState('');
  const [code, setCode] = useState('');
  const [resendAt, setResendAt] = useState(0);
  const [clock, setClock] = useState(() => Date.now());
  const [pendingStatus, setPendingStatus] = useState('pending_approval');
  const [error, setError] = useState('');
  const loginEmailError =
    phase === 'login' && mode === 'login' && error === UNREGISTERED_EMAIL_MESSAGE;
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const dirtyRef = useRef(false);
  const lockingRef = useRef(false);
  const sensitiveEpoch = useRef(0);
  const [privacyMask, setPrivacyMask] = useState(false);
  const [privacyPassword, setPrivacyPassword] = useState('');
  const [privacyError, setPrivacyError] = useState('');
  const privacyInputRef = useRef<HTMLInputElement>(null);
  const onUnsavedChange = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
  }, []);
  const [passphrase, setPassphrase] = useState('');
  const [passphraseConfirm, setPassphraseConfirm] = useState('');
  const [recoveryInput, setRecoveryInput] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [hasDevice, setHasDevice] = useState(false);
  const [managed, setManaged] = useState(false);
  const [privacyRequestId, setPrivacyRequestId] = useState('');
  const [privacyNeedsOtp, setPrivacyNeedsOtp] = useState(false);
  const [bundle, setBundle] = useState<VaultKeyBundle | null>(null);
  const [repository, setRepository] = useState<VaultRepository | null>(null);
  const [status, setStatus] = useState<VaultStatus>(EMPTY_STATUS);
  const [syncVersion, setSyncVersion] = useState(0);
  const [quota, setQuota] = useState<{
    usedBytes: number;
    limitBytes: number;
  } | null>(null);
  const [offline, setOffline] = useState(false);
  // The server render does not know the host; the client reads it after
  // hydration. The host never changes, so there is nothing to subscribe to.
  const movedTo = useSyncExternalStore(
    subscribeNever,
    () => movedAppOrigin(window.location.hostname),
    () => null,
  );
  const [viewVersion, setViewVersion] = useState(0);
  const [remoteVersion, setRemoteVersion] = useState(0);
  const [remoteState, setRemoteState] = useState<'loading' | 'ready' | 'error'>(
    'loading',
  );
  const startedRepository = useRef<VaultRepository | null>(null);
  const [localReadyRepository, setLocalReadyRepository] =
    useState<VaultRepository | null>(null);
  // Stable so the memoized editor does not re-render on every status update.
  const onEditorReady = useCallback(
    () => setLocalReadyRepository(repository),
    [repository],
  );
  const quotaFetchedAt = useRef(0);
  const refreshQuota = useCallback(() => {
    if (!account || offline) return;
    quotaFetchedAt.current = Date.now();
    void requestApi<{ quota?: { usedBytes: number; limitBytes: number } }>(
      '/api/v1/me',
      undefined,
      'GET',
      account,
    )
      .then((result) => setQuota(result.quota ?? null))
      .catch(() => undefined);
  }, [account, offline]);
  useEffect(() => {
    // Usage grows with each upload; check after sign-in and at most every
    // five minutes of syncing so the dashboard warning stays current.
    if (!repository || Date.now() - quotaFetchedAt.current < 5 * 60_000) return;
    refreshQuota();
  }, [repository, syncVersion, refreshQuota]);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [adminOpen, setAdminOpen] = useState(false);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [historyLogs, setHistoryLogs] = useState<TBMLog[]>([]);
  const [history, setHistory] = useState<
    Array<{ revisionId: string; log: TBMLog }>
  >([]);
  const [libraryCopies, setLibraryCopies] = useState<
    Array<{ recordId: string; state: ContentLibraryState }>
  >([]);
  const dbRef = useRef<VaultDB | null>(null);
  const repoRef = useRef<VaultRepository | null>(null);
  // The editor batches typing; lock and backup must write that queue first.
  const editorFlushRef = useRef<(() => Promise<boolean>) | null>(null);
  const backupFile = useRef<Blob | null>(null);
  const importRef = useRef<HTMLInputElement>(null);
  const standaloneBackupRef = useRef<HTMLInputElement>(null);
  const activityRef = useRef(0);

  const clearInputs = useCallback(() => {
    setCode('');
    setPassphrase('');
    setPassphraseConfirm('');
    setRecoveryInput('');
  }, []);
  const activateRepository = async (
    user: Account,
    keys: UnlockedVault,
    db: VaultDB,
    offlineOnly: boolean,
    epoch: number,
  ) => {
    if (epoch !== sensitiveEpoch.current || document.hidden)
      throw new Error('잠금 해제를 다시 시작해 주세요.');
    const repo = new VaultRepository(
      user.id,
      keys,
      db,
      (next) => {
        if (repoRef.current !== repo) return;
        setStatus(next);
        if (next.state === 'synced') setSyncVersion((value) => value + 1);
        if (next.state === 'synced' || next.state === 'conflict') {
          if (next.remoteChecked) setRemoteState('ready');
          setRemoteVersion(next.dataVersion ?? 0);
        } else if (next.state === 'error' || next.state === 'offline') {
          setRemoteState('error');
        } else if (next.state === 'syncing') {
          setRemoteState((current) =>
            current === 'ready' ? current : 'loading',
          );
        }
      },
      { offlineOnly },
    );
    repoRef.current?.dispose();
    repoRef.current = repo;
    startedRepository.current = null;
    setLocalReadyRepository(null);
    try {
      if (epoch !== sensitiveEpoch.current || document.hidden)
        throw new Error('잠금 해제를 다시 시작해 주세요.');
      dirtyRef.current = false;
      setRemoteVersion(0);
      setRemoteState(offlineOnly ? 'ready' : 'loading');
      setStatus(EMPTY_STATUS);
      setRepository(repo);
      setPhase('ready');
      setOffline(offlineOnly);
      clearInputs();
      // Unsynced ciphertext lives only in IndexedDB; ask the browser not to
      // evict it under storage pressure. Browsers may decline silently.
      void navigator.storage?.persist?.().catch(() => false);
    } catch (cause) {
      repo.dispose();
      if (repoRef.current === repo) repoRef.current = null;
      throw cause;
    }
  };
  const openManagedVault = async (
    user: Account,
    db: VaultDB,
    epoch: number,
  ) => {
    const access = await requestApi<ManagedAccess>(
      '/api/v1/vault/access',
      undefined,
      'GET',
      user,
    );
    const received = bytesFromJSON(access.bundle) as VaultKeyBundle;
    if (access.vaultId !== user.vaultId || received.vaultId !== user.vaultId)
      throw new Error('Vault identity changed');
    const keys = await unlockVault(received, access.recoveryCode);
    if (epoch !== sensitiveEpoch.current || dbRef.current !== db) return;
    // Persist ciphertext only. OTP/session verification is required to reopen.
    await db.setMetas({
      bundle: received,
      bundleVersion: access.version,
      managed: true,
      deviceEnvelope: null,
      pendingSetup: null,
    });
    if (epoch !== sensitiveEpoch.current || dbRef.current !== db) return;
    setBundle(received);
    setManaged(true);
    setHasDevice(false);
    await activateRepository(user, keys, db, false, epoch);
  };
  const saveManagedAccess = async (
    user: Account,
    initial: Awaited<ReturnType<typeof createVault>>,
    expectedVersion: number | null,
  ) => {
    try {
      await requestApi(
        '/api/v1/vault/access',
        {
          vaultId: user.vaultId,
          bundle: bytesToJSON(initial.bundle),
          recoveryCode: initial.recoveryCode,
          expectedVersion,
        },
        'PUT',
        user,
      );
    } catch (cause) {
      // Another device may have initialized/consolidated the same vault first.
      // The subsequent authenticated read opens the committed key, never a loser.
      if (!(cause instanceof ApiError && cause.status === 409)) throw cause;
    }
  };
  const prepareAccount = async (user: Account, offlineOnly = false) => {
    const epoch = sensitiveEpoch.current;
    setPhase('boot');
    setAccount(user);
    setOffline(offlineOnly);
    setManaged(false);
    setError('');
    setAdminOpen(false);
    setSessionsOpen(false);
    try {
      const db = await VaultDB.open(user.id);
      if (epoch !== sensitiveEpoch.current) {
        db.close();
        return;
      }
      dbRef.current?.close();
      dbRef.current = db;
      const pending = await db.meta<PendingSetup>('pendingSetup');
      let keyBundle =
        (await db.meta<VaultKeyBundle>('bundle')) ?? pending?.bundle;
      try {
        localStorage.setItem(
          'tbm-last-account-v1',
          JSON.stringify({ id: user.id }),
        );
      } catch {
        /* optional device preference */
      }
      if (!offlineOnly) {
        let remote: BundleResponse | undefined;
        try {
          remote = await requestApi<BundleResponse>(
            '/api/v1/vault/key-bundle',
            undefined,
            'GET',
            user,
          );
        } catch (cause) {
          if (!(cause instanceof ApiError && cause.status === 404)) throw cause;
        }
        if (remote?.managed) {
          await openManagedVault(user, db, epoch);
          return;
        }
        if (remote) {
          const received = bytesFromJSON(remote.bundle) as VaultKeyBundle;
          if (keyBundle && keyBundle.vaultId !== received.vaultId)
            throw new Error('Vault identity changed');
          if (pending && !sameBundle(pending.bundle, received))
            throw new ApiError(
              409,
              '다른 기기에서 만든 보관함과 충돌했습니다. 기존 복구코드가 필요합니다.',
            );
          keyBundle = received;
          const device =
            (await db.meta<DeviceEnvelope>('deviceEnvelope')) ??
            pending?.deviceEnvelope;
          await db.setMetas({
            bundle: received,
            bundleVersion: remote.version,
            ...(device ? { deviceEnvelope: device } : {}),
            pendingSetup: null,
          });
        } else if (keyBundle && !pending) {
          throw new Error('기존 보관함의 서버 사본을 확인할 수 없습니다.');
        } else if (!keyBundle) {
          if (!user.vaultId) throw new Error('Missing vault identity');
          await saveManagedAccess(user, await createVault(user.vaultId), null);
          await openManagedVault(user, db, epoch);
          return;
        }
      } else if (await db.meta<boolean>('managed')) {
        throw new ApiError(
          401,
          '이메일로 로그인하면 이 기기의 암호화 기록을 열 수 있습니다.',
        );
      }
      if (!keyBundle) throw new Error('Missing local vault');
      const device =
        (await db.meta<DeviceEnvelope>('deviceEnvelope')) ??
        pending?.deviceEnvelope;
      if (epoch !== sensitiveEpoch.current) return;
      setBundle(keyBundle);
      setHasDevice(Boolean(device));
      setUseRecovery(!device);
      setPhase('locked');
    } catch (cause) {
      if (epoch !== sensitiveEpoch.current) return;
      if (offlineOnly || (cause instanceof ApiError && cause.status === 401)) {
        setAccount(null);
        setPhase('login');
      } else setPhase('retry');
      throw cause;
    }
  };
  const onRestoreAccount = useEffectEvent((user: Account) =>
    prepareAccount(user),
  );
  useEffect(() => {
    let cancelled = false;
    try {
      const saved = JSON.parse(
        localStorage.getItem('tbm-last-account-v1') ?? 'null',
      ) as { id?: unknown } | null;
      if (typeof saved?.id === 'string')
        localStorage.setItem(
          'tbm-last-account-v1',
          JSON.stringify({ id: saved.id }),
        );
    } catch {
      /* optional local preference */
    }
    void requestApi<{ user: Account; quota?: { usedBytes: number; limitBytes: number } }>('/api/v1/me')
      .then(async (result) => {
        if (cancelled) return;
        setQuota(result.quota ?? null);
        await onRestoreAccount(result.user);
      })
      .catch((cause) => {
        if (!cancelled) {
          if (cause instanceof ApiError && cause.status === 401) {
            setAccount(null);
            setPhase('login');
          } else {
            setPhase('retry');
            setError(safeMessage(cause));
          }
        }
      });
    return () => {
      cancelled = true;
      sensitiveEpoch.current += 1;
      repoRef.current?.dispose();
      dbRef.current?.close();
    };
    // Authentication is deliberately checked once; later refreshes do not create new keys.
  }, []);
  useEffect(() => {
    activityRef.current = Date.now();
  }, []);
  useEffect(() => {
    // Tick only while a resend countdown runs: every tick re-renders this
    // component, including the record editor beneath it.
    if (resendAt <= Date.now()) return;
    const tick = () => {
      const now = Date.now();
      setClock(now);
      if (now >= resendAt) clearInterval(timer);
    };
    const timer = setInterval(tick, 1000);
    const first = setTimeout(tick, 0);
    return () => {
      clearInterval(timer);
      clearTimeout(first);
    };
  }, [resendAt]);
  useEffect(() => {
    if (!['locked', 'otp', 'backup'].includes(phase)) return;
    const hideSecrets = () => {
      sensitiveEpoch.current += 1;
      flushSync(() => {
        clearInputs();
      });
    };
    const visibility = () => {
      if (document.hidden) hideSecrets();
    };
    const touch = () => {
      activityRef.current = Date.now();
    };
    const timer = setInterval(() => {
      if (Date.now() - activityRef.current > 5 * 60 * 1000) hideSecrets();
    }, 30000);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pointerdown', touch);
    window.addEventListener('keydown', touch);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pointerdown', touch);
      window.removeEventListener('keydown', touch);
    };
  }, [phase, clearInputs]);

  const lock = async (preserveManagement = false) => {
    if (lockingRef.current) return;
    lockingRef.current = true;
    sensitiveEpoch.current += 1;
    // Hide the screen immediately. A failed local write must not destroy the
    // editor's only remaining copy; unlocking this shield requires the key again.
    flushSync(() => {
      setPrivacyMask(true);
      setPrivacyPassword('');
      setPrivacyError('');
      setPrivacyNeedsOtp(false);
      setPrivacyRequestId('');
    });
    const repo = repoRef.current;
    repo?.cancelSync();
    try {
      await editorFlushRef.current?.();
      if (repo) await repo.flush();
      if (dirtyRef.current || busyRef.current)
        throw new Error('Unsaved editor');
      repo?.dispose();
      repoRef.current = null;
      setRepository(null);
      startedRepository.current = null;
      setLocalReadyRepository(null);
      setHistory([]);
      setHistoryLogs([]);
      setLibraryCopies([]);
      clearInputs();
      setToolsOpen(false);
      if (!preserveManagement) {
        setAdminOpen(false);
        setSessionsOpen(false);
      }
      setPhase(account ? 'locked' : 'login');
      setPrivacyMask(false);
    } catch {
      setPrivacyError(
        '저장을 마치지 못해 화면을 잠갔습니다. 잠금을 해제한 뒤 저장을 재시도하거나 콘텐츠 편집을 마쳐 주세요.',
      );
    } finally {
      lockingRef.current = false;
    }
  };
  const resumePrivateEditor = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busyRef.current || lockingRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setPrivacyError('');
    const epoch = sensitiveEpoch.current;
    const expectedRepo = repoRef.current;
    try {
      let keys: UnlockedVault | null;
      if (managed && account) {
        if (privacyNeedsOtp) {
          const verified = await requestApi<{ user?: Account }>(
            '/api/v1/auth/otp/verify',
            {
              requestId: privacyRequestId,
              code: privacyPassword,
            },
          );
          if (
            verified.user?.id !== account.id ||
            verified.user.vaultId !== account.vaultId
          )
            throw new ApiError(
              403,
              '기존 사업장 계정으로 본인 확인이 필요합니다.',
            );
        }
        const access = await requestApi<ManagedAccess>(
          '/api/v1/vault/access',
          undefined,
          'GET',
          account,
        );
        keys = await unlockVault(
          bytesFromJSON(access.bundle) as VaultKeyBundle,
          access.recoveryCode,
        );
      } else {
        const pending = await dbRef.current?.meta<PendingSetup>('pendingSetup');
        const device =
          (await dbRef.current?.meta<DeviceEnvelope>('deviceEnvelope')) ??
          pending?.deviceEnvelope;
        keys = device
          ? await unlockDeviceKey(device, privacyPassword)
          : bundle
            ? await unlockVault(bundle, privacyPassword)
            : null;
      }
      if (!keys || keys.vaultId !== bundle?.vaultId)
        throw new Error('Wrong vault');
      if (
        epoch !== sensitiveEpoch.current ||
        document.hidden ||
        expectedRepo !== repoRef.current
      ) {
        setPrivacyPassword('');
        return;
      }
      setPrivacyPassword('');
      setPrivacyNeedsOtp(false);
      setPrivacyRequestId('');
      setPrivacyMask(false);
      activityRef.current = Date.now();
      setError(
        '입력 내용은 화면에 보존되어 있습니다. 저장을 재시도하거나 콘텐츠 편집을 마쳐 주세요.',
      );
    } catch (cause) {
      if (
        managed &&
        cause instanceof ApiError &&
        [401, 403].includes(cause.status)
      ) {
        setPrivacyNeedsOtp(true);
        setPrivacyRequestId('');
        setPrivacyPassword('');
      }
      setPrivacyError(
        managed
          ? safeMessage(cause)
          : hasDevice
            ? '기기 잠금 암호를 확인해 주세요.'
            : '복구코드를 확인해 주세요.',
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const ensureDurable = async () => {
    await editorFlushRef.current?.();
    await repoRef.current?.flush();
    if (dirtyRef.current)
      throw new Error(
        '저장되지 않은 입력이 있습니다. 기록 저장을 재시도하거나 콘텐츠 편집을 마친 뒤 다시 실행해 주세요.',
      );
  };
  const requestPrivacyOtp = () =>
    run(async () => {
      if (!account) return;
      try {
        const result = await requestApi<{
          requestId: string;
          resendAfter: number;
        }>('/api/v1/auth/otp/request', {
          email: account.email,
          purpose: 'login',
        });
        setPrivacyRequestId(result.requestId);
        setPrivacyPassword('');
        setResendAt(Date.now() + result.resendAfter * 1000);
        setPrivacyError('기존 사업장 이메일로 받은 인증번호를 입력하세요.');
      } catch (cause) {
        setPrivacyError(safeMessage(cause));
      }
    });
  // Email verification may require switching apps. Keep the management form's
  // request ID while disposing the separate record repository and its keys.
  const onAutomaticLock = useEffectEvent(() => {
    void lock(true);
  });
  const onAutomaticSyncError = useEffectEvent(async (cause: unknown) => {
    if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
      await lock();
      if (!repoRef.current) {
        setAccount(null);
        setPhase('login');
      }
      setError(
        '로그인이 만료되었거나 이용 권한이 변경되었습니다. 기기에 암호화 저장한 자료는 유지됩니다.',
      );
    }
  });
  useEffect(() => {
    const repo = repository;
    if (
      !repo ||
      localReadyRepository !== repo ||
      startedRepository.current === repo ||
      offline
    )
      return;
    startedRepository.current = repo;
    const epoch = sensitiveEpoch.current;
    void repo.sync().catch((cause) => {
      if (repoRef.current === repo && sensitiveEpoch.current === epoch)
        void onAutomaticSyncError(cause);
    });
  }, [repository, localReadyRepository, offline]);
  useEffect(() => {
    if (!repository) return;
    const touch = () => {
      activityRef.current = Date.now();
    };
    const visibility = () => {
      if (document.hidden && !managed) onAutomaticLock();
    };
    const tick = setInterval(() => {
      if (privacyMask) return;
      if (!managed && Date.now() - activityRef.current > 5 * 60 * 1000) {
        onAutomaticLock();
        return;
      }
      if (!offline && startedRepository.current === repository) {
        const epoch = sensitiveEpoch.current;
        void repository.sync().catch((cause) => {
          if (
            repoRef.current === repository &&
            sensitiveEpoch.current === epoch
          )
            void onAutomaticSyncError(cause);
        });
      }
    }, 30000);
    window.addEventListener('pointerdown', touch);
    window.addEventListener('keydown', touch);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      clearInterval(tick);
      window.removeEventListener('pointerdown', touch);
      window.removeEventListener('keydown', touch);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [repository, offline, privacyMask, managed]);
  const run = async (operation: () => Promise<void>) => {
    if (busyRef.current || lockingRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await operation();
    } catch (cause) {
      setError(safeMessage(cause));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const requestOtp = () =>
    run(async () => {
      const result = await requestApi<{
        requestId: string;
        expiresIn: number;
        resendAfter: number;
      }>('/api/v1/auth/otp/request', {
        email: email.trim(),
        purpose: mode,
        ...(mode === 'registration'
          ? {
              name: name.trim(),
              ...(organization.trim()
                ? { organization: organization.trim() }
                : {}),
            }
          : {}),
      });
      setRequestId(result.requestId);
      setCode('');
      setResendAt(Date.now() + result.resendAfter * 1000);
      setPhase('otp');
      setNotice(
        '이용 가능한 이메일이면 인증번호가 발송됩니다. 메일함과 스팸함을 확인해 주세요.',
      );
    });
  const verifyOtp = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void run(async () => {
      const result = await requestApi<{ status: string; user?: Account }>(
        '/api/v1/auth/otp/verify',
        { requestId, code },
      );
      setCode('');
      if (result.status === 'active' && result.user)
        await prepareAccount(result.user);
      else {
        setPendingStatus(result.status);
        setPhase('pending');
      }
    });
  };
  const unlock = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void run(async () => {
      const epoch = sensitiveEpoch.current;
      if (!account || !bundle || !dbRef.current)
        throw new Error('Missing vault');
      const db = dbRef.current;
      let keys: UnlockedVault;
      if (useRecovery || !hasDevice) {
        if (
          offline &&
          (passphrase.length < 12 || passphrase !== passphraseConfirm)
        ) {
          setError(
            '기기 잠금 암호는 12자 이상으로 두 칸에 같게 입력해 주세요.',
          );
          return;
        }
        try {
          keys = await unlockVault(bundle, recoveryInput);
        } catch {
          setError('복구코드가 맞지 않거나 키 묶음이 손상되었습니다.');
          return;
        }
        if (offline) {
          const device = await wrapDeviceKey(keys, passphrase);
          await db.setMeta('deviceEnvelope', device);
          setHasDevice(true);
        }
      } else {
        const pending = await db.meta<PendingSetup>('pendingSetup');
        const device =
          (await db.meta<DeviceEnvelope>('deviceEnvelope')) ??
          pending?.deviceEnvelope;
        if (!device) throw new Error('Missing device envelope');
        try {
          keys = await unlockDeviceKey(device, passphrase);
        } catch {
          setError(
            '기기 잠금 암호가 맞지 않거나 이 기기의 키가 손상되었습니다.',
          );
          return;
        }
      }
      if (
        keys.vaultId !== bundle.vaultId ||
        keys.keyGeneration !== bundle.keyGeneration
      )
        throw new Error('Device key mismatch');
      if (offline) await activateRepository(account, keys, db, true, epoch);
      else {
        await saveManagedAccess(
          account,
          await rewrapVault(keys),
          (await db.meta<number>('bundleVersion')) ?? null,
        );
        await openManagedVault(account, db, epoch);
        setNotice('이제 이메일 인증번호만으로 로그인할 수 있습니다.');
      }
    });
  };
  const openLocal = () =>
    run(async () => {
      const raw = localStorage.getItem('tbm-last-account-v1');
      if (!raw) {
        setError('이 기기에 등록된 암호화 보관함이 없습니다.');
        return;
      }
      const saved = JSON.parse(raw) as { id: string };
      if (typeof saved.id !== 'string')
        throw new Error('Invalid local preference');
      await prepareAccount(
        {
          id: saved.id,
          email: '이 기기의 보관함',
          role: 'user',
          status: 'offline',
        },
        true,
      );
    });
  const chooseBackup = (file?: File) => {
    if (!file) return;
    void run(async () => {
      const recoveryBundle = await readBackupBundle(file);
      backupFile.current = file;
      setBundle(recoveryBundle);
      setRecoveryInput('');
      setPhase('backup');
    });
  };
  const openBackup = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void run(async () => {
      const epoch = sensitiveEpoch.current;
      if (!bundle || !backupFile.current) throw new Error('Missing backup');
      const keys = await unlockVault(bundle, recoveryInput);
      const user: Account = {
        id: 'offline-' + bundle.vaultId,
        email: '독립 백업',
        role: 'user',
        status: 'offline',
      };
      const db = await VaultDB.open(user.id);
      dbRef.current?.close();
      dbRef.current = db;
      const repo = new VaultRepository(user.id, keys, db, setStatus, {
        offlineOnly: true,
      });
      try {
        await repo.importBackup(backupFile.current);
      } finally {
        repo.dispose();
      }
      await db.setMeta('bundle', bundle);
      backupFile.current = null;
      setAccount(user);
      setManaged(false);
      setHasDevice(false);
      setUseRecovery(true);
      await activateRepository(user, keys, db, true, epoch);
    });
  };
  const logout = () =>
    run(async () => {
      sensitiveEpoch.current += 1;
      if (repoRef.current)
        flushSync(() => {
          setPrivacyMask(true);
          setPrivacyPassword('');
          setPrivacyError('');
        });
      else {
        clearInputs();
        setPhase('boot');
      }
      try {
        await ensureDurable();
        if (!offline) await api('/api/v1/auth/logout', {});
        clearSessionState();
      } catch (cause) {
        if (repoRef.current)
          setPrivacyError(
            '로그아웃을 완료하지 못했습니다. 본인 확인 후 저장 상태를 확인하고 다시 시도해 주세요.',
          );
        else setPhase('login');
        throw cause;
      }
    });
  const clearSessionState = () => {
    sensitiveEpoch.current += 1;
    setQuota(null);
    quotaFetchedAt.current = 0;
    repoRef.current?.dispose();
    repoRef.current = null;
    setRepository(null);
    startedRepository.current = null;
    setLocalReadyRepository(null);
    dbRef.current?.close();
    dbRef.current = null;
    dirtyRef.current = false;
    clearInputs();
    setAccount(null);
    setManaged(false);
    setBundle(null);
    setHistory([]);
    setHistoryLogs([]);
    setLibraryCopies([]);
    setAdminOpen(false);
    setSessionsOpen(false);
    setPrivacyMask(false);
    setPhase('login');
  };
  const refresh = () =>
    run(async () => {
      if (!repository) return;
      await ensureDurable();
      await repository.sync();
      setViewVersion((v) => v + 1);
    });
  const exportBackup = () =>
    run(async () => {
      if (!repository || !bundle) return;
      await ensureDurable();
      const evidence=signaturesEnabled&&!offline ? await fetchSignatureEvidence(path=>api(path)) : undefined;
      downloadBlob(
        await repository.exportBackup(bundle,evidence?[evidence]:undefined),
        'TBM-암호화백업-' +
          new Date().toISOString().slice(0, 10) +
          '.tbmbackup',
      );
      setNotice(
        managed
          ? '암호화 백업을 저장했습니다. 같은 사업장 계정으로 로그인한 뒤 복원할 수 있습니다.'
          : '암호화 백업을 저장했습니다. 복구코드는 별도로 보관해 주세요.',
      );
    });
  const importIntoVault = (file?: File) => {
    if (!file || !repository) return;
    void run(async () => {
      await ensureDurable();
      await repository.importBackup(file);
      setViewVersion((v) => v + 1);
      setNotice('백업을 검증하고 기기에 복원했습니다.');
    });
  };
  const retryConflicts = () =>
    run(async () => {
      if (!repository) return;
      await ensureDurable();
      const count = await repository.resolveConflicts();
      await repository.sync();
      setViewVersion((v) => v + 1);
      setNotice('충돌한 내 변경 ' + count + '건을 별도 기록으로 보관했습니다.');
    });
  const loadHistory = (id: string) =>
    run(async () => {
      if (repository) setHistory(await repository.history(id));
    });
  const restoreHistory = (log: TBMLog) =>
    run(async () => {
      if (!repository) return;
      await ensureDurable();
      const copy = {
        ...log,
        id: crypto.randomUUID(),
        status: 'draft' as const,
        completedAt: undefined,
        revision: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const result = await repository.saveLogs([
        copy,
        ...(await repository.loadLogs()),
      ]);
      if (!result.ok) throw result.error;
      setViewVersion((v) => v + 1);
      setNotice('과거 버전을 새 초안으로 복원했습니다.');
    });
  const remaining = Math.max(0, Math.ceil((resendAt - clock) / 1000));
  const showAuthPage = !adminOpen && !sessionsOpen && phase !== 'ready';
  return (
    <div
      className={
        showAuthPage ? 'auth-page' : 'min-h-dvh bg-slate-100 text-slate-900'
      }
    >
      <header
        className={
          showAuthPage
            ? 'auth-header'
            : 'border-b border-slate-200 bg-white px-4 py-3'
        }
      >
        <div
          className={
            showAuthPage
              ? 'auth-header-inner'
              : 'mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3'
          }
        >
          <div
            className={showAuthPage ? 'auth-brand' : 'flex items-center gap-2'}
          >
            <ShieldCheck className="text-emerald-800" size={24} />
            <strong>TBM 안전기록</strong>
          </div>
          {account && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="mr-1 text-sm text-slate-600">
                {account.email}
                {offline ? ' · 기기 자료' : ''}
              </span>
              {account.role === 'admin' && !offline && (
                <button
                  className={secondaryClass}
                  onClick={() => {
                    setSessionsOpen(false);
                    setAdminOpen((v) => !v);
                  }}
                >
                  <Users size={16} />
                  사업장 계정 관리
                </button>
              )}
              {!offline && (
                <button
                  className={secondaryClass}
                  onClick={() => {
                    setAdminOpen(false);
                    setSessionsOpen((v) => !v);
                  }}
                >
                  로그인 기기
                </button>
              )}
              {phase === 'ready' && !managed && (
                <button className={secondaryClass} onClick={() => void lock()}>
                  <LockKeyhole size={16} />
                  잠금
                </button>
              )}
              <button
                className={secondaryClass}
                disabled={busy}
                onClick={() => void logout()}
              >
                <LogOut size={16} />
                로그아웃
              </button>
            </div>
          )}
        </div>
      </header>
      {movedTo && (
        <DomainMoveNotice
          target={movedTo}
          readiness={moveReadiness({
            signedIn: phase === 'ready' && Boolean(account),
            offlineVault: offline,
            status,
          })}
          pending={status.pending}
        />
      )}
      {(error || notice) && !loginEmailError && (
        <div
          className={
            'mx-auto max-w-6xl px-4 py-3 text-sm ' +
            (error ? 'text-red-800' : 'text-emerald-900')
          }
          role={error ? 'alert' : 'status'}
        >
          {error || notice}
        </div>
      )}
      {adminOpen && account && account.role === 'admin' && (
        <AdminPanel account={account} onClose={() => setAdminOpen(false)} />
      )}
      {sessionsOpen && account && (
        <SessionsPanel
          account={account}
          beforeCurrentRevoke={ensureDurable}
          onCurrentRevoked={clearSessionState}
          onClose={() => setSessionsOpen(false)}
        />
      )}
      {phase === 'ready' && repository && (
        <div hidden={adminOpen || sessionsOpen || privacyMask}>
          <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 px-4 py-3">
            <output className="block text-sm">
              <span
                className={
                  status.state === 'error' || status.state === 'conflict'
                    ? 'text-amber-800'
                    : 'text-slate-600'
                }
              >
                {offline
                  ? '오프라인 보관함 · 서버 전송 없음'
                  : status.message || '암호화 저장 준비됨'}
              </span>
              {status.pending > 0 && (
                <span> · 동기화 대기 {status.pending}건</span>
              )}
            </output>
            <div className="flex flex-wrap gap-2">
              {signaturesEnabled&&!offline&&<button className={secondaryClass} onClick={()=>setEmployeesOpen(value=>!value)}>직원 관리</button>}
              {!offline && (
                <button
                  className={secondaryClass}
                  disabled={busy}
                  onClick={() => void refresh()}
                >
                  <RefreshCw size={15} />
                  동기화·새로 불러오기
                </button>
              )}
              <button
                className={secondaryClass}
                onClick={() => setToolsOpen((v) => !v)}
              >
                백업·기록 이력
              </button>
            </div>
          </div>
          {employeesOpen&&signaturesEnabled&&account&&!offline&&<EmployeeManager key={account.id} account={account} onChange={()=>setEmployeeVersion(value=>value+1)}/>}
          {toolsOpen && <SignatureArchive key={String(viewVersion)} repository={repository}/>}
          {toolsOpen && (
            <section className="mx-auto mb-4 max-w-6xl space-y-4 rounded-2xl border border-slate-200 bg-white p-5">
              <div className="flex flex-wrap gap-2">
                <button
                  className={secondaryClass}
                  disabled={busy}
                  onClick={() => void exportBackup()}
                >
                  <Download size={16} />
                  암호화 백업 저장
                </button>
                <button
                  className={secondaryClass}
                  disabled={busy}
                  onClick={() => importRef.current?.click()}
                >
                  <Upload size={16} />
                  백업 가져오기
                </button>
                <button
                  className={secondaryClass}
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      if (
                        !confirm(
                          '이 브라우저의 이전 TBM 자료를 현재 사용자 보관함으로 암호화 이전할까요? 기존 원본은 그대로 보존됩니다.',
                        )
                      )
                        return;
                      await ensureDurable();
                      const result = await repository.importLegacy();
                      setViewVersion((v) => v + 1);
                      setNotice(
                        '기존 기록 ' +
                          result.logs +
                          '건을 암호화 이전했습니다. 이전 평문 원본은 보존되어 있습니다.',
                      );
                    })
                  }
                >
                  기존 브라우저 자료 이전
                </button>
                <button
                  className={secondaryClass}
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await ensureDurable();
                      setHistoryLogs(await repository.loadLogs());
                      setViewVersion((v) => v + 1);
                    })
                  }
                >
                  기록 이력 조회
                </button>
                <button
                  className={secondaryClass}
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await ensureDurable();
                      const copies =
                        await repository.listLibraryConflictCopies();
                      setLibraryCopies(copies);
                      if (!copies.length)
                        setNotice('별도로 보존한 콘텐츠 충돌 사본이 없습니다.');
                    })
                  }
                >
                  콘텐츠 충돌 사본
                </button>
                {status.state === 'conflict' && (
                  <button
                    className={secondaryClass}
                    disabled={busy}
                    onClick={() => void retryConflicts()}
                  >
                    내 변경을 별도 기록으로 보존하고 동기화
                  </button>
                )}
              </div>
              <input
                ref={importRef}
                className="hidden"
                type="file"
                accept=".tbmbackup"
                onChange={(event) => {
                  importIntoVault(event.target.files?.[0]);
                  event.target.value = '';
                }}
              />
              <p className="text-sm text-slate-600">
                백업에는 암호화된 기록과 키 묶음만 포함됩니다. 복구코드가 없으면
                백업도 열 수 없습니다. 복구코드를 백업 파일과 별도로 보관하세요.
              </p>
              {libraryCopies.map((copy, index) => (
                <article
                  key={copy.recordId}
                  className="rounded-xl border border-amber-200 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-semibold">
                      콘텐츠 사본 {index + 1}
                    </span>
                    <button
                      className={secondaryClass}
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          if (
                            !confirm(
                              '이 사본을 현재 콘텐츠 라이브러리로 복원할까요? 기록에 이미 포함된 콘텐츠는 바뀌지 않습니다.',
                            )
                          )
                            return;
                          await ensureDurable();
                          await repository.loadContentLibrary();
                          const result = await repository.saveContentLibrary(
                            copy.state,
                          );
                          if (!result.ok) throw result.error;
                          setViewVersion((v) => v + 1);
                          setNotice('콘텐츠 사본을 새 버전으로 복원했습니다.');
                        })
                      }
                    >
                      현재 콘텐츠로 복원
                    </button>
                  </div>
                  <details className="mt-2 text-sm">
                    <summary>사본 내용 확인</summary>
                    <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-all bg-slate-50 p-3">
                      {JSON.stringify(copy.state, null, 2)}
                    </pre>
                  </details>
                </article>
              ))}
              {historyLogs.length > 0 && (
                <label className="block text-sm">
                  이력을 볼 기록
                  <select
                    className={inputClass + ' mt-2'}
                    defaultValue=""
                    onChange={(event) => void loadHistory(event.target.value)}
                  >
                    <option value="" disabled>
                      기록 선택
                    </option>
                    {historyLogs.map((log) => (
                      <option key={log.id} value={log.id}>
                        {log.date} · {log.site || '현장 미입력'} · {log.work}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {history.map((item) => (
                <article
                  key={item.revisionId}
                  className="rounded-xl border border-slate-200 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      {item.log.date} ·{' '}
                      {item.log.status === 'completed' ? '완료' : '초안'} · 버전{' '}
                      {item.log.revision}
                    </span>
                    <button
                      className={secondaryClass}
                      disabled={busy}
                      onClick={() => void restoreHistory(item.log)}
                    >
                      새 초안으로 복원
                    </button>
                  </div>
                  <details className="mt-2 text-sm">
                    <summary>당시 기록 내용</summary>
                    <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-all bg-slate-50 p-3">
                      {JSON.stringify(
                        item.log,
                        (key, value) => (key === 'dataUrl' ? undefined : value),
                        2,
                      )}
                    </pre>
                  </details>
                </article>
              ))}
            </section>
          )}
          <div inert={busy || privacyMask}>
            <TBMApp
              key={viewVersion}
              storage={repository}
              companyName={account?.workplaceName}
              signatureAccount={signaturesEnabled&&!offline&&account?account:undefined}
              employees={employees}
              onUnsavedChange={onUnsavedChange}
              flushRef={editorFlushRef}
              onReady={onEditorReady}
              quota={quota}
              onRefreshQuota={refreshQuota}
              syncVersion={syncVersion}
              remoteVersion={remoteVersion}
              remoteState={remoteState}
            />
          </div>
        </div>
      )}
      {showAuthPage && (
        <AuthShell>
          <section className="auth-form">
            {phase === 'boot' && <LoginStatus />}
            {phase === 'retry' && (
              <div className="space-y-5">
                <h1 className="text-2xl font-bold">기록을 다시 열어 주세요</h1>
                <p className="text-sm leading-6 text-slate-600">
                  연결 상태와 로그인 정보를 확인한 뒤 계속합니다.
                </p>
                <button
                  className={buttonClass}
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const result = await requestApi<{ user: Account }>(
                        '/api/v1/me',
                      );
                      await prepareAccount(result.user);
                    })
                  }
                >
                  다시 시도
                </button>
              </div>
            )}
            {phase === 'login' && (
              <form
                className="space-y-5"
                onSubmit={(event) => {
                  event.preventDefault();
                  void requestOtp();
                }}
              >
                <div>
                  <h1 className="text-2xl font-bold">
                    {mode === 'registration'
                      ? '사업장 계정 등록 요청'
                      : mode === 'registration_status'
                        ? '신청 상태 확인'
                        : '이메일로 로그인'}
                  </h1>
                  <p className="mt-2 text-sm leading-6 text-slate-600">
                    {mode === 'registration'
                      ? '사업장 공용 이메일을 확인한 뒤 운영 관리자에게 이용 승인을 요청합니다.'
                      : '사업장 공용 이메일로 받은 인증번호를 입력하세요.'}
                  </p>
                </div>
                <label className="block text-sm font-medium">
                  이메일
                  <input
                    className={inputClass + ' mt-2'}
                    type="email"
                    value={email}
                    onChange={(event) => {
                      setEmail(event.target.value);
                      setError('');
                    }}
                    aria-invalid={loginEmailError || undefined}
                    aria-describedby={loginEmailError ? 'login-email-error' : undefined}
                    autoComplete="email"
                    required
                    maxLength={254}
                  />
                </label>
                {loginEmailError && (
                  <p id="login-email-error" role="alert" className="text-sm text-red-800">
                    {UNREGISTERED_EMAIL_MESSAGE}
                  </p>
                )}
                {mode === 'registration' && (
                  <>
                    <label className="block text-sm font-medium">
                      이름
                      <input
                        className={inputClass + ' mt-2'}
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                        maxLength={100}
                        required
                      />
                    </label>
                    <label className="block text-sm font-medium">
                      사업장명
                      <input
                        className={inputClass + ' mt-2'}
                        value={organization}
                        onChange={(event) =>
                          setOrganization(event.target.value)
                        }
                        maxLength={160}
                        required
                      />
                    </label>
                  </>
                )}
                <button
                  className={buttonClass + ' w-full'}
                  disabled={busy}
                  type="submit"
                >
                  {busy ? '요청 중…' : '인증번호 받기'}
                </button>
                <div className="flex flex-wrap gap-4 text-sm">
                  <button
                    type="button"
                    className="underline"
                    onClick={() => {
                      setMode(
                        mode === 'registration' ? 'login' : 'registration',
                      );
                      setError('');
                    }}
                  >
                    {mode === 'registration'
                      ? '로그인'
                      : '사업장 계정 등록 요청'}
                  </button>
                  <button
                    type="button"
                    className="underline"
                    onClick={() => {
                      setMode('registration_status');
                      setError('');
                    }}
                  >
                    승인 상태 확인
                  </button>
                </div>
              </form>
            )}
            {phase === 'otp' && (
              <form className="space-y-5" onSubmit={verifyOtp}>
                <h1 className="text-2xl font-bold">인증번호 입력</h1>
                <p className="break-all text-sm text-slate-600">{email}</p>
                <CodeInput value={code} onChange={setCode} />
                <p className="text-sm text-slate-600">
                  발급 후 5분 동안 사용할 수 있습니다. 재발송하면 이전 번호는
                  사용할 수 없습니다.
                </p>
                <button
                  className={buttonClass + ' w-full'}
                  disabled={busy || code.length !== 6}
                  type="submit"
                >
                  {busy ? '확인 중…' : '확인'}
                </button>
                <div className="flex justify-between">
                  <button
                    className="min-h-11 text-sm underline"
                    type="button"
                    onClick={() => {
                      setCode('');
                      setPhase('login');
                    }}
                  >
                    이메일 다시 입력
                  </button>
                  <button
                    className="min-h-11 text-sm underline disabled:text-slate-400"
                    type="button"
                    disabled={busy || remaining > 0}
                    onClick={() => void requestOtp()}
                  >
                    {remaining ? remaining + '초 후 재발송' : '인증번호 재발송'}
                  </button>
                </div>
              </form>
            )}
            {phase === 'pending' && (
              <div className="space-y-5">
                <h1 className="text-2xl font-bold">
                  {pendingStatus === 'active' || pendingStatus === 'approved'
                    ? '등록이 승인되었습니다'
                    : pendingStatus === 'rejected'
                      ? '등록 요청이 승인되지 않았습니다'
                      : '관리자 승인 대기 중'}
                </h1>
                <p className="text-sm leading-6 text-slate-600">
                  이메일 확인을 마쳤습니다. 관리자가 등록을 승인하면 해당
                  이메일로 로그인할 수 있습니다.
                </p>
                <button
                  className={buttonClass}
                  onClick={() => {
                    setPhase('login');
                    setMode('login');
                  }}
                >
                  로그인 화면으로
                </button>
              </div>
            )}
            {phase === 'locked' && (
              <form className="space-y-5" onSubmit={unlock}>
                <div>
                  <LockKeyhole className="mb-3 text-emerald-800" />
                  <h1 className="text-2xl font-bold">
                    {offline ? '보관함 잠금 해제' : '기존 기록 한 번 확인'}
                  </h1>
                  <p className="mt-2 text-sm leading-6 text-slate-600">
                    {offline
                      ? '기존 복구코드 또는 기기 잠금 암호로 기록을 여세요.'
                      : '기존 잠금 암호 또는 복구코드를 한 번 입력하면 전환을 마칩니다. 이후에는 이메일 인증번호만 사용합니다.'}
                  </p>
                </div>
                {(useRecovery || !hasDevice) && (
                  <>
                    <label className="block text-sm">
                      복구코드
                      <textarea
                        className={inputClass + ' mt-2 font-mono'}
                        autoComplete="off"
                        spellCheck={false}
                        value={recoveryInput}
                        onChange={(event) =>
                          setRecoveryInput(event.target.value)
                        }
                        required
                      />
                    </label>
                    {offline && (
                      <DevicePassword
                        value={passphrase}
                        confirm={passphraseConfirm}
                        setValue={setPassphrase}
                        setConfirm={setPassphraseConfirm}
                      />
                    )}
                  </>
                )}
                {!useRecovery && hasDevice && (
                  <label className="block text-sm">
                    기기 잠금 암호
                    <input
                      className={inputClass + ' mt-2'}
                      type="password"
                      autoComplete="current-password"
                      value={passphrase}
                      onChange={(event) => setPassphrase(event.target.value)}
                      required
                    />
                  </label>
                )}
                <button
                  className={buttonClass + ' w-full'}
                  type="submit"
                  disabled={busy}
                >
                  {busy
                    ? '기록을 여는 중…'
                    : offline
                      ? '보관함 열기'
                      : 'OTP 로그인으로 전환'}
                </button>
                {hasDevice && (
                  <button
                    className="min-h-11 text-sm underline"
                    type="button"
                    onClick={() => {
                      setUseRecovery((v) => !v);
                      clearInputs();
                    }}
                  >
                    {useRecovery
                      ? '기기 잠금 암호 사용'
                      : '복구코드로 다시 설정'}
                  </button>
                )}
              </form>
            )}
            {phase === 'backup' && (
              <form className="space-y-5" onSubmit={openBackup}>
                <h1 className="text-2xl font-bold">독립 백업 열기</h1>
                <p className="text-sm leading-6 text-slate-600">
                  계정 서버 연결 없이 이 기기에서만 복원합니다. 백업 파일에
                  대응하는 복구코드를 입력하세요.
                </p>
                <textarea
                  className={inputClass + ' font-mono'}
                  value={recoveryInput}
                  onChange={(event) => setRecoveryInput(event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  required
                />
                <button className={buttonClass + ' w-full'} disabled={busy}>
                  {busy ? '백업을 검증하는 중…' : '백업 열기'}
                </button>
              </form>
            )}
          </section>
          {phase === 'login' && (
            <details className="auth-recovery-links">
              <summary className="cursor-pointer py-3">
                이전 버전 자료 복구
              </summary>
              <button
                className="min-h-11 underline"
                disabled={busy}
                onClick={() => void openLocal()}
              >
                이 기기에 저장된 기록 열기
              </button>
              <button
                type="button"
                className="min-h-11 py-3 underline"
                disabled={busy}
                onClick={() => standaloneBackupRef.current?.click()}
              >
                암호화 백업 열기
              </button>
              <input
                ref={standaloneBackupRef}
                className="hidden"
                type="file"
                accept=".tbmbackup"
                onChange={(event) => {
                  chooseBackup(event.target.files?.[0]);
                  event.target.value = '';
                }}
              />
            </details>
          )}
        </AuthShell>
      )}
      <Dialog open={privacyMask} onOpenChange={() => {}}>
        <DialogContent
          showCloseButton={false}
          initialFocus={privacyInputRef}
          className="inset-0 left-0 top-0 z-[10000] h-dvh w-screen max-w-none translate-x-0 translate-y-0 place-content-center rounded-none bg-slate-100 p-6 ring-0 sm:max-w-none"
        >
          <form
            className="w-full max-w-md space-y-5 rounded-2xl bg-white p-6 shadow-sm"
            onSubmit={(event) => void resumePrivateEditor(event)}
          >
            <LockKeyhole className="text-emerald-800" />
            <DialogTitle className="text-2xl font-bold">
              화면이 잠겼습니다
            </DialogTitle>
            <DialogDescription>
              저장 중이거나 아직 저장하지 않은 입력이 남아 있습니다. 본인 확인을
              마친 뒤 이어서 저장할 수 있습니다.
            </DialogDescription>
            {managed && privacyNeedsOtp && (
              <>
                <p className="break-all text-sm">{account?.email}</p>
                <button
                  type="button"
                  className={secondaryClass}
                  disabled={
                    busy || (Boolean(privacyRequestId) && remaining > 0)
                  }
                  onClick={() => void requestPrivacyOtp()}
                >
                  {privacyRequestId && remaining > 0
                    ? remaining + '초 후 재발송'
                    : '본인 확인 인증번호 받기'}
                </button>
              </>
            )}
            {(!managed || (privacyNeedsOtp && privacyRequestId)) && (
              <label className="block text-sm">
                {managed
                  ? '이메일 인증번호'
                  : hasDevice
                    ? '기기 잠금 암호'
                    : '복구코드'}
                <input
                  ref={privacyInputRef}
                  className={inputClass + ' mt-2'}
                  type={managed ? 'text' : 'password'}
                  autoComplete={managed ? 'one-time-code' : 'off'}
                  inputMode={managed ? 'numeric' : undefined}
                  value={privacyPassword}
                  onChange={(event) => setPrivacyPassword(event.target.value)}
                  required
                  maxLength={managed ? 6 : 256}
                />
              </label>
            )}
            {privacyError && (
              <p role="alert" className="text-sm text-red-800">
                {privacyError}
              </p>
            )}
            <button
              className={buttonClass + ' w-full'}
              disabled={
                busy ||
                (managed &&
                  privacyNeedsOtp &&
                  (!privacyRequestId || privacyPassword.length !== 6))
              }
            >
              본인 확인하고 저장 계속
            </button>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
function DevicePassword(props: {
  value: string;
  confirm: string;
  setValue: (value: string) => void;
  setConfirm: (value: string) => void;
}) {
  return (
    <>
      <label className="block text-sm font-medium">
        이 기기의 잠금 암호
        <input
          className={inputClass + ' mt-2'}
          type="password"
          minLength={12}
          maxLength={256}
          autoComplete="new-password"
          value={props.value}
          onChange={(event) => props.setValue(event.target.value)}
          required
        />
        <span className="mt-1 block text-sm font-normal text-slate-500">
          12자 이상. 로그인용 비밀번호가 아니며 서버로 전송되지 않습니다.
        </span>
      </label>
      <label className="block text-sm font-medium">
        기기 잠금 암호 확인
        <input
          className={inputClass + ' mt-2'}
          type="password"
          minLength={12}
          maxLength={256}
          autoComplete="new-password"
          value={props.confirm}
          onChange={(event) => props.setConfirm(event.target.value)}
          required
        />
      </label>
    </>
  );
}
type Registration = {
  id: string;
  email: string;
  name?: string;
  organization?: string;
  workplaceId?: string;
  status: string;
  createdAt: string;
  version: number;
};
type Workplace = { id: string; name: string; email?: string };
function AdminPanel({
  account,
  onClose,
}: {
  account: Account;
  onClose: () => void;
}) {
  const api = <T,>(path: string, body?: unknown, method?: string) =>
    requestApi<T>(path, body, method, account);
  const [requests, setRequests] = useState<Registration[]>([]);
  const [users, setUsers] = useState<Account[]>([]);
  const [workplaces, setWorkplaces] = useState<Workplace[]>([]);
  const [workplaceName, setWorkplaceName] = useState('');
  const [workplaceEmail, setWorkplaceEmail] = useState('');
  const [assignments, setAssignments] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [requestId, setRequestId] = useState('');
  const [code, setCode] = useState('');
  const [reauthenticated, setReauthenticated] = useState(false);
  const load = async () => {
    const [pending, active, sites] = await Promise.all([
      api<{ requests: Registration[] }>('/api/v1/admin/registration-requests'),
      api<{ users: Account[] }>('/api/v1/admin/users'),
      api<{ workplaces: Workplace[] }>('/api/v1/admin/workplaces'),
    ]);
    setRequests(pending.requests);
    setUsers(active.users);
    setWorkplaces(sites.workplaces);
  };
  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (cause) {
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
        setReauthenticated(false);
        setUsers([]);
        setRequests([]);
        setWorkplaces([]);
      }
      setError(safeMessage(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="mx-auto max-w-5xl space-y-6 p-4 py-8">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">사업장 계정 관리</h1>
        <button className={secondaryClass} onClick={onClose}>
          닫기
        </button>
      </div>
      <p className="text-sm text-slate-600">
        사업장 공용 계정의 서비스 이용을 승인·정지합니다. 기록 내용과 복구코드는
        관리자에게 제공되지 않습니다. 사업장마다 하나의 공용 계정과 보관함을
        사용합니다.
      </p>
      {error && (
        <p
          className="rounded-xl bg-red-50 p-3 text-sm text-red-800"
          role="alert"
        >
          {error}
        </p>
      )}
      <div className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm">
            {reauthenticated
              ? '관리 작업을 위한 이메일 확인을 완료했습니다.'
              : '계정 목록 조회와 승인·정지 전에 관리자 이메일을 다시 확인합니다.'}
          </span>
          <button
            className={secondaryClass}
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const r = await api<{ requestId: string }>(
                  '/api/v1/auth/otp/request',
                  { email: account.email, purpose: 'admin_reauth' },
                );
                setRequestId(r.requestId);
                setCode('');
              })
            }
          >
            관리자 인증번호 받기
          </button>
        </div>
        {requestId && (
          <form
            className="flex flex-wrap items-center gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void run(async () => {
                await api('/api/v1/auth/otp/verify', { requestId, code });
                await load();
                setReauthenticated(true);
                setRequestId('');
                setCode('');
              });
            }}
          >
            <CodeInput value={code} onChange={setCode} />
            <button
              className={buttonClass}
              disabled={busy || code.length !== 6}
            >
              확인
            </button>
          </form>
        )}
      </div>
      {reauthenticated && (
        <>
          <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5">
            <h2 className="text-lg font-bold">사업장 관리</h2>
            {account.role === 'admin' && (
              <form
                className="flex flex-wrap items-end gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void run(async () => {
                    await api('/api/v1/admin/workplaces', {
                      name: workplaceName.trim(),
                      ...(workplaceEmail.trim() ? { email: workplaceEmail.trim() } : {}),
                    });
                    setWorkplaceName('');
                    setWorkplaceEmail('');
                    await load();
                  });
                }}
              >
                <label className="min-w-0 flex-1 text-sm font-medium">
                  사업장명
                  <input
                    aria-label="새 사업장 이름"
                    className={inputClass + ' mt-1'}
                    value={workplaceName}
                    onChange={(event) => setWorkplaceName(event.target.value)}
                    maxLength={160}
                    required
                  />
                </label>
                <label className="min-w-0 flex-1 text-sm font-medium">
                  공용 계정 이메일 (선택)
                  <input
                    aria-label="새 사업장 이메일"
                    className={inputClass + ' mt-1'}
                    type="email"
                    autoComplete="email"
                    placeholder="workplace@example.com"
                    value={workplaceEmail}
                    onChange={(event) => setWorkplaceEmail(event.target.value)}
                    maxLength={254}
                  />
                </label>
                <button className={buttonClass} disabled={busy}>
                  사업장 만들기
                </button>
              </form>
            )}
            <p className="text-sm text-slate-600">
              이메일을 입력하면 사업장과 로그인용 공용 계정이 함께 생성됩니다.
              해당 이메일로 인증번호를 받아 바로 로그인할 수 있습니다.
              이메일을 비워 두면 사업장만 생성됩니다.
            </p>
            {workplaces.map((site) => (
              <div key={site.id} className="border-t border-slate-100 pt-3">
                <strong>{site.name}</strong>
                {site.email && (
                  <p className="mt-1 break-all text-sm text-slate-600">{site.email}</p>
                )}
              </div>
            ))}
          </div>
          <div className="rounded-2xl border border-slate-200 bg-white p-5">
            <h2 className="mb-4 text-lg font-bold">등록 요청</h2>
            {requests.filter((r) => r.status === 'pending_approval').length ===
              0 && (
              <p className="text-sm text-slate-500">
                대기 중인 요청이 없습니다.
              </p>
            )}
            {requests
              .filter((r) => r.status === 'pending_approval')
              .map((item) => (
                <article
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 py-4 last:border-0"
                >
                  <div>
                    <p className="break-all font-semibold">{item.email}</p>
                    <p className="text-sm text-slate-600">
                      {item.name}{' '}
                      {item.organization ? '· ' + item.organization : ''}
                      {' · ' +
                        (workplaces.find((site) => site.id === item.workplaceId)
                          ?.name ?? '승인 시 사업장 생성')}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {!item.workplaceId && (
                      <select
                        aria-label={item.email + ' 신청 사업장 지정'}
                        className={secondaryClass}
                        value={assignments[item.id] ?? ''}
                        disabled={busy}
                        onChange={(event) =>
                          setAssignments((previous) => ({
                            ...previous,
                            [item.id]: event.target.value,
                          }))
                        }
                      >
                        <option value="">신청한 사업장으로 새로 등록</option>
                        {workplaces.map((site) => (
                          <option key={site.id} value={site.id}>
                            {site.name}
                          </option>
                        ))}
                      </select>
                    )}
                    {(['approved', 'rejected'] as const).map((decision) => (
                      <button
                        key={decision}
                        className={
                          decision === 'approved' ? buttonClass : secondaryClass
                        }
                        disabled={
                          busy ||
                          !reauthenticated ||
                          (decision === 'approved' &&
                            !item.workplaceId &&
                            !item.organization?.trim() &&
                            !assignments[item.id])
                        }
                        onClick={() =>
                          void run(async () => {
                            await api(
                              '/api/v1/admin/registration-requests/' +
                                item.id +
                                '/decision',
                              {
                                decision,
                                version: item.version,
                                ...(decision === 'approved' && !item.workplaceId && assignments[item.id]
                                  ? { workplaceId: assignments[item.id] }
                                  : {}),
                              },
                            );
                            await load();
                          })
                        }
                      >
                        {decision === 'approved' ? '승인' : '거절'}
                      </button>
                    ))}
                  </div>
                </article>
              ))}
          </div>
          <div className="rounded-2xl border border-slate-200 bg-white p-5">
            <h2 className="mb-4 text-lg font-bold">사업장 계정 목록</h2>
            {users.map((user) => (
              <article
                key={user.id}
                className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 py-4 last:border-0"
              >
                <div>
                  <p className="break-all font-semibold">{user.email}</p>
                  <p className="text-sm text-slate-500">
                    {user.role === 'admin' ? '운영 관리자' : '사업장 공용 계정'}{' '}
                    · {user.status === 'active' ? '이용 중' : '정지'}
                    {' · ' +
                      (workplaces.find((site) => site.id === user.workplaceId)
                        ?.name ?? '사업장 미지정')}
                  </p>
                </div>
                {account.role === 'admin' && user.role !== 'admin' && (
                  <div className="flex flex-wrap gap-2">
                    {!user.workplaceId && (
                      <select
                        aria-label={user.email + ' 사업장 지정'}
                        className={secondaryClass}
                        value={assignments[user.id] ?? ''}
                        disabled={busy}
                        onChange={(event) =>
                          setAssignments((previous) => ({
                            ...previous,
                            [user.id]: event.target.value,
                          }))
                        }
                      >
                        <option value="">사업장 선택</option>
                        {workplaces.map((site) => (
                          <option key={site.id} value={site.id}>
                            {site.name}
                          </option>
                        ))}
                      </select>
                    )}
                    {!user.workplaceId && (
                      <button
                        className={secondaryClass}
                        disabled={busy || !assignments[user.id]}
                        onClick={() =>
                          void run(async () => {
                            await api(
                              '/api/v1/admin/users/' + user.id + '/scope',
                              { workplaceId: assignments[user.id] },
                            );
                            await load();
                          })
                        }
                      >
                        사업장 지정
                      </button>
                    )}
                  </div>
                )}
                <button
                  className={secondaryClass}
                  disabled={
                    busy ||
                    !reauthenticated ||
                    user.id === account.id ||
                    user.role === 'admin'
                  }
                  onClick={() =>
                    void run(async () => {
                      await api('/api/v1/admin/users/' + user.id + '/status', {
                        status:
                          user.status === 'active' ? 'suspended' : 'active',
                      });
                      await load();
                    })
                  }
                >
                  {user.status === 'active' ? '이용 정지' : '정지 해제'}
                </button>
              </article>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

type SessionInfo = {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  revokedAt: string | null;
  current: boolean;
};
function SessionsPanel({
  account,
  beforeCurrentRevoke,
  onCurrentRevoked,
  onClose,
}: {
  account: Account;
  beforeCurrentRevoke: () => Promise<void>;
  onCurrentRevoked: () => void;
  onClose: () => void;
}) {
  const api = <T,>(path: string, body?: unknown, method?: string) =>
    requestApi<T>(path, body, method, account);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = async () =>
    setSessions(
      (await api<{ sessions: SessionInfo[] }>('/api/v1/sessions')).sessions,
    );
  useEffect(() => {
    void requestApi<{ sessions: SessionInfo[] }>(
      '/api/v1/sessions',
      undefined,
      'GET',
      account,
    )
      .then((result) => setSessions(result.sessions))
      .catch((cause) => setError(safeMessage(cause)));
  }, [account]);
  const revoke = async (session: SessionInfo) => {
    if (
      busy ||
      !confirm(
        session.current
          ? '현재 기기의 로그인을 종료할까요?'
          : '선택한 기기의 로그인을 종료할까요?',
      )
    )
      return;
    setBusy(true);
    setError('');
    try {
      if (session.current) await beforeCurrentRevoke();
      await api(
        '/api/v1/sessions/' + encodeURIComponent(session.id) + '/revoke',
        {},
      );
      if (session.current) onCurrentRevoked();
      else await load();
    } catch (cause) {
      setError(safeMessage(cause));
    } finally {
      setBusy(false);
    }
  };
  const format = (value: string) => new Date(value).toLocaleString('ko-KR');
  return (
    <section className="mx-auto max-w-4xl space-y-5 p-4 py-8">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">로그인 기기</h1>
        <button className={secondaryClass} onClick={onClose}>
          닫기
        </button>
      </div>
      <p className="text-sm leading-6 text-slate-600">
        기기별 로그인 세션을 종료합니다. 로그인을 종료하면 서버 접근이 차단되며,
        해당 기기에 이미 저장된 자료는 기기 잠금 암호로 계속 열 수 있습니다.
      </p>
      {error && (
        <p
          role="alert"
          className="rounded-xl bg-red-50 p-3 text-sm text-red-800"
        >
          {error}
        </p>
      )}
      <div className="space-y-3">
        {sessions.map((session) => (
          <article
            key={session.id}
            className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-200 bg-white p-5"
          >
            <div>
              <strong>{session.current ? '현재 로그인' : '다른 로그인'}</strong>
              <p className="mt-1 text-sm text-slate-600">
                시작 {format(session.createdAt)} · 최근 사용{' '}
                {format(session.lastSeenAt)}
              </p>
              <p className="text-sm text-slate-500">
                {session.revokedAt
                  ? '종료됨'
                  : '만료 ' + format(session.expiresAt)}
              </p>
            </div>
            <button
              className={secondaryClass}
              disabled={busy || Boolean(session.revokedAt)}
              onClick={() => void revoke(session)}
            >
              로그인 종료
            </button>
          </article>
        ))}
      </div>
    </section>
  );
}
