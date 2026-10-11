'use client';
import { useEffect, useState } from 'react';
import { api, type Account } from '@/lib/vault/api';
import type { Employee } from '@/lib/signatures';

const inputClass = 'w-full rounded-lg border border-slate-300 p-3 text-base';

/** Parses pasted spreadsheet rows or CSV: name first, optional email second. */
export function parseEmployeeRows(text: string) {
  const rows = text
    .split(/\r?\n/)
    .map((line) => line.split(line.includes('\t') ? '\t' : ','))
    .map((cells) => cells.map((cell) => cell.trim().replace(/^"(.*)"$/, '$1')))
    .filter((cells) => cells.some(Boolean));
  if (rows[0] && /^(이름|성명|직원명|name)$/i.test(rows[0][0] ?? '')) rows.shift();
  return rows.map(([name = '', email = '']) => ({ name, email }));
}
export function EmployeeManager({
  account,
  onChange,
}: {
  account: Account;
  onChange: () => void;
}) {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [editing, setEditing] = useState<Employee | null>(null);
  const [name, setName] = useState(''),
    [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [bulkText, setBulkText] = useState('');
  const [bulkErrors, setBulkErrors] = useState<{ row: number; message: string }[]>([]);
  const [bulkNotice, setBulkNotice] = useState('');
  const bulkRows = parseEmployeeRows(bulkText);
  // Matches the server limit per request.
  const tooMany = bulkRows.length > 500;
  const importRows = async () => {
    if (busy || !bulkRows.length) return;
    setBusy(true);
    setError('');
    setBulkNotice('');
    try {
      const result = await api<{ created: number; errors: { row: number; message: string }[] }>(
        '/api/v1/employees/import',
        { employees: bulkRows },
        'POST',
        account,
      );
      setBulkErrors(result.errors);
      if (result.errors.length) return;
      setBulkText('');
      setBulkNotice(`${result.created}명을 등록했습니다.`);
      await load();
      onChange();
    } catch (e) {
      setError(e instanceof Error ? e.message : '일괄 등록하지 못했습니다.');
    } finally {
      setBusy(false);
    }
  };
  const load = async () => {
    const data = await api<{ employees: Employee[] }>(
      '/api/v1/employees',
      undefined,
      'GET',
      account,
    );
    setEmployees(data.employees);
  };
  useEffect(() => {
    let alive = true;
    api<{ employees: Employee[] }>(
      '/api/v1/employees',
      undefined,
      'GET',
      account,
    )
      .then((data) => {
        if (alive) setEmployees(data.employees);
      })
      .catch((e) => {
        if (alive)
          setError(
            e instanceof Error ? e.message : '직원을 불러오지 못했습니다.',
          );
      });
    return () => {
      alive = false;
    };
  }, [account]);
  const save = async (
    active = editing?.active ?? true,
    employee = editing,
    useDraft = true,
  ) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await api(
        employee ? `/api/v1/employees/${employee.id}` : '/api/v1/employees',
        {
          name: !useDraft && employee ? employee.name : name,
          email: !useDraft && employee ? employee.email : email,
          active,
          ...(employee ? { version: employee.version } : {}),
        },
        employee ? 'PUT' : 'POST',
        account,
      );
      setEditing(null);
      setName('');
      setEmail('');
      await load();
      onChange();
    } catch (e) {
      setError(e instanceof Error ? e.message : '저장하지 못했습니다.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="mx-auto my-4 max-w-6xl rounded-2xl border border-slate-200 bg-white p-5">
      <h2 className="text-lg font-bold">직원 관리</h2>
      <p className="my-2 text-sm text-slate-600">
        이 사업장의 TBM 참여 확인을 받을 직원을 등록합니다. 이메일이 없는
        직원은 비워 두고 현장 서명으로 확인받습니다.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        className="my-4 flex flex-wrap items-end gap-3"
      >
        <label className="min-w-40 flex-1">
          직원명
          <input
            required
            maxLength={120}
            className={inputClass}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="min-w-48 flex-1">
          이메일 <span className="text-slate-500">(선택)</span>
          <input
            type="email"
            maxLength={254}
            className={inputClass}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        <button disabled={busy} className="action-primary" type="submit">
          {editing ? '수정 저장' : '직원 등록'}
        </button>
        {editing && (
          <button
            type="button"
            className="action-secondary"
            onClick={() => {
              setEditing(null);
              setName('');
              setEmail('');
            }}
          >
            수정 취소
          </button>
        )}
      </form>
      {error && (
        <p role="alert" className="text-red-700">
          {error}
        </p>
      )}
      <details className="my-4 rounded-xl border border-slate-200 p-3">
        <summary className="min-h-11 cursor-pointer font-semibold">
          여러 명 한 번에 등록
        </summary>
        <p className="my-2 text-sm text-slate-600">
          엑셀에서 &lsquo;이름, 이메일&rsquo; 두 열을 복사해 붙여 넣거나 CSV 파일을
          불러오세요. 한 줄에 한 명이며 이메일은 비워도 됩니다. 문제가 있는 줄이
          하나라도 있으면 아무도 등록하지 않고 그 줄을 알려 드립니다.
        </p>
        <input
          type="file"
          accept=".csv,.txt,text/csv,text/plain"
          aria-label="직원 CSV 파일"
          className="mb-2 block text-sm"
          onChange={async (event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) setBulkText(await file.text());
          }}
        />
        <textarea
          aria-label="일괄 등록할 직원 목록"
          rows={5}
          className={inputClass}
          placeholder={'홍길동,hong@example.com\n김현장'}
          value={bulkText}
          onChange={(event) => {
            setBulkText(event.target.value);
            setBulkErrors([]);
            setBulkNotice('');
          }}
        />
        {tooMany && (
          <p role="alert" className="mt-2 text-sm text-red-700">
            한 번에 500명까지 등록할 수 있습니다. 나눠서 등록해 주세요.
          </p>
        )}
        {bulkRows.length > 0 && (
          <p className="mt-2 text-sm text-slate-600">
            {bulkRows.length}명 · 이메일 없음{' '}
            {bulkRows.filter((row) => !row.email).length}명
          </p>
        )}
        {bulkErrors.length > 0 && (
          <ul role="alert" className="mt-2 list-disc pl-5 text-sm text-red-700">
            {bulkErrors.map((item) => (
              <li key={`${item.row}-${item.message}`}>
                {item.row ? `${item.row}행 (${bulkRows[item.row - 1]?.name || '이름 없음'}): ` : ''}
                {item.message}
              </li>
            ))}
          </ul>
        )}
        {bulkNotice && <output className="mt-2 block text-sm">{bulkNotice}</output>}
        <button
          type="button"
          className="action-primary mt-2"
          disabled={busy || !bulkRows.length || tooMany}
          onClick={() => void importRows()}
        >
          {bulkRows.length ? `${bulkRows.length}명 등록` : '일괄 등록'}
        </button>
      </details>
      <ul className="divide-y divide-slate-200">
        {employees.map((employee) => (
          <li
            key={employee.id}
            className="flex flex-wrap items-center justify-between gap-3 py-3"
          >
            <span className="break-all">
              <strong>{employee.name}</strong> · {employee.email || '이메일 없음'}{' '}
              {!employee.active && '· 비활성'}
            </span>
            <span className="flex gap-2">
              <button
                disabled={busy}
                className="action-secondary"
                onClick={() => {
                  setEditing(employee);
                  setName(employee.name);
                  setEmail(employee.email);
                }}
              >
                수정
              </button>
              <button
                disabled={busy}
                className="action-secondary"
                onClick={() => void save(!employee.active, employee, false)}
              >
                {employee.active ? '비활성화' : '활성화'}
              </button>
            </span>
          </li>
        ))}
      </ul>
      {!employees.length && (
        <p className="text-sm text-slate-500">등록된 직원이 없습니다.</p>
      )}
    </section>
  );
}

