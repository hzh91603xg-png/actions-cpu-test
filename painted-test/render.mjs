// Temporary CPU oversell probe (2026-12-21 evening peak). Replaces render.mjs
// for one painted-shard run; original restored right after with [skip ci].
import { Worker } from 'node:worker_threads';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).map(a => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? true]; }));
const ITER = Number(process.env.PROBE_ITER || 15000000);
const SUSTAINED_MS = Number(process.env.PROBE_SUSTAINED_MS || 60000);

function sh(cmd) { try { return execSync(cmd, { encoding: 'utf8' }).trim(); } catch (e) { return 'ERR ' + e.message; } }
function steal() {
  const line = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].split(/\s+/).slice(1).map(Number);
  const total = line.reduce((a, b) => a + b, 0);
  return { total, steal: line[7] || 0, idle: (line[3] || 0) + (line[4] || 0) };
}
function cpuStat() {
  const out = {};
  for (const p of ['/sys/fs/cgroup/cpu.max', '/sys/fs/cgroup/cpu.stat']) {
    try { out[p] = fs.readFileSync(p, 'utf8').trim().replace(/\n/g, ' | '); } catch { out[p] = 'absent'; }
  }
  return out;
}

console.log('PROBE sheet=' + args.sheet + ' utc=' + new Date().toISOString() + ' host=' + os.hostname());
console.log('PROBE cpus=' + os.cpus().length + ' model=' + (os.cpus()[0]?.model || '?'));
console.log('PROBE lscpu: ' + sh("lscpu | grep -E '^(Model name|CPU\\(s\\)|Thread|Core|Socket|CPU max MHz|CPU MHz|Hypervisor|Virtualization)' | tr '\\n' ';'"));
console.log('PROBE mem: ' + sh("free -m | head -2 | tail -1"));
console.log('PROBE cgroup: ' + JSON.stringify(cpuStat()));

const workerCode = `
const { parentPort, workerData } = require('node:worker_threads');
function work(n) { let x = 0; for (let i = 0; i < n; i++) { x += Math.sin(i) * Math.cos(x); } return x; }
if (workerData.mode === 'fixed') {
  const t = Date.now(); const x = work(workerData.iter);
  parentPort.postMessage({ ms: Date.now() - t, x });
} else {
  const deadline = Date.now() + workerData.ms; let chunks = 0; let x = 0;
  while (Date.now() < deadline) { x += work(1000000); chunks++; }
  parentPort.postMessage({ chunks, x });
}`;
function runWorkers(count, data) {
  return Promise.all(Array.from({ length: count }, () => new Promise((resolve, reject) => {
    const w = new Worker(workerCode, { eval: true, workerData: data });
    w.on('message', resolve); w.on('error', reject);
  })));
}

for (let round = 1; round <= 2; round++) {
  let t = Date.now();
  const serial = await runWorkers(1, { mode: 'fixed', iter: ITER });
  const serialMs = Date.now() - t;
  t = Date.now();
  const par = await runWorkers(4, { mode: 'fixed', iter: ITER });
  const parMs = Date.now() - t;
  const scaling = (4 * serial[0].ms / Math.max(...par.map(p => p.ms))).toFixed(3);
  console.log(`PROBE round=${round} serial_ms=${serialMs} worker_ms=${serial[0].ms} parallel4_ms=${parMs} worker_ms=${par.map(p => p.ms).join(',')} scaling=${scaling}`);
}

// Sustained full load: delivered cores + steal + throughput vs serial rate.
const s0 = steal(); const u0 = process.cpuUsage(); const t0 = Date.now();
const sus = await runWorkers(4, { mode: 'timed', ms: SUSTAINED_MS });
const wallMs = Date.now() - t0; const u1 = process.cpuUsage(u0); const s1 = steal();
const delivered = ((u1.user + u1.system) / 1000 / wallMs).toFixed(3);
const stealPct = (100 * (s1.steal - s0.steal) / Math.max(1, s1.total - s0.total)).toFixed(3);
const totalIter = sus.reduce((a, b) => a + b.chunks, 0) * 1000000;
console.log(`PROBE sustained wall_ms=${wallMs} delivered_cores=${delivered} steal_pct=${stealPct} chunks=${sus.map(p => p.chunks).join(',')} total_miter=${(totalIter / 1e6).toFixed(0)} miter_per_sec=${(totalIter / 1e6 / (wallMs / 1000)).toFixed(2)}`);
console.log('PROBE cgroup_after: ' + JSON.stringify(cpuStat()));
console.log('PROBE done utc=' + new Date().toISOString());

// Dummy output so the workflow's upload/commit-back steps succeed.
const out = args.out || 'out/check/actions-probe.jpg';
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
