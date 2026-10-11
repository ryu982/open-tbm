import { loadConfig } from './config.js';
import { createPostgresDatabase, assertRuntimeDatabase } from './db.js';
import { AccountCipher } from './account-cipher.js';
import { SmtpMailer } from './mail.js';
import { dispatchSignatureMail } from './signature-dispatch.js';

const config = loadConfig();
if (
  process.env.TBM_SIGNATURES_ENABLED !== 'true' ||
  !config.database ||
  !config.smtpUrl ||
  !config.smtpFrom ||
  config.missing.length
)
  throw new Error('Signature worker configuration is incomplete.');
const db = await createPostgresDatabase(config.database);
try {
  await assertRuntimeDatabase(db, true);
  const role = await db.query<{ allowed: boolean }>(
    "SELECT pg_has_role(current_user,'tbm_mail_worker','MEMBER') AS allowed",
  );
  if (!role.rows[0]?.allowed)
    throw new Error('Dedicated mail worker role required.');
  const cipher = new AccountCipher(config),
    mailer = new SmtpMailer(config.smtpUrl, config.smtpFrom);
  const limits = {
    perMinute: config.signatureMailsPerMinute ?? 30,
    perDay: config.signatureMailsPerDay ?? 15000,
  };
  let processed = 0;
  while (
    processed < limits.perMinute &&
    (await dispatchSignatureMail(db, cipher, mailer, config.smtpFrom, limits))
  ) {
    processed++;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.ceil(60000 / limits.perMinute)),
    );
  }
  process.stdout.write(`Processed ${processed} signature delivery attempts.\n`);
} finally {
  await db.close();
}
