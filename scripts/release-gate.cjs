#!/usr/bin/env node
// release-gate.cjs: no next release while the last one has no green check.
//
// A release is green once its after-release check passed: validation-parity.mjs printed "mismatches=0" with npm and the
// Worker on the released versions (INTERNAL-GITHUB-HANDOFF.md step 0.6). The ledger keeps one green line per version.
//
//   node scripts/release-gate.cjs check npm --version <v>      release.yml, before publishing: the version npm serves now
//                                                              must be green (or <v> is what npm already serves: a re-run)
//   node scripts/release-gate.cjs check worker --ledger <f> --index <src/index.ts>
//                                                              the Worker deploy, before wrangler: the last deployed Worker
//                                                              version must be green (or the same version: a re-deploy)
//   node scripts/release-gate.cjs record worker --ledger <f> --index <src/index.ts>
//                                                              after wrangler deploy: the deployed version becomes the last one
//   node scripts/release-gate.cjs green npm|worker --version <v> --parity <log> [--ledger <f>]
//                                                              after the live check: <log> is validation-parity's output and
//                                                              must say mismatches=0
//
// The npm ledger (release-checks.json beside mcp/) is public: it holds versions, dates and the parity line only.
// --published <v> stands in for `npm view` (tests). Exit 1 with one line saying why on any refusal.
const fs = require('fs'), path = require('path'), crypto = require('crypto'), { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PKG = 'brilliant-directories-mcp';

function args(list) {
  const o = { _: [] };
  for (let i = 0; i < list.length; i++) {
    if (list[i].startsWith('--')) { o[list[i].slice(2)] = list[i + 1]; i++; } else o._.push(list[i]);
  }
  return o;
}
function fail(msg) { console.error('RELEASE GATE: ' + msg); process.exit(1); }
function readLedger(file) {
  if (!fs.existsSync(file)) return { npm: {}, worker: {} };
  const l = JSON.parse(fs.readFileSync(file, 'utf8'));
  l.npm = l.npm || {}; l.worker = l.worker || {};
  return l;
}
function writeLedger(file, l) { fs.writeFileSync(file, JSON.stringify(l, null, 2) + '\n'); }
function workerVersion(index) {
  const m = /const SERVER_INFO = \{[^}]*version:\s*"([^"]+)"/.exec(fs.readFileSync(index, 'utf8'));
  if (!m) fail('no SERVER_INFO version in ' + index);
  return m[1];
}
function published(o) {
  if (o.published) return o.published;
  try { return execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['view', PKG, 'version'], { encoding: 'utf8', shell: process.platform === 'win32' }).trim(); }
  catch (e) { fail('could not read the version npm serves (npm view ' + PKG + ' version): ' + String(e.message || e).split('\n')[0]); }
}
const semver = (v) => /^\d+\.\d+\.\d+$/.test(String(v || ''));

function main(argv) {
  const o = args(argv), [cmd, surface] = o._;
  if (!['check', 'record', 'green'].includes(cmd) || !['npm', 'worker'].includes(surface)) fail('usage: check|record|green npm|worker (see the header of this file)');
  const ledgerFile = o.ledger || path.join(ROOT, 'release-checks.json');
  const ledger = readLedger(ledgerFile), book = ledger[surface];

  if (cmd === 'check') {
    if (surface === 'npm') {
      const want = o.version, live = published(o);
      if (!semver(want)) fail('--version must be x.y.z, got ' + want);
      if (live === want) { console.log('RELEASE GATE OK: npm already serves ' + want + ' (a re-run of that release)'); return; }
      if (!book[live] || !book[live].green) fail('npm serves ' + live + ', which has no green check. Run validation-parity.mjs against the live Worker and record it: node scripts/release-gate.cjs green npm --version ' + live + ' --parity <log>. Then release ' + want + '.');
      console.log('RELEASE GATE OK: ' + live + ' is green (' + book[live].green + '); ' + want + ' may go out');
      return;
    }
    if (!o.index) fail('--index <src/index.ts> is required for the worker');
    const want = workerVersion(o.index), last = ledger.worker_last;
    if (!last) fail('the ledger names no last Worker deploy. Record the live one first: node release-gate.cjs green worker --version <live version> --parity <log> --ledger ' + ledgerFile);
    if (last === want) { console.log('RELEASE GATE OK: the Worker is already ' + want + ' (a re-deploy)'); return; }
    if (!book[last] || !book[last].green) fail('the last Worker deploy, ' + last + ', has no green check. Run validation-parity.mjs and record it: node release-gate.cjs green worker --version ' + last + ' --parity <log> --ledger ' + ledgerFile + '. Then deploy ' + want + '.');
    console.log('RELEASE GATE OK: Worker ' + last + ' is green (' + book[last].green + '); ' + want + ' may deploy');
    return;
  }

  if (cmd === 'record') {
    if (surface !== 'worker') fail('npm releases are not recorded: the gate reads the version npm serves');
    if (!o.index) fail('--index <src/index.ts> is required for the worker');
    const v = workerVersion(o.index);
    ledger.worker_last = v;
    book[v] = Object.assign({ deployed: new Date().toISOString().slice(0, 10) }, book[v] || {});
    writeLedger(ledgerFile, ledger);
    console.log('RELEASE GATE: Worker ' + v + ' recorded as the last deploy; it needs a green check before the next one');
    return;
  }

  // green
  const v = o.version;
  if (!semver(v)) fail('--version must be x.y.z, got ' + v);
  if (!o.parity || !fs.existsSync(o.parity)) fail('--parity <log> must name the saved output of validation-parity.mjs');
  const log = fs.readFileSync(o.parity, 'utf8');
  const lines = log.split(/\r?\n/).filter((l) => /\bmismatches=\d+/.test(l));
  if (!lines.length) fail(o.parity + ' has no "mismatches=" line: it is not a validation-parity.mjs output');
  const bad = lines.find((l) => !/\bmismatches=0\b/.test(l));
  if (bad) fail('the check is not green: ' + bad.trim());
  if (surface === 'worker' && ledger.worker_last && ledger.worker_last !== v) fail('the last Worker deploy is ' + ledger.worker_last + ', not ' + v + ': green the version that is live');
  if (surface === 'npm') { const live = published(o); if (live !== v) fail('npm serves ' + live + ', not ' + v + ': green the version that is live'); }
  book[v] = Object.assign({}, book[v] || {}, {
    green: new Date().toISOString().slice(0, 10),
    check: lines[lines.length - 1].trim().slice(0, 200),
    log_sha256: crypto.createHash('sha256').update(log).digest('hex').slice(0, 12),
  });
  if (surface === 'worker' && !ledger.worker_last) ledger.worker_last = v;
  writeLedger(ledgerFile, ledger);
  console.log('RELEASE GATE: ' + surface + ' ' + v + ' is green');
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { main };
