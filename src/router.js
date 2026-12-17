const crypto = require('crypto');

/**
 * Compute deterministic shard ID (1..shardCount) using md5(key) mod SHARD_COUNT.
 * Uses full 128-bit MD5 digest as BigInt to avoid precision loss.
 */
function getShardId(key, shardCount) {
  if (key === undefined || key === null || key === '') {
    throw new Error('Shard key must not be empty');
  }
  const hex = crypto.createHash('md5').update(String(key)).digest('hex');
  const index = Number(BigInt(`0x${hex}`) % BigInt(shardCount));
  return index + 1;
}

/**
 * Fisher-Yates shuffle returning a new array of shard IDs for random replica reads + failover.
 */
function shuffledShardIds(shardIds) {
  const arr = [...shardIds];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

module.exports = {
  getShardId,
  shuffledShardIds,
};
