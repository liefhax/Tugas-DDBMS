const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const rawShardCount = parseInt(process.env.SHARD_COUNT || '3', 10);
if (![1, 2, 3].includes(rawShardCount)) {
  throw new Error(`Invalid SHARD_COUNT=${process.env.SHARD_COUNT}. Must be 1, 2, or 3.`);
}

const ALL_SHARDS = [
  {
    id: 1,
    host: process.env.SHARD1_HOST || 'shard1',
    port: parseInt(process.env.SHARD1_PORT || '5432', 10),
    containerName: 'ddbms_shard1',
  },
  {
    id: 2,
    host: process.env.SHARD2_HOST || 'shard2',
    port: parseInt(process.env.SHARD2_PORT || '5432', 10),
    containerName: 'ddbms_shard2',
  },
  {
    id: 3,
    host: process.env.SHARD3_HOST || 'shard3',
    port: parseInt(process.env.SHARD3_PORT || '5432', 10),
    containerName: 'ddbms_shard3',
  },
];

module.exports = {
  port: parseInt(process.env.API_PORT || '3000', 10),
  shardCount: rawShardCount,
  activeShards: ALL_SHARDS.slice(0, rawShardCount),
  allShards: ALL_SHARDS,
  pg: {
    user: process.env.POSTGRES_USER || 'ddbms',
    password: process.env.POSTGRES_PASSWORD || '',
    database: process.env.POSTGRES_DB || 'ddbms_commerce',
    connectionTimeoutMillis: parseInt(process.env.PG_CONN_TIMEOUT_MS || '2500', 10),
    idleTimeoutMillis: 30000,
    query_timeout: parseInt(process.env.PG_QUERY_TIMEOUT_MS || '5000', 10),
    max: parseInt(process.env.PG_POOL_MAX || '15', 10),
    options: '-c lock_timeout=3000 -c statement_timeout=5000',
  },
  coordinatorLogDir: process.env.COORDINATOR_LOG_DIR || '/app/coordinator-logs',
  autoRecovery: String(process.env.AUTO_RECOVERY || 'true').toLowerCase() !== 'false',
  commitDelayMs: parseInt(process.env.COMMIT_DELAY || '0', 10) || 0,
  commitDelayMode: process.env.COMMIT_DELAY_MODE || 'after_decision',
};
