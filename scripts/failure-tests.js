const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { getShardId } = require('../src/router');

const APP_DIR = path.resolve(__dirname, '..');
const ENV_PATH = path.join(APP_DIR, '.env');
const envConfig = dotenv.parse(fs.readFileSync(ENV_PATH, 'utf8'));
const BASE_URL = process.env.API_BASE_URL || 'http://localhost:3000';
const REPORT_PATH = path.resolve(__dirname, '../../logs/failure-tests-result.json');

let useSgDocker = false;
try {
  execSync('docker ps >/dev/null 2>&1', { stdio: 'ignore' });
} catch {
  useSgDocker = true;
}

function runCmd(cmd, { allowFail = false } = {}) {
  try {
    return execSync(cmd, { cwd: APP_DIR, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    if (allowFail) {
      return (err.stdout || '') + (err.stderr || '');
    }
    throw err;
  }
}

function dockerCmd(subcmd, opts = {}) {
  const escaped = subcmd.replace(/"/g, '\\"');
  const full = useSgDocker ? `sg docker -c "docker ${escaped}"` : `docker ${subcmd}`;
  return runCmd(full, opts);
}

function composeCmd(subcmd, opts = {}) {
  return dockerCmd(`compose -p ddbms-commerce ${subcmd}`, opts);
}

function psqlShard(container, sql, opts = {}) {
  const singleLine = sql.replace(/\s+/g, ' ').trim();
  const user = envConfig.POSTGRES_USER || 'ddbms';
  const db = envConfig.POSTGRES_DB || 'ddbms_commerce';
  return dockerCmd(`exec ${container} psql -U ${user} -d ${db} -c "${singleLine.replace(/"/g, '\\"')}"`, opts);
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

async function req(method, endpoint, body) {
  const t0 = performance.now();
  const options = { method, headers: {} };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const res = await fetch(`${BASE_URL}${endpoint}`, options);
  const ms = Math.round(performance.now() - t0);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, ms, data };
}

async function waitForApiHealthy(timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await req('GET', '/health');
      if (r.status === 200 && r.data.status === 'ok') return r;
    } catch {
      // retry
    }
    await sleep(400);
  }
  throw new Error('Timeout waiting for API & all shards to become healthy');
}

async function waitForApiReachable(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await req('GET', '/health');
      if (r.data && r.data.shards) return r;
    } catch {
      // retry
    }
    await sleep(400);
  }
  throw new Error('Timeout waiting for API to respond');
}

function printHeader(title) {
  console.log('\n================================================================');
  console.log(title);
  console.log('================================================================');
}

