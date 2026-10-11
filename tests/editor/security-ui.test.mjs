import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { JSDOM } from 'jsdom';
import 'fake-indexeddb/auto';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
for (const key of [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'HTMLInputElement',
  'Element',
  'Node',
  'Event',
  'MouseEvent',
  'MutationObserver',
  'localStorage',
]) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    value: dom.window[key],
  });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(
  dom.window,
);
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(
  dom.window,
);
const { createElement, act, useEffect, useState } = await import('react');
mock.module(new URL('../../app/auth-shell.tsx', import.meta.url).href, {
  namedExports: {
    AuthShell: ({ children }) => createElement('main', {}, children),
    LoginStatus: () => null,
  },
});
// Exercise the real authentication/admin forms with a native OTP input; the
// visual six-slot OTP library itself is outside this permission regression.
mock.module(
  new URL('../../components/ui/input-otp.tsx', import.meta.url).href,
  {
    namedExports: {
      InputOTP: ({ children, onChange, ...props }) =>
        createElement('input', {
          ...props,
          onChange: (event) => onChange(event.target.value),
        }),
      InputOTPGroup: () => null,
      InputOTPSlot: () => null,
    },
  },
);
mock.module(new URL('../../app/tbm-app.tsx', import.meta.url).href, {
  defaultExport: function TestEditor({
    storage,
    onReady,
    onUnsavedChange,
    remoteState,
    flushRef,
  }) {
    editorRenders += 1;
    const [logs, setLogs] = useState(null);
    useEffect(() => {
      let cancelled = false;
      void Promise.all([storage.loadLogs(), storage.loadContentLibrary()])
        .then(([loaded]) => {
          if (!cancelled) {
            setLogs(loaded);
            onReady?.();
          }
        })
        .catch((error) => {
          if (!cancelled) throw error;
        });
      return () => {
        cancelled = true;
      };
    }, [storage]);
    if (!logs) return createElement('output', {}, '기기 기록 조회 중');
    return createElement(
      'section',
      {},
      createElement(
        'output',
        {},
        JSON.stringify({ sites: logs.map((log) => log.site), remoteState }),
      ),
      createElement(
        'button',
        {
          onClick: () => onUnsavedChange(true),
        },
        '저장 전 입력 테스트',
      ),
      createElement(
        'button',
        {
          // Mirrors TBMApp: typing is queued, and the registered flush writes it.
          onClick: () => {
            onUnsavedChange(true);
            flushRef.current = async () => {
              editorFlushes += 1;
              onUnsavedChange(false);
              return true;
            };
          },
        },
        '대기 입력 테스트',
      ),
    );
  },
});
let editorFlushes = 0;
let editorRenders = 0;
const { createRoot } = await import('react-dom/client');
const { default: SecureTBMApp } = await import('../../app/secure-tbm-app.tsx');
const { createVault, wrapDeviceKey } =
  await import('../../lib/vault/crypto.ts');
const { VaultDB } = await import('../../lib/vault/idb.ts');
const { VaultRepository } = await import('../../lib/vault/repository.ts');
const { bytesToJSON } = await import('../../lib/vault/api.ts');
const nativeFetch = globalThis.fetch;
let root;
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  root = undefined;
  globalThis.fetch = nativeFetch;
  document.body.replaceChildren();
  localStorage.clear();
});
const response = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const button = (label) => {
  const found = [...document.querySelectorAll('button')].find(
    (node) => node.textContent.trim() === label,
  );
  assert.ok(found, label);
  return found;
};
const click = async (node) => act(async () => node.click());
async function mount() {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(SecureTBMApp));
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}
async function input(node, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    ).set.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

