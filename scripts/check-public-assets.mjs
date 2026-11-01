import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

// Run on the output that the web server can actually serve, not server bundles.
const privateName = /(?:^|\/)(?:\.(?:env|git|svn|hg)(?:[./]|$)|ops\.local\.md$|(?:package(?:-lock)?\.json|AGENTS\.md|Dockerfile)$)|\.(?:map|pem|key|p12|pfx|sql|dump|bak|old|orig|log|local\.md)(?:\.(?:gz|br|zip))?$/i;
const secretLiteral = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|["']type["']\s*:\s*["']service_account["']/;
let checked = 0;
async function scan(root, directory = root) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const name = relative(root, path).replaceAll('\\', '/');
    if (privateName.test(name) || entry.isSymbolicLink()) throw new Error(`Private asset in public output: ${name}`);
    if (entry.isDirectory()) await scan(root, path);
    else if (entry.isFile()) {
      if (/\.(?:js|css|html|json|txt|svg)$/i.test(name) && secretLiteral.test(await readFile(path, 'utf8')))
        throw new Error(`Credential material in public output: ${name}`);
      checked++;
    }
  }
}
await scan('public');
await scan('dist/client');
console.log(`Public asset boundary checked: ${checked} files.`);
