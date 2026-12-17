const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const APP_DIR = path.resolve(__dirname, '..');
const ENV_PATH = path.join(APP_DIR, '.env');
const BENCH_DIR = path.resolve(__dirname, '../../benchmark');
const BASE_URL = 'http://localhost:3000';

const SCENARIOS = [
  { key: 'customers_7', path: '/customers/7' },
  { key: 'customers_all', path: '/customers' },
  { key: 'products', path: '/products' },
];

const CONNECTIONS = 20;
const DURATION_SEC = 15;
const WARMUP_SEC = 5;
const REPEATS = 3;

let useSgDocker = false;
try {
  execSync('docker ps >/dev/null 2>&1', { stdio: 'ignore' });
} catch {
  useSgDocker = true;
}

function runCmd(cmd, { maxBuffer = 10 * 1024 * 1024 } = {}) {
  return execSync(cmd, {
    cwd: APP_DIR,
    encoding: 'utf8',
    maxBuffer,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function dockerCmd(subcmd) {
  const escaped = subcmd.replace(/"/g, '\\"');
  const full = useSgDocker ? `sg docker -c "docker ${escaped}"` : `docker ${subcmd}`;
  return runCmd(full);
}

function composeCmd(subcmd) {
  return dockerCmd(`compose -p ddbms-commerce ${subcmd}`);
}

function setEnvVar(key, val) {
  let content = fs.readFileSync(ENV_PATH, 'utf8');
  const regex = new RegExp(`^${key}=.*$`, 'm');
  if (regex.test(content)) {
    content = content.replace(regex, `${key}=${val}`);
  } else {
    content += `\n${key}=${val}\n`;
  }
  fs.writeFileSync(ENV_PATH, content, 'utf8');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCluster(expectedShardCount, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      if (res.ok) {
        const data = await res.json();
        if (data.status === 'ok' && data.shardCount === expectedShardCount && data.shards.length === expectedShardCount) {
          return data;
        }
      }
    } catch {
      // retry
    }
    await sleep(500);
  }
  throw new Error(`Timeout waiting for SHARD_COUNT=${expectedShardCount} to become healthy`);
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function configureShards(shardCount) {
  console.log(`\n==================== KONFIGURASI ${shardCount} SHARD ====================`);
  const activeServices = [];
  const inactiveServices = [];
  for (let i = 1; i <= 3; i += 1) {
    if (i <= shardCount) activeServices.push(`shard${i}`);
    else inactiveServices.push(`shard${i}`);
  }

  if (inactiveServices.length > 0) {
    composeCmd(`stop ${inactiveServices.join(' ')}`);
  }
  composeCmd(`up -d ${activeServices.join(' ')}`);

  // Wait for active shard containers healthy
  for (let i = 0; i < 30; i += 1) {
    const containers = activeServices.map((s) => `ddbms_${s}`).join(' ');
    const statuses = dockerCmd(`inspect --format "{{.State.Health.Status}}" ${containers}`).split('\n');
    if (statuses.every((st) => st.trim() === 'healthy')) break;
    await sleep(1000);
  }

  setEnvVar('SHARD_COUNT', String(shardCount));
  setEnvVar('COMMIT_DELAY', '0');
  setEnvVar('AUTO_RECOVERY', 'true');
  composeCmd('up -d api');
  const health = await waitForCluster(shardCount);

  const limits = dockerCmd(
    `inspect --format "{{.Name}}:Mem={{.HostConfig.Memory}},NanoCpus={{.HostConfig.NanoCpus}}" ${activeServices.map((s) => `ddbms_${s}`).join(' ')}`
  );
  console.log('[limits]', limits.replace(/\n/g, ' | '));
  console.log('[health]', `status=${health.status}, shardCount=${health.shardCount}`);

  console.log(`[seed] Truncate & seed untuk SHARD_COUNT=${shardCount}...`);
  const seedOut = runCmd(`node scripts/seed.js --shards=${shardCount}`);
  console.log(seedOut);

  // Verify customer 7 exists
  const c7 = await fetch(`${BASE_URL}/customers/7`).then((r) => r.json());
  if (!c7.customer || c7.customer.id !== 7) {
    throw new Error(`Customer #7 missing on SHARD_COUNT=${shardCount}`);
  }
  console.log(`[verify] Customer #7 berada di Shard ${c7.shard}, saldo=${c7.customer.balance}`);
}

async function runAutocannon(url, durationSec, jsonOut) {
  const jsonFlag = jsonOut ? '--json' : '';
  const cmd = `npx --yes autocannon -c ${CONNECTIONS} -d ${durationSec} ${jsonFlag} ${url}`;
  const out = runCmd(cmd);
  return jsonOut ? JSON.parse(out) : out;
}

async function main() {
  fs.mkdirSync(BENCH_DIR, { recursive: true });
  const summary = {
    executedAt: new Date().toISOString(),
    connections: CONNECTIONS,
    durationSec: DURATION_SEC,
    warmupSec: WARMUP_SEC,
    repeats: REPEATS,
    results: [],
  };

  for (const shardCount of [1, 2, 3]) {
    await configureShards(shardCount);

    for (const sc of SCENARIOS) {
      const url = `${BASE_URL}${sc.path}`;
      console.log(`\n--- Benchmark shard=${shardCount} endpoint=${sc.path} ---`);
      console.log(`Warmup ${WARMUP_SEC}s...`);
      await runAutocannon(url, WARMUP_SEC, false);
      await sleep(1500);

      const runs = [];
      for (let r = 1; r <= REPEATS; r += 1) {
        const raw = await runAutocannon(url, DURATION_SEC, true);
        const fileName = `shard${shardCount}_${sc.key}_run${r}.json`;
        const filePath = path.join(BENCH_DIR, fileName);
        fs.writeFileSync(filePath, JSON.stringify(raw, null, 2));

        const metrics = {
          run: r,
          file: fileName,
          rps: raw.requests.average,
          latencyAvgMs: raw.latency.average,
          latencyP99Ms: raw.latency.p99,
          errors: raw.errors,
          non2xx: raw.non2xx,
          ok2xx: raw['2xx'],
        };
        runs.push(metrics);
        console.log(
          `  Run ${r}: RPS=${metrics.rps}, avg=${metrics.latencyAvgMs}ms, p99=${metrics.latencyP99Ms}ms, errors=${metrics.errors}, non2xx=${metrics.non2xx}`
        );
        await sleep(1500);
      }

      const med = {
        shardCount,
        endpoint: sc.path,
        medianRps: median(runs.map((x) => x.rps)),
        medianLatencyAvgMs: median(runs.map((x) => x.latencyAvgMs)),
        medianLatencyP99Ms: median(runs.map((x) => x.latencyP99Ms)),
        medianErrors: median(runs.map((x) => x.errors)),
        medianNon2xx: median(runs.map((x) => x.non2xx)),
        runs,
      };
      summary.results.push(med);
      console.log(
        `  => MEDIAN (shard=${shardCount}, ${sc.path}): RPS=${med.medianRps}, avg=${med.medianLatencyAvgMs}ms, p99=${med.medianLatencyP99Ms}ms, errors=${med.medianErrors}, non2xx=${med.medianNon2xx}`
      );
    }
  }

  // Restore 3-shard healthy baseline
  console.log('\n==================== PULIHKAN KONFIGURASI 3 SHARD ====================');
  await configureShards(3);

  const summaryPath = path.join(BENCH_DIR, 'summary.json');
  fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
  console.log(`\nRingkasan benchmark tersimpan di: ${summaryPath}`);
}

main().catch((err) => {
  console.error('[benchmark] ERROR:', err);
  process.exit(1);
});