test('backup action is keyboard focusable, registration collects workplace name without a code, and cached email is scrubbed', async () => {
  localStorage.setItem(
    'tbm-last-account-v1',
    JSON.stringify({ id: 'old-id', email: 'private@example.test' }),
  );
  const calls = [];
  globalThis.fetch = async (path, init) => {
    calls.push({ path, init });
    return path.endsWith('/me')
      ? response({ message: '로그인이 필요합니다.' }, 401)
      : response({ requestId: 'pending-id', resendAfter: 60 });
  };
  await mount();
  assert.deepEqual(JSON.parse(localStorage.getItem('tbm-last-account-v1')), {
    id: 'old-id',
  });
  const backup = button('암호화 백업 열기');
  backup.focus();
  assert.equal(document.activeElement, backup);
  assert.equal(backup.tabIndex, 0);
  const fileInput = document.querySelector('input[type=file]');
  const choose = mock.method(fileInput, 'click', () => {});
  await click(backup);
  assert.equal(choose.mock.callCount(), 1);
  await click(button('사업장 계정 등록 요청'));
  const labels = [...document.querySelectorAll('label')];
  const workplace = labels
    .find((node) => node.textContent.trim().startsWith('사업장명'))
    .querySelector('input');
  const name = labels
    .find((node) => node.textContent.trim().startsWith('이름'))
    .querySelector('input');
  await input(document.querySelector('input[type=email]'), 'new@example.test');
  assert.equal(workplace.required, true);
  assert.ok(!document.body.textContent.includes('사업장 코드'));
  await input(workplace, '북부 사업장');
  await input(name, '가입 검수');
  await click(button('인증번호 받기'));
  const request = calls.find((call) => call.path.endsWith('/auth/otp/request'));
  assert.ok(request);
  assert.equal(JSON.parse(request.init.body).organization, '북부 사업장');
  assert.ok(!('workplaceCode' in JSON.parse(request.init.body)));
});

