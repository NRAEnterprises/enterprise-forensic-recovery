import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const result = await exec('npm', ['pack', '--json', '--dry-run'], { encoding: 'utf8' });
const metadata = JSON.parse(result.stdout)[0];
const files = metadata.files.map((entry) => entry.path);
const required = ['package.json', 'README.md', 'INSTALL.md', 'SECURITY.md', 'LICENSE', 'bin/recovery.js', 'src/index.js'];
const forbidden = [
  /(^|\/)(\.git|node_modules|cases|coverage|test|tests|\.github)(\/|$)/,
  /(^|\/)([^/]+\.tgz)$/,
  /(^|\/)(\.env|.*\.log)$/,
  /(^|\/)(native\/recovery-native\/target)(\/|$)/,
];
const missing = required.filter((file) => !files.includes(file));
const leaked = files.filter((file) => forbidden.some((pattern) => pattern.test(file)));
if (missing.length || leaked.length) {
  console.error(JSON.stringify({ schema: 'recovery.package-content/v1', ok: false, missing, leaked, files }, null, 2));
  process.exit(1);
}
console.log(JSON.stringify({
  schema: 'recovery.package-content/v1',
  ok: true,
  package: metadata.id,
  entryCount: metadata.entryCount,
  unpackedSize: metadata.unpackedSize,
  requiredPresent: required.length,
  leaked: [],
}, null, 2));
