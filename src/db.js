const { Pool } = require('pg');
const config = require('./config');

const pools = new Map();

function createPoolForShard(shardMeta) {
  const pool = new Pool({
    host: shardMeta.host,
    port: shardMeta.port,
    user: config.pg.user,
    password: config.pg.password,
    database: config.pg.database,
    connectionTimeoutMillis: config.pg.connectionTimeoutMillis,
    idleTimeoutMillis: config.pg.idleTimeoutMillis,
    query_timeout: config.pg.query_timeout,
    max: config.pg.max,
    options: config.pg.options,
  });

  // Prevent unhandled error events on idle clients when a shard container stops
  pool.on('error', (err) => {
    console.error(`[pg-pool shard${shardMeta.id}] idle client error:`, err.message);
  });

  return pool;
}

function initPools() {
  for (const shard of config.activeShards) {
    if (!pools.has(shard.id)) {
      pools.set(shard.id, createPoolForShard(shard));
    }
  }
}

function getPool(shardId) {
  const pool = pools.get(shardId);
  if (!pool) {
    throw new Error(`Shard ${shardId} is not configured in active SHARD_COUNT=${config.shardCount}`);
  }
  return pool;
}

function getActiveShardIds() {
  return config.activeShards.map((s) => s.id);
}

async function queryShard(shardId, text, params = []) {
  const pool = getPool(shardId);
  return pool.query(text, params);
}

async function checkShardHealth(shardMeta) {
  const pool = getPool(shardMeta.id);
  const start = Date.now();
  try {
    await pool.query('SELECT 1 AS ok');
    return {
      shard: shardMeta.id,
      container: shardMeta.containerName,
      host: shardMeta.host,
      status: 'up',
      latencyMs: Date.now() - start,
    };
  } catch (err) {
    return {
      shard: shardMeta.id,
      container: shardMeta.containerName,
      host: shardMeta.host,
      status: 'down',
      latencyMs: Date.now() - start,
      error: err.message,
    };
  }
}

async function closePools() {
  const tasks = [];
  for (const pool of pools.values()) {
    tasks.push(pool.end().catch(() => {}));
  }
  await Promise.all(tasks);
  pools.clear();
}

initPools();

module.exports = {
  getPool,
  getActiveShardIds,
  queryShard,
  checkShardHealth,
  closePools,
};