test('operator account data loads only after reauthentication and clears after an expired session', async () => {
  const account = {
    id: crypto.randomUUID(),
    vaultId: crypto.randomUUID(),
    workplaceId: crypto.randomUUID(),
    email: 'manager@example.test',
    role: 'admin',
    status: 'active',
  };
  const vault = await createVault(account.vaultId);
  const calls = [];
  let expired = false;
  let workplaceCreateError = false;
  const createdWorkplaces = [];
  globalThis.fetch = async (path, init = {}) => {
    calls.push(path);
    if (path.endsWith('/me')) return response({ user: account });
    const headers = new Headers(init.headers);
    assert.equal(headers.get('x-tbm-user-id'), account.id);
    if (path.endsWith('/vault/key-bundle'))
      return response({ bundle: bytesToJSON(vault.bundle), version: 1 });
    if (path.endsWith('/auth/otp/request'))
      return response({ requestId: 'reauth-id' });
    if (path.endsWith('/auth/otp/verify'))
      return response({ status: 'active' });
    if (path.endsWith('/decision'))
      assert.ok(!('workplaceId' in JSON.parse(init.body)));
    if (expired)
      return response({ message: '관리자 재인증이 필요합니다.' }, 403);
    if (path.endsWith('/admin/workplaces') && init.method === 'POST') {
      if (workplaceCreateError) return response({ message: '이미 등록된 이메일 주소입니다.' }, 409);
      const site = { id: crypto.randomUUID(), ...JSON.parse(init.body) };
      createdWorkplaces.push(site);
      return response(site, 201);
    }
    if (path.endsWith('/admin/workplaces'))
      return response({
        workplaces: [
          {
            id: account.workplaceId,
            name: '소속 사업장',
            joinCode: 'north-code',
          },
          ...createdWorkplaces,
        ],
      });
    if (path.endsWith('/admin/registration-requests'))
      return response({
        requests: [
          {
            id: 'pending',
            email: 'pending@example.test',
            organization: '새로 신청한 사업장',
            status: 'pending_approval',
            version: 2,
          },
        ],
      });
    if (path.endsWith('/admin/users'))
      return response({
        users: [
          account,
          {
            id: 'worker',
            email: 'worker@example.test',
            role: 'user',
            status: 'active',
            workplaceId: account.workplaceId,
          },
        ],
      });
    throw new Error('Unexpected UI request: ' + path);
  };
  await mount();
  await click(button('사업장 계정 관리'));
  assert.ok(!calls.some((path) => path.includes('/admin/')));
  assert.ok(!document.body.textContent.includes('worker@example.test'));
  await click(button('관리자 인증번호 받기'));
  await input(
    document.querySelector('input[autocomplete="one-time-code"]'),
    '123456',
  );
  await click(button('확인'));
  assert.equal(calls.filter((path) => path.includes('/admin/')).length, 3);
  assert.ok(document.body.textContent.includes('worker@example.test'));
  assert.ok(!document.body.textContent.includes('north-code'));
  assert.ok(document.body.textContent.includes('사업장 만들기'));
  assert.ok(document.body.textContent.includes('사업장 공용 계정'));
  assert.ok(!document.body.textContent.includes('사업장 관리자 지정'));
  const buttons = [...document.querySelectorAll('button')].filter(
    (node) => node.textContent === '이용 정지',
  );
  assert.equal(buttons[0].disabled, true);
  assert.equal(buttons[1].disabled, false);
  assert.equal(button('승인').disabled, false);
  assert.ok(!document.body.textContent.includes('사업장 코드'));
  const workplaceName = document.querySelector('input[aria-label="새 사업장 이름"]');
  const workplaceEmail = document.querySelector('input[aria-label="새 사업장 이메일"]');
  assert.equal(workplaceEmail.type, 'email');
  assert.equal(workplaceEmail.required, false);
  await input(workplaceName, '새 공용 사업장');
  await input(workplaceEmail, 'invalid-email');
  await click(button('사업장 만들기'));
  assert.equal(createdWorkplaces.length, 0);
  await input(workplaceEmail, 'shared@example.test');
  workplaceCreateError = true;
  await click(button('사업장 만들기'));
  assert.equal(workplaceName.value, '새 공용 사업장');
  assert.equal(workplaceEmail.value, 'shared@example.test');
  assert.ok(document.body.textContent.includes('이미 등록된 이메일 주소입니다.'));
  workplaceCreateError = false;
  await click(button('사업장 만들기'));
  assert.equal(createdWorkplaces.length, 1);
  assert.equal(createdWorkplaces[0].name, '새 공용 사업장');
  assert.equal(createdWorkplaces[0].email, 'shared@example.test');
  assert.equal(workplaceName.value, '');
  assert.equal(workplaceEmail.value, '');
  assert.ok(document.body.textContent.includes('shared@example.test'));
  expired = true;
  await click(button('승인'));
  assert.ok(!document.body.textContent.includes('shared@example.test'));
  assert.ok(!document.body.textContent.includes('worker@example.test'));
  assert.ok(!document.body.textContent.includes('north-code'));
  assert.ok(document.body.textContent.includes('관리자 재인증이 필요합니다.'));
});

async function settle(predicate) {
  for (let index = 0; index < 100 && !predicate(); index++)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.ok(predicate(), document.body.textContent);
}
function hasButton(label) {
  return [...document.querySelectorAll('button')].some(
    (node) => node.textContent.trim() === label,
  );
}
const newAccount = () => ({
  id: crypto.randomUUID(),
  vaultId: crypto.randomUUID(),
  workplaceId: crypto.randomUUID(),
  email: 'owner@example.test',
  role: 'user',
  status: 'active',
});

