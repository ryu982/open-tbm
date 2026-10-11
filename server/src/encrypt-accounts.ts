import type { Database } from './db.js';
import { AccountCipher } from './account-cipher.js';
import { sha256Hex } from './crypto.js';

/** Operator-only, atomic conversion. Stop the old API before running this. */
export async function encryptAccounts(
  db: Database,
  cipher: AccountCipher,
): Promise<void> {
  await db.transaction(async (tx) => {
    for (const table of ['app_users', 'registration_requests'] as const) {
      const result = await tx.query<{
        id: string;
        email: string;
        name?: string | null;
        organization?: string | null;
      }>(`SELECT * FROM ${table} FOR UPDATE`);
      for (const row of result.rows) {
        if (row.email === `expired:${row.id}`) continue;
        const context = `${table}:${row.id}:email`;
        const email = row.email.startsWith('acct1.')
          ? cipher.open(row.email, context)
          : row.email;
        const parameters: unknown[] = [
          row.id,
          cipher.seal(email, context),
          cipher.lookup(email),
        ];
        let extra = '';
        if (table === 'registration_requests') {
          for (const field of ['name', 'organization'] as const) {
            const value = row[field];
            const fieldContext = `${table}:${row.id}:${field}`;
            parameters.push(
              value == null
                ? null
                : cipher.seal(
                    value.startsWith('acct1.')
                      ? cipher.open(value, fieldContext)
                      : value,
                    fieldContext,
                  ),
            );
          }
          extra = ', name = $4, organization = $5';
        }
        await tx.query(
          `UPDATE ${table} SET email = $2, normalized_email = $3${extra} WHERE id = $1`,
          parameters,
        );
      }
    }
    const workplaces = await tx.query<{ id: string; name: string }>(
      'SELECT id, name FROM workplaces FOR UPDATE',
    );
    for (const workplace of workplaces.rows) {
      const context = `workplaces:${workplace.id}:name`;
      await tx.query('UPDATE workplaces SET name = $2 WHERE id = $1', [
        workplace.id,
        cipher.seal(cipher.open(workplace.name, context), context),
      ]);
    }
    const vaultAccess = await tx.query<{
      vault_id: string;
      managed_recovery: string;
    }>(
      'SELECT vault_id, managed_recovery FROM vault_key_bundles WHERE managed_recovery IS NOT NULL FOR UPDATE',
    );
    for (const row of vaultAccess.rows) {
      const context = `vault_key_bundles:${row.vault_id}:managed_recovery`;
      await tx.query(
        'UPDATE vault_key_bundles SET managed_recovery = $2 WHERE vault_id = $1',
        [
          row.vault_id,
          cipher.seal(cipher.open(row.managed_recovery, context), context),
        ],
      );
    }
    // Signature shares use the same key ring. Rotate their row-bound fields
    // atomically before retiring any old encryption/lookup key.
    const signatureTables = await tx.query<{present:boolean}>("SELECT to_regclass('public.workplace_employees') IS NOT NULL AS present");
    if(signatureTables.rows[0]?.present) {
      const employees=await tx.query<{id:string;workplace_id:string;name:string;email:string}>('SELECT * FROM workplace_employees FOR UPDATE');
      for(const row of employees.rows) {
        const nameContext=`signatures:employee-name:${row.id}`, emailContext=`signatures:employee-email:${row.id}`;
        const email=cipher.open(row.email,emailContext);
        const address=JSON.parse(email) as string;
        await tx.query('UPDATE workplace_employees SET name=$2,email=$3,email_lookup=$4 WHERE id=$1',[row.id,cipher.seal(cipher.open(row.name,nameContext),nameContext),cipher.seal(email,emailContext),sha256Hex(Buffer.from(`${row.workplace_id}:${cipher.lookup(address)}`))]);
      }
      for(const [table,idColumn,column,kind] of [
        ['tbm_signature_batches','id','snapshot','snapshot'],
        ['tbm_signature_requests','id','recipient','recipient'],
        ['tbm_signature_receipts','request_id','evidence','receipt'],
        ['tbm_delivery_attempts','id','payload','delivery'],
      ]) {
        const rows=await tx.query<{id:string;value:string}>(`SELECT ${idColumn} AS id,${column} AS value FROM ${table} WHERE ${column} IS NOT NULL FOR UPDATE`);
        for(const row of rows.rows) {
          const context=`signatures:${kind}:${row.id}`;
          await tx.query(`UPDATE ${table} SET ${column}=$2 WHERE ${idColumn}=$1`,[row.id,cipher.seal(cipher.open(row.value,context),context)]);
        }
      }
    }
    // Existing OTP digests used plaintext normalized emails. Invalidate them;
    // retain no legacy challenge email or duplicated registration metadata.
    await tx.query('DELETE FROM auth_challenges');
    for (const [table, constraints] of [
      ['app_users', ['app_users_email_encrypted', 'app_users_lookup_private']],
      [
        'registration_requests',
        [
          'registration_email_encrypted',
          'registration_lookup_private',
          'registration_name_encrypted',
          'registration_organization_encrypted',
        ],
      ],
      [
        'auth_challenges',
        [
          'challenge_email_encrypted',
          'challenge_lookup_private',
          'challenge_metadata_empty',
        ],
      ],
    ] as const) {
      for (const constraint of constraints)
        await tx.query(
          `ALTER TABLE ${table} VALIDATE CONSTRAINT ${constraint}`,
        );
    }
  });
}
