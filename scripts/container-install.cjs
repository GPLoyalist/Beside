// First-party runner inside a network-disabled Linux container. The local
// registry serves only reviewed archives; package lifecycle scripts stay off.
const http = require('node:http');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const inventory = JSON.parse(fs.readFileSync('/work/reviewed-packages.json'));
for (const pkg of inventory) {
  const bytes = fs.readFileSync(`/work/artifacts/${pkg.archive}`);
  const [algorithm, expected] = pkg.integrity.split('-');
  if (crypto.createHash(algorithm).update(bytes).digest('base64') !== expected) throw Error(`Integrity mismatch: ${pkg.name}`);
}
const byPath = new Map(inventory.map(pkg => [new URL(pkg.url).pathname, pkg]));
const server = http.createServer((req, res) => {
  const pkg = byPath.get(req.url);
  if (!pkg) { res.writeHead(404); return res.end(); }
  res.end(fs.readFileSync(`/work/artifacts/${pkg.archive}`));
});
server.listen(4873, '127.0.0.1', () => {
  const child = spawn(process.execPath, ['/pnpm/bin/pnpm.cjs', 'install', '--frozen-lockfile', '--ignore-scripts', '--no-optional', '--prod'], {
    cwd: '/work', stdio: 'inherit', env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp/home', CI: 'true' },
  });
  child.on('exit', code => server.close(() => { process.exitCode = code ?? 1; }));
});