function managedServer(account, initial) {
  const state = {
    access: initial,
    loggedIn: true,
    writes: [],
    calls: [],
    verifyAccount: account,
  };
  globalThis.fetch = async (path, init = {}) => {
    state.calls.push({ path, init });
    if (path.endsWith('/auth/otp/request'))
      return response({ requestId: 'login-otp', resendAfter: 0 });
    if (path.endsWith('/auth/otp/verify')) {
      state.loggedIn = true;
      return response({ status: 'active', user: state.verifyAccount });
    }
    if (path.endsWith('/auth/logout')) {
      state.loggedIn = false;
      return new Response(null, { status: 204 });
    }
    if (!state.loggedIn)
      return response({ message: '로그인이 필요합니다.' }, 401);
    if (path.endsWith('/me')) return response({ user: account });
    const headers = new Headers(init.headers);
    assert.equal(headers.get('x-tbm-user-id'), account.id);
    assert.equal(headers.get('x-tbm-vault-id'), account.vaultId);
    if (path.endsWith('/vault/key-bundle'))
      return state.access
        ? response({ ...state.access, recoveryCode: undefined })
        : response({}, 404);
    if (path.endsWith('/vault/access')) {
      if (init.method === 'PUT') {
        const body = JSON.parse(init.body);
        state.writes.push(body);
        state.access = {
          ...body,
          version: (body.expectedVersion ?? 0) + 1,
          managed: true,
        };
      }
      return state.access ? response(state.access) : response({}, 404);
    }
    if (path.includes('/changes?')) return response({ changes: [], cursor: 0 });
    throw new Error('Unexpected UI request: ' + path);
  };
  return state;
}

test('OTP login opens a new encrypted vault directly and reopening needs no password or recovery code', async () => {
  const account = newAccount();
  const server = managedServer(account);
  server.loggedIn = false;
  await mount();
  await input(document.querySelector('input[type=email]'), account.email);
  await click(button('인증번호 받기'));
  await input(
    document.querySelector('input[autocomplete="one-time-code"]'),
    '123456',
  );
  await click(button('확인'));
  await settle(() => hasButton('저장 전 입력 테스트'));
  assert.equal(server.writes.length, 1);
  assert.equal(document.querySelector('input[type=password]'), null);
  assert.ok(!hasButton('잠금'));
  assert.ok(!document.body.textContent.includes('TBM1-'));
  const db = await VaultDB.open(account.id);
  assert.equal(await db.meta('managed'), true);
  assert.equal(await db.meta('deviceEnvelope'), null);
  assert.equal(await db.meta('pendingSetup'), null);
  assert.ok(
    !JSON.stringify(await db.all('meta')).includes(server.access.recoveryCode),
  );
  db.close();
  // Returning to a valid session restores the same server-custodied key.
  await act(async () => root.unmount());
  root = undefined;
  document.body.replaceChildren();
  await mount();
  await settle(() => hasButton('저장 전 입력 테스트'));
  assert.equal(server.writes.length, 1);
  assert.equal(document.querySelector('input[type=password]'), null);
});

test('an existing device converts once with its old password and discards the local password envelope', async () => {
  const account = newAccount();
  const vault = await createVault(account.vaultId);
  const db = await VaultDB.open(account.id);
  await db.setMetas({
    bundle: vault.bundle,
    bundleVersion: 1,
    deviceEnvelope: await wrapDeviceKey(vault.keys, 'legacy-password-only'),
  });
  const server = managedServer(account, {
    vaultId: account.vaultId,
    bundle: bytesToJSON(vault.bundle),
    version: 1,
    managed: false,
  });
  await mount();
  await settle(() => hasButton('OTP 로그인으로 전환'));
  assert.equal(document.querySelectorAll('input[type=password]').length, 1);
  await input(
    document.querySelector('input[type=password]'),
    'legacy-password-only',
  );
  await click(button('OTP 로그인으로 전환'));
  await settle(() => hasButton('저장 전 입력 테스트'));
  assert.equal(server.writes[0].expectedVersion, 1);
  assert.notEqual(server.writes[0].recoveryCode, vault.recoveryCode);
  assert.equal(await db.meta('deviceEnvelope'), null);
  db.close();
});