export function EmployeePicker({
  employees,
  value,
  onChange,
}: {
  employees: Employee[];
  value: string[];
  onChange: (ids: string[], names: string[]) => void;
}) {
  const activeEmployees = employees.filter((employee) => employee.active);
  const selectedCount = activeEmployees.filter((employee) =>
    value.includes(employee.id),
  ).length;
  const allSelected =
    activeEmployees.length > 0 && selectedCount === activeEmployees.length;
  return (
    <fieldset className="my-3 rounded-xl border border-slate-200 p-3">
      <legend className="px-2 text-sm font-semibold">
        등록 직원에서 참석자 선택
      </legend>
      {activeEmployees.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              checked={allSelected}
              ref={(input) => {
                if (input)
                  input.indeterminate = selectedCount > 0 && !allSelected;
              }}
              onChange={() =>
                onChange(
                  allSelected
                    ? []
                    : activeEmployees.map((employee) => employee.id),
                  allSelected
                    ? []
                    : activeEmployees.map((employee) => employee.name),
                )
              }
            />
            전체 선택
          </label>
          <span className="text-sm text-slate-600" aria-live="polite">
            활성 직원 {activeEmployees.length}명 중 {selectedCount}명 선택
          </span>
          <p className="w-full text-sm text-slate-600">
            선택한 직원은 이 일지의 참석자에 바로 추가됩니다. 전체 선택을 다시
            누르면 모두 해제됩니다.
          </p>
        </div>
      )}
      {activeEmployees.length === 0 && (
        <p className="text-sm text-slate-600">
          화면 위 직원 관리에서 먼저 등록해 주세요.
        </p>
      )}
      <div className="grid gap-2 sm:grid-cols-2">
        {activeEmployees.map((employee) => (
          <label
            className="flex min-h-11 items-center gap-2 break-all text-sm"
            key={employee.id}
          >
            <input
              type="checkbox"
              checked={value.includes(employee.id)}
              onChange={(event) => {
                const ids = event.target.checked
                  ? [...value, employee.id]
                  : value.filter((id) => id !== employee.id);
                onChange(
                  ids,
                  employees
                    .filter((e) => ids.includes(e.id))
                    .map((e) => e.name),
                );
              }}
            />
            {employee.name} · {employee.email || '이메일 없음'}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
