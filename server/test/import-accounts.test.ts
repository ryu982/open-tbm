import assert from 'node:assert/strict';
import test from 'node:test';
import { importWorkplaceAccounts } from '../ops/import-accounts.mjs';
import { createTestSystem, bootstrapInitialAdmin, requestOtp, verifyOtp } from './support.js';

test('operator import previews, creates encrypted active accounts, supports login and is idempotent', async () => {
  const system = await createTestSystem();
  try {
    await bootstrapInitialAdmin(system);
    const rows = [{row:2,name:'일괄 사업장 A',email:'bulk-a@example.com'},{row:3,name:'일괄 사업장 B',email:'bulk-b@example.com'}];
    const before = await system.db.query('SELECT count(*)::int AS count FROM app_users');
    assert.deepEqual((await importWorkplaceAccounts(system.runtimeDb,system.config,rows)).map(x=>x.status),['create','create']);
    assert.equal((await system.db.query('SELECT count(*)::int AS count FROM app_users')).rows[0]!.count,before.rows[0]!.count);
    const created = await importWorkplaceAccounts(system.runtimeDb,system.config,rows,{apply:true,runId:'test-import'});
    assert.deepEqual(created.map(x=>x.status),['created','created']);
    assert.deepEqual((await importWorkplaceAccounts(system.runtimeDb,system.config,rows,{apply:true})).map(x=>x.status),['existing','existing']);
    assert.equal((await system.db.query('SELECT count(*)::int AS count FROM app_users')).rows[0]!.count,Number(before.rows[0]!.count)+2);
    const stored = await system.db.query('SELECT email FROM app_users WHERE id=$1',[created[0]!.userId]);
    assert.match(stored.rows[0]!.email as string,/^acct1\./);
    const otp=await requestOtp(system,rows[0]!.email,'login');
    assert.equal((await verifyOtp(system,otp,system.mailbox.last(rows[0]!.email,'login'))).status,200);
    const conflicts=[{row:4,name:'다른 사업장',email:rows[0]!.email},{row:5,name:'추가 사업장',email:'bulk-c@example.com'}];
    assert.equal((await importWorkplaceAccounts(system.runtimeDb,system.config,conflicts))[0]!.status,'conflict');
    await assert.rejects(importWorkplaceAccounts(system.runtimeDb,system.config,conflicts,{apply:true}),/conflicts/);
    assert.equal((await system.db.query('SELECT count(*)::int AS count FROM app_users')).rows[0]!.count,Number(before.rows[0]!.count)+2);
    await assert.rejects(importWorkplaceAccounts(system.runtimeDb,system.config,[rows[0],rows[0]],{apply:true}),/Duplicate/);
  } finally {await system.close();}
});

test('operator import rolls back the entire batch on an account provisioning failure',async()=>{
  const system=await createTestSystem();
  try{
    await bootstrapInitialAdmin(system);
    const before=await system.db.query('SELECT count(*)::int AS count FROM workplaces');
    system.config.defaultQuotaBytes=0n;
    await assert.rejects(importWorkplaceAccounts(system.runtimeDb,system.config,[{row:2,name:'원자성 사업장',email:'atomic@example.com'}],{apply:true}));
    assert.equal((await system.db.query('SELECT count(*)::int AS count FROM workplaces')).rows[0]!.count,before.rows[0]!.count);
    assert.equal((await system.db.query('SELECT id FROM app_users WHERE normalized_email=$1',[system.auth.cipher.lookup('atomic@example.com')])).rowCount,0);
  }finally{await system.close();}
});