test('unsaved work remains shielded after session expiry until OTP verifies the original workplace', async () => {
  const account = newAccount();
  const vault = await createVault(account.vaultId);
  const server = managedServer(account, {
    vaultId: account.vaultId,
    bundle: bytesToJSON(vault.bundle),
    recoveryCode: vault.recoveryCode,
    version: 1,
    managed: true,
  });
  await mount();
  await settle(() => hasButton('저장 전 입력 테스트'));
  await click(button('저장 전 입력 테스트'));
  await click(button('로그아웃'));
  assert.ok(document.querySelector('[role=dialog]'));
  server.loggedIn = false;
  await click(button('본인 확인하고 저장 계속'));
  await click(button('본인 확인 인증번호 받기'));
  await input(
    document.querySelector('input[autocomplete="one-time-code"]'),
    '123456',
  );
  server.verifyAccount = newAccount();
  await click(button('본인 확인하고 저장 계속'));
  assert.ok(
    document.querySelector('[role=dialog]'),
    'a different account cannot expose the draft',
  );
  server.verifyAccount = account;
  await click(button('본인 확인 인증번호 받기'));
  await input(
    document.querySelector('input[autocomplete="one-time-code"]'),
    '654321',
  );
  await click(button('본인 확인하고 저장 계속'));
  await settle(() => !document.querySelector('[role=dialog]'));
  assert.ok(hasButton('저장 전 입력 테스트'));
  for (const call of server.calls.filter((call) =>
    call.path.includes('/auth/otp/'),
  ))
    assert.equal(
      new Headers(call.init.headers).get('x-tbm-user-id'),
      null,
      'expired-session OTP must not retain stale account headers',
    );
});

test('logout writes queued editor input first instead of shielding it as unsaved', async () => {
  const account = newAccount();
  const vault = await createVault(account.vaultId);
  const server = managedServer(account, {
    vaultId: account.vaultId,
    bundle: bytesToJSON(vault.bundle),
    recoveryCode: vault.recoveryCode,
    version: 1,
    managed: true,
  });
  await mount();
  await settle(() => hasButton('대기 입력 테스트'));
  editorFlushes = 0;
  await click(button('대기 입력 테스트'));
  await click(button('로그아웃'));
  await settle(() => !hasButton('대기 입력 테스트'));
  assert.equal(editorFlushes, 1);
  assert.equal(document.querySelector('[role=dialog]'), null);
  assert.ok(server.calls.some((call) => call.path.endsWith('/auth/logout')));
});

test('the open record editor does not re-render every second', async () => {
  const account = newAccount();
  const vault = await createVault(account.vaultId);
  managedServer(account, {
    vaultId: account.vaultId,
    bundle: bytesToJSON(vault.bundle),
    recoveryCode: vault.recoveryCode,
    version: 1,
    managed: true,
  });
  await mount();
  await settle(() => hasButton('대기 입력 테스트'));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 300)));
  const before = editorRenders;
  await act(async () => new Promise((resolve) => setTimeout(resolve, 2200)));
  assert.equal(editorRenders, before);
});

