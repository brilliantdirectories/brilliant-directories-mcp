#!/usr/bin/env node
// release-gate.test.cjs: node scripts/release-gate.test.cjs. Runs the gate as release.yml and the Worker deploy run it,
// on a throw-away ledger, with --published standing in for npm. Prints PASS/FAIL per check, exits 1 on any FAIL.
const fs = require('fs'), os = require('os'), path = require('path'), { spawnSync } = require('child_process');

const GATE = path.join(__dirname, 'release-gate.cjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relgate-'));
const ledger = path.join(dir, 'ledger.json'), wledger = path.join(dir, 'worker-ledger.json'), index = path.join(dir, 'index.ts');
const log = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const green = log('green.log', 'tools npm=210 worker=210; rejection probes=180; mismatches=0\n');
const red = log('red.log', 'tools npm=210 worker=209; rejection probes=180; mismatches=3\n');
const other = log('other.log', 'npm test passed\n');
const worker = (v) => fs.writeFileSync(index, 'const SERVER_INFO = { name: "brilliant-directories-mcp", version: "' + v + '" } as const;\n');
const run = (...a) => { const r = spawnSync(process.execPath, [GATE, ...a], { encoding: 'utf8' }); return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') }; };
let failed = 0;
const check = (name, cond, r) => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond || !r ? '' : '\n     ' + r.out.trim())); if (!cond) failed++; };

// npm: the version npm serves is the last release.
let r = run('check', 'npm', '--version', '1.0.1', '--published', '1.0.0', '--ledger', ledger);
check('npm: no green check for the served version refuses the next release', !r.ok && /1\.0\.0, which has no green check/.test(r.out), r);
r = run('check', 'npm', '--version', '1.0.0', '--published', '1.0.0', '--ledger', ledger);
check('npm: a re-run of the release npm already serves goes through', r.ok, r);
r = run('green', 'npm', '--version', '1.0.0', '--parity', red, '--published', '1.0.0', '--ledger', ledger);
check('npm: a parity log with mismatches is not green', !r.ok && /not green: .*mismatches=3/.test(r.out), r);
r = run('green', 'npm', '--version', '1.0.0', '--parity', other, '--published', '1.0.0', '--ledger', ledger);
check('npm: a log that is not a parity output is not green', !r.ok && /not a validation-parity/.test(r.out), r);
r = run('green', 'npm', '--version', '1.0.0', '--parity', green, '--published', '0.9.9', '--ledger', ledger);
check('npm: only the version npm serves can be made green', !r.ok && /npm serves 0\.9\.9, not 1\.0\.0/.test(r.out), r);
r = run('green', 'npm', '--version', '1.0.0', '--parity', green, '--published', '1.0.0', '--ledger', ledger);
check('npm: mismatches=0 on the served version records it green', r.ok && JSON.parse(fs.readFileSync(ledger, 'utf8')).npm['1.0.0'].check.includes('mismatches=0'), r);
r = run('check', 'npm', '--version', '1.0.1', '--published', '1.0.0', '--ledger', ledger);
check('npm: once the served version is green the next release goes through', r.ok, r);
r = run('check', 'npm', '--version', '1.0.2', '--published', '1.0.1', '--ledger', ledger);
check('npm: after 1.0.1 is out, 1.0.2 waits for 1.0.1\'s green check', !r.ok && /1\.0\.1, which has no green check/.test(r.out), r);
r = run('check', 'npm', '--version', 'v1.0.2', '--published', '1.0.1', '--ledger', ledger);
check('npm: a malformed version is refused', !r.ok && /must be x\.y\.z/.test(r.out), r);

// worker: the ledger keeps the last deploy.
worker('3.0.1');
r = run('check', 'worker', '--ledger', wledger, '--index', index);
check('worker: no recorded deploy refuses until the live one is green', !r.ok && /names no last Worker deploy/.test(r.out), r);
r = run('green', 'worker', '--version', '3.0.0', '--parity', green, '--ledger', wledger);
check('worker: greening the live version records it as the last deploy', r.ok && JSON.parse(fs.readFileSync(wledger, 'utf8')).worker_last === '3.0.0', r);
r = run('check', 'worker', '--ledger', wledger, '--index', index);
check('worker: the next version deploys after a green one', r.ok, r);
r = run('record', 'worker', '--ledger', wledger, '--index', index);
check('worker: a deploy is recorded as the last one', r.ok && JSON.parse(fs.readFileSync(wledger, 'utf8')).worker_last === '3.0.1', r);
r = run('check', 'worker', '--ledger', wledger, '--index', index);
check('worker: re-deploying the same version goes through', r.ok, r);
worker('3.0.2');
r = run('check', 'worker', '--ledger', wledger, '--index', index);
check('worker: the next deploy waits for the last one\'s green check', !r.ok && /3\.0\.1, has no green check/.test(r.out), r);
r = run('green', 'worker', '--version', '3.0.0', '--parity', green, '--ledger', wledger);
check('worker: an older version cannot be greened in place of the live one', !r.ok && /last Worker deploy is 3\.0\.1/.test(r.out), r);
r = run('green', 'worker', '--version', '3.0.1', '--parity', green, '--ledger', wledger);
r = run('check', 'worker', '--ledger', wledger, '--index', index);
check('worker: once 3.0.1 is green, 3.0.2 deploys', r.ok, r);
r = run('record', 'npm', '--ledger', ledger);
check('npm releases are never recorded by hand (npm itself says what is out)', !r.ok, r);

// Wiring: release.yml runs the gate before publishing; the Worker deploy runs it before wrangler and records after.
const yml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'release.yml'), 'utf8');
const gateAt = yml.indexOf('node scripts/release-gate.cjs check npm --version'), pubAt = yml.indexOf('npm publish --provenance');
check('release.yml runs the gate before npm publish', gateAt > 0 && pubAt > gateAt);
// The Worker deploy is scripts/deploy.mjs in the hosted package: the gate check, then wrangler deploy, then the record.
const deploy = path.join(__dirname, '..', '..', 'brilliant-directories-mcp-hosted', 'scripts', 'deploy.mjs');
if (fs.existsSync(deploy)) {
  const d = fs.readFileSync(deploy, 'utf8');
  // Each step is matched from the start of its line, so a commented-out step counts as missing.
  const at = (re) => { const m = re.exec(d); return m ? m.index : -1; };
  const checkAt = at(/^[ \t]*node\(GATE, "check", "worker"/m), upAt = at(/^[ \t]*(?:const \w+ = )?(?:await )?wrangler\(\["deploy"/m), recAt = at(/^[ \t]*node\(GATE, "record", "worker"/m);
  check('deploy.mjs points GATE at release-gate.cjs', /const GATE = "[^"]*release-gate\.cjs"/.test(d));
  check('the Worker deploy checks the gate before wrangler and records after', checkAt > 0 && upAt > checkAt && recAt > upAt);
} else check('the hosted deploy.mjs is where this test looks for it', false);
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? failed + ' FAILED' : 'ALL PASS');
process.exit(failed ? 1 : 0);
