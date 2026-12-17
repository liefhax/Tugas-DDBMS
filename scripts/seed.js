const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const { getShardId } = require('../src/router');

const TOTAL_CUSTOMERS = 1000;
const INITIAL_BALANCE = 1000.0;

const PRODUCTS = [
  { id: 1, name: 'Laptop Pro 14', price: 1200.0, stock: 50 },
  { id: 2, name: 'Mechanical Keyboard', price: 85.0, stock: 120 },
  { id: 3, name: 'Wireless Mouse', price: 45.0, stock: 200 },
  { id: 4, name: '27-inch IPS Monitor', price: 290.0, stock: 60 },
  { id: 5, name: 'USB-C Hub 8-in-1', price: 55.0, stock: 150 },
  { id: 6, name: 'Noise Cancelling Headset', price: 160.0, stock: 80 },
  { id: 7, name: 'NVMe SSD 1TB', price: 95.0, stock: 140 },
  { id: 8, name: 'Webcam 1080p', price: 65.0, stock: 110 },
  { id: 9, name: 'Laptop Stand Aluminum', price: 35.0, stock: 180 },
  { id: 10, name: 'Ethernet Cable Cat6 5m', price: 12.0, stock: 300 },
  { id: 11, name: 'Wi-Fi 6 Router', price: 130.0, stock: 70 },
  { id: 12, name: 'External HDD 2TB', price: 75.0, stock: 95 },
  { id: 13, name: 'Desk Mat XL', price: 22.0, stock: 250 },
  { id: 14, name: 'USB Microphone', price: 110.0, stock: 65 },
  { id: 15, name: 'Power Bank 20000mAh', price: 48.0, stock: 160 },
  { id: 16, name: 'HDMI 2.1 Cable', price: 18.0, stock: 220 },
  { id: 17, name: 'Bluetooth Speaker', price: 68.0, stock: 90 },
  { id: 18, name: 'Smart Plug Wi-Fi', price: 15.0, stock: 210 },
  { id: 19, name: 'Mini UPS Router 12V', price: 38.0, stock: 100 },
  { id: 20, name: 'Thermal Paste 4g', price: 10.0, stock: 240 },
];

function parseShardCountArg() {
  const arg = process.argv.find((a) => a.startsWith('--shards='));
  const raw = arg ? arg.split('=')[1] : process.env.SHARD_COUNT || '3';
  const count = parseInt(raw, 10);
  if (![1, 2, 3].includes(count)) {
    throw new Error(`Invalid shard count: ${raw}. Must be 1, 2, or 3.`);
  }
  return count;
}

function getShardEndpoint(shardId) {
  const insideDocker = fs.existsSync('/.dockerenv');
  const defaultHost = insideDocker ? `shard${shardId}` : '127.0.0.1';
  const defaultPort = insideDocker ? 5432 : 54320 + shardId;

  return {
    id: shardId,
    host: process.env[`SHARD${shardId}_HOST`] || defaultHost,
    port: parseInt(process.env[`SHARD${shardId}_PORT`] || String(defaultPort), 10),
  };
}

async function main() {
  const shardCount = parseShardCountArg();
  console.log(`[seed] Starting deterministic seed for SHARD_COUNT=${shardCount}...`);

  const shardClients = [];
  for (let i = 1; i <= shardCount; i += 1) {
    const ep = getShardEndpoint(i);
    const pool = new Pool({
      host: ep.host,
      port: ep.port,
      user: process.env.POSTGRES_USER || 'ddbms',
      password: process.env.POSTGRES_PASSWORD || '',
      database: process.env.POSTGRES_DB || 'ddbms_commerce',
      connectionTimeoutMillis: 5000,
    });
    shardClients.push({ id: i, pool, endpoint: ep });
  }

  try {
    // Partition customers deterministically using md5(id) mod SHARD_COUNT
    const customersByShard = new Map();
    for (let i = 1; i <= shardCount; i += 1) {
      customersByShard.set(i, []);
    }

    for (let id = 1; id <= TOTAL_CUSTOMERS; id += 1) {
      const targetShard = getShardId(id, shardCount);
      customersByShard.get(targetShard).push({
        id,
        name: `Customer ${String(id).padStart(4, '0')}`,
        email: `customer${id}@ddbms.local`,
      });
    }

    for (const sc of shardClients) {
      const client = await sc.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('TRUNCATE TABLE orders, accounts, customers, products RESTART IDENTITY CASCADE');

        // 1. Insert replicated products on every active shard
        const prodValues = [];
        const prodParams = [];
        PRODUCTS.forEach((p, idx) => {
          const base = idx * 4;
          prodValues.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4})`);
          prodParams.push(p.id, p.name, p.price.toFixed(2), p.stock);
        });
        await client.query(
          `INSERT INTO products (id, name, price, stock) VALUES ${prodValues.join(', ')}`,
          prodParams
        );

        // 2. Insert sharded customers + co-located accounts
        const shardCustomers = customersByShard.get(sc.id);
        if (shardCustomers.length > 0) {
          const custValues = [];
          const custParams = [];
          const accValues = [];
          const accParams = [];

          shardCustomers.forEach((c, idx) => {
            const cBase = idx * 3;
            custValues.push(`($${cBase + 1}, $${cBase + 2}, $${cBase + 3})`);
            custParams.push(c.id, c.name, c.email);

            const aBase = idx * 2;
            accValues.push(`($${aBase + 1}, $${aBase + 2})`);
            accParams.push(c.id, INITIAL_BALANCE.toFixed(2));
          });

          await client.query(
            `INSERT INTO customers (id, name, email) VALUES ${custValues.join(', ')}`,
            custParams
          );
          await client.query(
            `INSERT INTO accounts (customer_id, balance) VALUES ${accValues.join(', ')}`,
            accParams
          );
        }

        await client.query('COMMIT');
        console.log(
          `[seed] shard${sc.id} (${sc.endpoint.host}:${sc.endpoint.port}): ${shardCustomers.length} customers, ${PRODUCTS.length} products`
        );
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    }

    const id7Shard = getShardId(7, shardCount);
    console.log(
      `[seed] Done! Total customers=${TOTAL_CUSTOMERS}, customer #7 on shard ${id7Shard}, expected totalBalance=${(TOTAL_CUSTOMERS * INITIAL_BALANCE).toFixed(2)}`
    );
  } finally {
    await Promise.all(shardClients.map((sc) => sc.pool.end().catch(() => {})));
  }
}

main().catch((err) => {
  console.error('[seed] Failed:', err);
  process.exit(1);
});