test('a delayed managed-key response cannot reopen a vault after logout', async () => {
  const account = newAccount();
  const vault = await createVault(account.vaultId);
  managedServer(account, {
    vaultId: account.vaultId,
    bundle: bytesToJSON(vault.bundle),
    recoveryCode: vault.recoveryCode,
    version: 1,
    managed: true,
  });
  const serve = globalThis.fetch;
  let release,
    requested = false;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  globalThis.fetch = async (path, init) => {
    const result = await serve(path, init);
    if (path.endsWith('/vault/access')) {
      requested = true;
      await pending;
    }
    return result;
  };
  await mount();
  await settle(() => requested);
  await click(button('로그아웃'));
  await act(async () => {
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  assert.ok(hasButton('인증번호 받기'));
  assert.ok(!hasButton('저장 전 입력 테스트'));
  assert.ok(!hasButton('다시 시도'));
});

for (const outcome of ['success', 'offline', 'expired', 'logout']) {
  test(`local encrypted records open before delayed sync (${outcome}) without duplicate initial reads`, async (t) => {
    const account = newAccount();
    const vault = await createVault(account.vaultId);
    const db = await VaultDB.open(account.id);
    const seed = new VaultRepository(account.id, vault.keys, db, undefined, {
      offlineOnly: true,
    });
    await seed.loadLogs();
    assert.deepEqual(
      await seed.saveLogs([
        { id: 'local', site: '기기 암호화 기록', photos: [], createdAt: 1 },
      ]),
      { ok: true },
    );
    // A previously synchronized device has no pending upload.
    for (const store of ['heads', 'revisions']) {
      for (const row of await db.all(store))
        await db.put(store, { ...row, pending: false });
    }
    seed.dispose();
    db.close();
    managedServer(account, {
      vaultId: account.vaultId,
      bundle: bytesToJSON(vault.bundle),
      recoveryCode: vault.recoveryCode,
      version: 1,
      managed: true,
    });
    const serve = globalThis.fetch;
    let release, signal;
    const delayed = new Promise((resolve) => {
      release = resolve;
    });
    globalThis.fetch = async (path, init) => {
      if (path.includes('/changes?')) {
        signal = init.signal;
        await delayed;
        return outcome === 'offline'
          ? response({ message: 'offline' }, 503)
          : outcome === 'expired'
            ? response({ message: 'expired' }, 401)
            : response({ changes: [], cursor: 0 });
      }
      return serve(path, init);
    };
    const logsRead = t.mock.method(VaultRepository.prototype, 'loadLogs');
    const libraryRead = t.mock.method(
      VaultRepository.prototype,
      'loadContentLibrary',
    );
    await mount();
    await settle(() => Boolean(signal));
    assert.match(document.body.textContent, /기기 암호화 기록/);
    assert.equal(logsRead.mock.calls.length, 1);
    assert.equal(libraryRead.mock.calls.length, 1);
    if (outcome === 'expired') await click(button('저장 전 입력 테스트'));
    if (outcome === 'logout') {
      await click(button('로그아웃'));
      assert.equal(signal.aborted, true);
    }
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    if (outcome === 'expired') {
      await settle(() => Boolean(document.querySelector('[role=dialog]')));
    } else if (outcome === 'logout') {
      assert.ok(hasButton('인증번호 받기'));
      assert.ok(!hasButton('저장 전 입력 테스트'));
    } else {
      assert.match(document.body.textContent, /기기 암호화 기록/);
      assert.match(
        document.body.textContent,
        new RegExp(outcome === 'success' ? 'ready' : 'error'),
      );
    }
  });
}

test('unregistered email shows a red inline message, stays on login, and clears when corrected', async () => {
  const message = '등록된 이메일이 아닙니다. 관리자에게 문의하세요.';
  globalThis.fetch = async (path, init = {}) => {
    if (path.endsWith('/me')) return response({ message: '로그인이 필요합니다.' }, 401);
    if (path.endsWith('/auth/otp/request')) {
      const body = JSON.parse(init.body);
      return body.email === 'missing@example.test'
        ? response({ code: 'EMAIL_NOT_REGISTERED', message }, 404)
        : response({ requestId: 'registered-request', resendAfter: 60 });
    }
    throw new Error('Unexpected request: ' + path);
  };
  await mount();
  const emailInput = document.querySelector('input[type=email]');
  await input(emailInput, 'missing@example.test');
  await click(button('인증번호 받기'));
  const alert = document.querySelector('#login-email-error');
  assert.equal(alert?.textContent, message);
  assert.equal(alert.getAttribute('role'), 'alert');
  assert.ok(alert.classList.contains('text-red-800'));
  assert.equal(emailInput.getAttribute('aria-invalid'), 'true');
  assert.equal(emailInput.getAttribute('aria-describedby'), alert.id);
  assert.equal(document.querySelectorAll('[role=alert]').length, 1);
  assert.ok(document.body.textContent.includes('이메일로 로그인'));
  assert.ok(!document.body.textContent.includes('인증번호 입력'));
  assert.ok(!document.body.textContent.includes('인증번호가 발송됩니다'));
  await input(emailInput, 'registered@example.test');
  assert.equal(document.querySelector('#login-email-error'), null);
  assert.equal(emailInput.getAttribute('aria-invalid'), null);
  await click(button('인증번호 받기'));
  assert.ok(document.body.textContent.includes('인증번호 입력'));
});