async function main() {
  const report = {
    executedAt: new Date().toISOString(),
    scenarios: {},
  };

  printHeader('PERSIAPAN: Reset seed (1.000 pelanggan, 20 produk, saldo 1.000)');
  setEnvVar('COMMIT_DELAY', '0');
  setEnvVar('COMMIT_DELAY_MODE', 'after_decision');
  setEnvVar('AUTO_RECOVERY', 'true');
  composeCmd('up -d shard1 shard2 shard3 api');
  await waitForApiHealthy();
  console.log(runCmd('node scripts/seed.js'));

  // ------------------------------------------------------------------
  // SKENARIO 1: Transfer lintas shard sukses (total saldo tetap)
  // ------------------------------------------------------------------
  printHeader('SKENARIO 1: Transfer lintas shard sukses (total saldo tetap)');
  console.log('Langkah 1: Cek saldo awal global dan lokasi shard customer #1 serta #7.');
  const balBefore1 = await req('GET', '/total-balance');
  const c1 = await req('GET', '/customers/1');
  const c7 = await req('GET', '/customers/7');
  console.log(`- Customer #1 ada di Shard ${c1.data.shard} (saldo: ${c1.data.customer.balance})`);
  console.log(`- Customer #7 ada di Shard ${c7.data.shard} (saldo: ${c7.data.customer.balance})`);
  console.log(`- Total saldo awal: ${balBefore1.data.totalBalance}`);

  console.log('Langkah 2: Kirim POST /transfer sebesar 250 dari customer #1 ke #7 (2PC).');
  const tx1 = await req('POST', '/transfer', { from_customer_id: 1, to_customer_id: 7, amount: 250 });
  console.log(`- HTTP ${tx1.status} (${tx1.ms}ms): mode=${tx1.data.mode}, gid=${tx1.data.gid}, fromBalance=${tx1.data.fromBalance}, toBalance=${tx1.data.toBalance}`);

  const balAfter1 = await req('GET', '/total-balance');
  const pc1 = await req('GET', '/2pc/status');
  const preparedCount1 = pc1.data.preparedByShard.reduce((s, x) => s + x.preparedXacts.length, 0);
  console.log(`Langkah 3: Verifikasi total saldo sesudah transfer = ${balAfter1.data.totalBalance}, sisa prepared xacts = ${preparedCount1}`);

  report.scenarios.scenario1 = {
    totalBalanceBefore: balBefore1.data.totalBalance,
    totalBalanceAfter: balAfter1.data.totalBalance,
    transfer: tx1,
    remainingPreparedXacts: preparedCount1,
  };

  // ------------------------------------------------------------------
  // SKENARIO 2: Transfer melebihi saldo (abort, 0 prepared transaction)
  // ------------------------------------------------------------------
  printHeader('SKENARIO 2: Transfer melebihi saldo (abort, tidak ada prepared transaction tersisa)');
  console.log('Langkah 1: Kirim POST /transfer sebesar 99999 dari customer #1 (saldo 750) ke #7.');
  const tx2 = await req('POST', '/transfer', { from_customer_id: 1, to_customer_id: 7, amount: 99999 });
  console.log(`- HTTP ${tx2.status} (${tx2.ms}ms): error="${tx2.data.error}", mode=${tx2.data.mode}, shard=${tx2.data.shard}`);

  const balAfter2 = await req('GET', '/total-balance');
  const pc2 = await req('GET', '/2pc/status');
  const preparedCount2 = pc2.data.preparedByShard.reduce((s, x) => s + x.preparedXacts.length, 0);
  console.log(`Langkah 2: Verifikasi total saldo tetap ${balAfter2.data.totalBalance}, sisa prepared xacts = ${preparedCount2}`);

  report.scenarios.scenario2 = {
    transfer: tx2,
    totalBalanceAfter: balAfter2.data.totalBalance,
    remainingPreparedXacts: preparedCount2,
  };

  // ------------------------------------------------------------------
  // SKENARIO 3: Koordinator di-kill saat in-doubt, tunjukkan lock, lalu recovery
  // ------------------------------------------------------------------
  printHeader('SKENARIO 3: Koordinator di-kill saat in-doubt, tunjukkan lock, lalu recovery');
  console.log('Langkah 1: Set COMMIT_DELAY=8000ms (after_decision) & recreate ddbms_api.');
  setEnvVar('COMMIT_DELAY', '8000');
  setEnvVar('COMMIT_DELAY_MODE', 'after_decision');
  setEnvVar('AUTO_RECOVERY', 'true');
  composeCmd('up -d api');
  const hDelay = await waitForApiHealthy();
  console.log(`- Health check: commitDelayMs=${hDelay.data.commitDelayMs}, mode=${hDelay.data.commitDelayMode}`);

  console.log('Langkah 2: Jalankan transfer lintas shard #1 -> #7 sebesar 100 secara paralel, lalu kill koordinator saat jeda.');
  const pendingTransfer = fetch(`${BASE_URL}/transfer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ from_customer_id: 1, to_customer_id: 7, amount: 100 }),
  }).catch((e) => ({ aborted: e.message }));

  await sleep(1500);
  dockerCmd('kill ddbms_api');
  await pendingTransfer;
  console.log('- Container ddbms_api di-kill saat berada pada fase in-doubt (setelah keputusan COMMIT ditulis).');

  console.log('Langkah 3: Inspeksi pg_prepared_xacts, pg_locks, dan uji kontensi lock di shard1.');
  const pxShard1 = psqlShard('ddbms_shard1', 'SELECT gid, prepared, owner, database FROM pg_prepared_xacts;');
  const pxShard2 = psqlShard('ddbms_shard2', 'SELECT gid, prepared, owner, database FROM pg_prepared_xacts;');
  const locksShard1 = psqlShard(
    'ddbms_shard1',
    "SELECT l.locktype, COALESCE(l.relation::regclass::text, '-') AS relation, l.mode, l.granted, l.virtualtransaction, l.transactionid FROM pg_locks l WHERE l.pid IS NULL ORDER BY l.locktype, relation;"
  );
  const lockContention = psqlShard(
    'ddbms_shard1',
    "SET lock_timeout = '800ms'; UPDATE accounts SET balance = balance WHERE customer_id = 7;",
    { allowFail: true }
  );
  console.log('--- pg_prepared_xacts (shard1) ---\n' + pxShard1);
  console.log('--- pg_prepared_xacts (shard2) ---\n' + pxShard2);
  console.log('--- pg_locks milik prepared transaction (shard1) ---\n' + locksShard1);
  console.log('--- Uji update baris customer #7 saat in-doubt ---\n' + lockContention);

  console.log('Langkah 4: Nyalakan kembali ddbms_api agar auto-recovery berjalan.');
  composeCmd('up -d api');
  await waitForApiHealthy();
  await sleep(1000);

  const apiLogs = dockerCmd('logs --tail 10 ddbms_api');
  const c1After3 = await req('GET', '/customers/1');
  const c7After3 = await req('GET', '/customers/7');
  const balAfter3 = await req('GET', '/total-balance');
  const pc3 = await req('GET', '/2pc/status');
  const preparedCount3 = pc3.data.preparedByShard.reduce((s, x) => s + x.preparedXacts.length, 0);
  console.log('--- Log ddbms_api sesudah restart ---\n' + apiLogs);
  console.log(`- Saldo #1 sesudah recovery: ${c1After3.data.customer.balance}, Saldo #7: ${c7After3.data.customer.balance}`);
  console.log(`- Total saldo: ${balAfter3.data.totalBalance}, sisa prepared xacts: ${preparedCount3}`);

  // Kembalikan COMMIT_DELAY=0 untuk Skenario 4
  setEnvVar('COMMIT_DELAY', '0');
  composeCmd('up -d api');
  await waitForApiHealthy();

  report.scenarios.scenario3 = {
    pxShard1,
    pxShard2,
    locksShard1,
    lockContention,
    customer1After: c1After3.data.customer.balance,
    customer7After: c7After3.data.customer.balance,
    totalBalanceAfter: balAfter3.data.totalBalance,
    remainingPreparedXacts: preparedCount3,
  };

  // ------------------------------------------------------------------
  // SKENARIO 4: Satu shard dimatikan -> ukur semua endpoint -> pulihkan
  // ------------------------------------------------------------------
  printHeader('SKENARIO 4: Matikan shard2, ukur respons SEMUA endpoint, lalu pulihkan');
  console.log('Langkah 1: Cari contoh customer pada shard3 untuk uji perbandingan.');
  const listRes = await req('GET', '/customers');
  const custOnShard3 = listRes.data.customers.find((c) => c.shard === 3)?.id || 1001;
  let idOnShard1 = 1002;
  while (getShardId(idOnShard1, 3) !== 1) idOnShard1 += 1;

  console.log('Langkah 2: Matikan container ddbms_shard2 (`docker compose stop shard2`).');
  composeCmd('stop shard2');
  await sleep(1000);

  const endpointTests = [
    { name: 'GET /health', run: () => req('GET', '/health') },
    { name: 'GET /customers/7 (shard 1 UP)', run: () => req('GET', '/customers/7') },
    { name: 'GET /customers/1 (shard 2 DOWN)', run: () => req('GET', '/customers/1') },
    { name: 'GET /customers (scatter-gather)', run: () => req('GET', '/customers') },
    {
      name: 'POST /customers (auto-id butuh max semua shard)',
      run: () => req('POST', '/customers', { name: 'Uji Gagal', email: 'uji@ddbms.local', initialBalance: 100 }),
    },
    {
      name: `POST /customers (explicit id=${idOnShard1} pada shard 1 UP)`,
      run: () => req('POST', '/customers', { id: idOnShard1, name: 'Uji Lokal', email: `uji${idOnShard1}@ddbms.local`, initialBalance: 100 }),
    },
    {
      name: 'POST /orders (customer #7 di shard 1 UP)',
      run: () => req('POST', '/orders', { customer_id: 7, product_id: 3, quantity: 1 }),
    },
    {
      name: 'POST /orders (customer #1 di shard 2 DOWN)',
      run: () => req('POST', '/orders', { customer_id: 1, product_id: 3, quantity: 1 }),
    },
    { name: 'GET /products (random replica + failover)', run: () => req('GET', '/products') },
    {
      name: 'POST /products (2PC semua replika)',
      run: () => req('POST', '/products', { id: 99, name: 'Produk Gagal 2PC', price: 10, stock: 5 }),
    },
    { name: 'GET /total-balance (agregasi konsisten)', run: () => req('GET', '/total-balance') },
    { name: 'GET /stats (agregasi partial)', run: () => req('GET', '/stats') },
    {
      name: `POST /transfer (lokal shard 1/3: #7 -> #${custOnShard3} atau #2)`,
      run: async () => {
        // Find another customer on shard 1 for same-shard local transfer
        const cOnS1 = listRes.data.customers.find((c) => c.shard === 1 && c.id !== 7)?.id || 2;
        return req('POST', '/transfer', { from_customer_id: 7, to_customer_id: cOnS1, amount: 10 });
      },
    },
    {
      name: 'POST /transfer (lintas shard melibatkan shard 2 DOWN: #7 -> #1)',
      run: () => req('POST', '/transfer', { from_customer_id: 7, to_customer_id: 1, amount: 10 }),
    },
    { name: 'GET /2pc/status', run: () => req('GET', '/2pc/status') },
  ];

  const duringOutage = [];
  for (const t of endpointTests) {
    const r = await t.run();
    const summary = {
      endpoint: t.name,
      status: r.status,
      ms: r.ms,
      note:
        r.data.error ||
        (r.data.servedByShard ? `servedByShard=${r.data.servedByShard}, failedAttempts=${JSON.stringify(r.data.failedAttempts)}` : '') ||
        (r.data.partial !== undefined ? `partial=${r.data.partial}, count=${r.data.count ?? '-'}` : '') ||
        (r.data.mode ? `mode=${r.data.mode}` : r.data.status || 'ok'),
    };
    duringOutage.push(summary);
    console.log(`- [${summary.status}] ${summary.ms}ms | ${summary.endpoint} -> ${summary.note}`);
  }

  console.log('Langkah 3: Nyalakan kembali shard2 dan buktikan seluruh sistem pulih.');
  composeCmd('start shard2');
  const healthRecovered = await waitForApiHealthy();
  const c1Rec = await req('GET', '/customers/1');
  const balRec = await req('GET', '/total-balance');
  const prodRec = await req('GET', '/products');
  const txRec = await req('POST', '/transfer', { from_customer_id: 1, to_customer_id: 7, amount: 10 });

  console.log(`- GET /health: status=${healthRecovered.data.status} (${healthRecovered.ms}ms)`);
  console.log(`- GET /customers/1: HTTP ${c1Rec.status} (${c1Rec.ms}ms), shard=${c1Rec.data.shard}, balance=${c1Rec.data.customer.balance}`);
  console.log(`- GET /total-balance: HTTP ${balRec.status} (${balRec.ms}ms), totalBalance=${balRec.data.totalBalance}`);
  console.log(`- GET /products: HTTP ${prodRec.status} (${prodRec.ms}ms), servedByShard=${prodRec.data.servedByShard}`);
  console.log(`- POST /transfer #1->#7 (10): HTTP ${txRec.status} (${txRec.ms}ms), mode=${txRec.data.mode}`);

  report.scenarios.scenario4 = {
    duringOutage,
    afterRecovery: {
      health: { status: healthRecovered.status, ms: healthRecovered.ms, apiStatus: healthRecovered.data.status },
      customer1: { status: c1Rec.status, ms: c1Rec.ms, balance: c1Rec.data.customer.balance },
      totalBalance: { status: balRec.status, ms: balRec.ms, totalBalance: balRec.data.totalBalance },
      products: { status: prodRec.status, ms: prodRec.ms, servedByShard: prodRec.data.servedByShard },
      transfer: { status: txRec.status, ms: txRec.ms, mode: txRec.data.mode },
    },
  };

  // Seed ulang agar DB kembali ke kondisi standar
  console.log('\nMembersihkan state akhir dengan seed ulang...');
  console.log(runCmd('node scripts/seed.js'));

  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  console.log(`\nLaporan mentah tersimpan di: ${REPORT_PATH}`);
}

main().catch((err) => {
  console.error('[failure-tests] ERROR:', err);
  try {
    setEnvVar('COMMIT_DELAY', '0');
    composeCmd('up -d shard1 shard2 shard3 api');
  } catch {
    // ignore cleanup error
  }
  process.exit(1);
});
