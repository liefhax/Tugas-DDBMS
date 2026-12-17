const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const db = require('./db');

const inFlightGids = new Set();
let recoveryTimer = null;
let recoveryRunning = false;

function ensureLogDir() {
  fs.mkdirSync(config.coordinatorLogDir, { recursive: true });
}

function getLogPath(gid) {
  // Sanitize gid to safe filename characters
  const safe = gid.replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(config.coordinatorLogDir, `${safe}.json`);
}

/**
 * Write coordinator state durably using temp file + fsync + atomic rename + dir fsync.
 */
function writeDurableLog(entry) {
  ensureLogDir();
  const filePath = getLogPath(entry.gid);
  const tmpPath = `${filePath}.tmp`;
  const payload = `${JSON.stringify(entry, null, 2)}\n`;

  const fd = fs.openSync(tmpPath, 'w', 0o644);
  try {
    fs.writeSync(fd, payload, 0, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  fs.renameSync(tmpPath, filePath);

  const dirFd = fs.openSync(config.coordinatorLogDir, 'r');
  try {
    fs.fsyncSync(dirFd);
  } finally {
    fs.closeSync(dirFd);
  }
}

function readDurableLog(gid) {
  const filePath = getLogPath(gid);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    console.error(`[coordinator] Failed reading log for ${gid}:`, err.message);
    return null;
  }
}

function listDurableLogs(limit = 50) {
  ensureLogDir();
  const files = fs
    .readdirSync(config.coordinatorLogDir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .reverse()
    .slice(0, limit);

  return files
    .map((f) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(config.coordinatorLogDir, f), 'utf8'));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function generateGid(prefix = 'tx') {
  const rand = crypto.randomBytes(6).toString('hex');
  return `${prefix}_${Date.now()}_${rand}`;
}

class AppError extends Error {
  constructor(statusCode, message, extra = {}) {
    super(message);
    this.statusCode = statusCode;
    this.extra = extra;
  }
}

/**
 * Execute a Two-Phase Commit across a set of participants.
 * Each participant item: { shardId, prepareFn: async (client) => resultData }
 */
async function executeTwoPhaseCommit({ type, participants, payload }) {
  const gid = generateGid(type);
  const participantIds = participants.map((p) => p.shardId);
  const preparedShards = [];
  const activeClients = []; // clients with open BEGIN not yet prepared

  inFlightGids.add(gid);

  const logEntry = {
    gid,
    type,
    participants: participantIds,
    decision: 'PREPARING',
    payload,
    createdAt: new Date().toISOString(),
  };

  try {
    writeDurableLog(logEntry);

    // Phase 1: PREPARE on every participant
    const prepareResults = {};
    for (const p of participants) {
      let client;
      try {
        const pool = db.getPool(p.shardId);
        client = await pool.connect();
        activeClients.push({ shardId: p.shardId, client });

        await client.query('BEGIN');
        const data = await p.prepareFn(client);
        await client.query(`PREPARE TRANSACTION '${gid}'`);

        // Client has successfully prepared; transaction is now detached from session
        activeClients.pop();
        client.release();
        client = null;

        preparedShards.push(p.shardId);
        prepareResults[p.shardId] = data;
      } catch (err) {
        if (client) {
          await client.query('ROLLBACK').catch(() => {});
          client.release();
          const idx = activeClients.findIndex((c) => c.client === client);
          if (idx >= 0) activeClients.splice(idx, 1);
        }
        throw err;
      }
    }

    // Optional demo delay BEFORE decision is written (tests presumed abort if killed here)
    if (config.commitDelayMs > 0 && config.commitDelayMode === 'before_decision') {
      console.log(`[2pc ${gid}] COMMIT_DELAY ${config.commitDelayMs}ms (before_decision)...`);
      await sleep(config.commitDelayMs);
    }

    // Durable decision log BEFORE sending COMMIT PREPARED
    logEntry.decision = 'COMMIT';
    logEntry.decidedAt = new Date().toISOString();
    writeDurableLog(logEntry);

    // Optional demo delay AFTER decision is written (tests recovery COMMIT if killed here)
    if (config.commitDelayMs > 0 && config.commitDelayMode !== 'before_decision') {
      console.log(`[2pc ${gid}] COMMIT_DELAY ${config.commitDelayMs}ms (after_decision)...`);
      await sleep(config.commitDelayMs);
    }

    // Phase 2: COMMIT PREPARED on all participants
    const commitErrors = [];
    for (const shardId of preparedShards) {
      try {
        await db.queryShard(shardId, `COMMIT PREPARED '${gid}'`);
      } catch (err) {
        commitErrors.push({ shard: shardId, error: err.message });
      }
    }

    if (commitErrors.length > 0) {
      // Leave log decision='COMMIT' so recovery completes remaining shards when back up
      throw new AppError(
        503,
        `2PC decision COMMIT logged (${gid}), but COMMIT PREPARED failed on some shards; recovery will complete`,
        { gid, decision: 'COMMIT', commitErrors }
      );
    }

    logEntry.decision = 'COMMITTED';
    logEntry.completedAt = new Date().toISOString();
    writeDurableLog(logEntry);

    return { gid, prepareResults };
  } catch (err) {
    // Abort path if Phase 1 failed (no COMMIT decision logged yet)
    if (logEntry.decision === 'PREPARING') {
      for (const ac of activeClients) {
        await ac.client.query('ROLLBACK').catch(() => {});
        ac.client.release();
      }

      logEntry.decision = 'ABORT';
      logEntry.decidedAt = new Date().toISOString();
      logEntry.abortReason = err.message;
      writeDurableLog(logEntry);

      const rollbackErrors = [];
      for (const shardId of preparedShards) {
        try {
          await db.queryShard(shardId, `ROLLBACK PREPARED '${gid}'`);
        } catch (rbErr) {
          rollbackErrors.push({ shard: shardId, error: rbErr.message });
        }
      }

      if (rollbackErrors.length === 0) {
        logEntry.decision = 'ABORTED';
        logEntry.completedAt = new Date().toISOString();
        writeDurableLog(logEntry);
      }
    }

    if (err instanceof AppError) {
      throw err;
    }

    // Classify PostgreSQL constraint/validation errors cleanly
    const isInsufficient = err.code === '23514' || /insufficient/i.test(err.message);
    const isDuplicate = err.code === '23505';
    const statusCode = isInsufficient ? 400 : isDuplicate ? 409 : 503;
    throw new AppError(statusCode, err.message, { gid, phase: logEntry.decision });
  } finally {
    inFlightGids.delete(gid);
  }
}

/**
 * Query pg_prepared_xacts across all active shards.
 */
async function inspectPreparedTransactions() {
  const shardIds = db.getActiveShardIds();
  const results = await Promise.allSettled(
    shardIds.map(async (shardId) => {
      const r = await db.queryShard(
        shardId,
        'SELECT gid, prepared, owner, database FROM pg_prepared_xacts ORDER BY prepared ASC'
      );
      return { shard: shardId, status: 'up', preparedXacts: r.rows };
    })
  );

  return results.map((outcome, idx) => {
    const shardId = shardIds[idx];
    if (outcome.status === 'fulfilled') {
      return outcome.value;
    }
    return { shard: shardId, status: 'down', error: outcome.reason.message, preparedXacts: [] };
  });
}

/**
 * Recover orphaned prepared transactions across shards:
 * - Skips any gid currently in-flight in this coordinator process.
 * - Defers if ANY active shard is down so distributed state cannot diverge.
 * - Uses durable log: COMMIT -> COMMIT PREPARED; otherwise presumed abort -> ROLLBACK PREPARED.
 */
async function recoverPreparedTransactions(trigger = 'manual') {
  if (recoveryRunning) {
    return { trigger, skipped: true, reason: 'recovery already in progress' };
  }
  recoveryRunning = true;

  try {
    const shardStates = await inspectPreparedTransactions();
    const downShards = shardStates.filter((s) => s.status === 'down').map((s) => s.shard);

    if (downShards.length > 0) {
      console.warn(`[recovery:${trigger}] Deferred: shard(s) ${downShards.join(', ')} down`);
      return {
        trigger,
        deferred: true,
        reason: `Shard(s) unavailable: ${downShards.join(', ')}`,
        downShards,
        recovered: [],
      };
    }

    // Group prepared gids -> shards where they exist
    const gidToShards = new Map();
    for (const s of shardStates) {
      for (const px of s.preparedXacts) {
        if (!gidToShards.has(px.gid)) {
          gidToShards.set(px.gid, new Set());
        }
        gidToShards.get(px.gid).add(s.shard);
      }
    }

    const recovered = [];
    const skippedInFlight = [];

    for (const [gid, shardSet] of gidToShards.entries()) {
      if (inFlightGids.has(gid)) {
        skippedInFlight.push(gid);
        continue;
      }

      const log = readDurableLog(gid);
      const shouldCommit = Boolean(log && (log.decision === 'COMMIT' || log.decision === 'COMMITTED'));
      const action = shouldCommit ? 'COMMIT PREPARED' : 'ROLLBACK PREPARED';
      const targetShards = Array.from(shardSet);
      const errors = [];

      for (const shardId of targetShards) {
        try {
          await db.queryShard(shardId, `${action} '${gid}'`);
        } catch (err) {
          errors.push({ shard: shardId, error: err.message });
        }
      }

      if (errors.length === 0 && log) {
        log.decision = shouldCommit ? 'COMMITTED' : 'ABORTED';
        log.recoveredAt = new Date().toISOString();
        log.recoveredBy = trigger;
        writeDurableLog(log);
      }

      console.log(
        `[recovery:${trigger}] ${gid} -> ${action} on shards [${targetShards.join(',')}] (errors=${errors.length})`
      );

      recovered.push({
        gid,
        action,
        logDecision: log ? log.decision : 'NONE (presumed abort)',
        shards: targetShards,
        errors,
      });
    }

    return {
      trigger,
      deferred: false,
      skippedInFlight,
      recovered,
    };
  } finally {
    recoveryRunning = false;
  }
}

function startAutoRecovery(intervalMs = 5000) {
  if (!config.autoRecovery) {
    console.log('[recovery] AUTO_RECOVERY=false; startup & periodic recovery disabled');
    return;
  }

  // Run initial recovery shortly after startup
  setTimeout(() => {
    recoverPreparedTransactions('startup').catch((err) => {
      console.error('[recovery:startup] error:', err.message);
    });
  }, 500);

  recoveryTimer = setInterval(() => {
    recoverPreparedTransactions('periodic').catch((err) => {
      console.error('[recovery:periodic] error:', err.message);
    });
  }, intervalMs);

  // Do not prevent process exit
  if (recoveryTimer.unref) recoveryTimer.unref();
}

function stopAutoRecovery() {
  if (recoveryTimer) {
    clearInterval(recoveryTimer);
    recoveryTimer = null;
  }
}

module.exports = {
  AppError,
  executeTwoPhaseCommit,
  inspectPreparedTransactions,
  recoverPreparedTransactions,
  listDurableLogs,
  startAutoRecovery,
  stopAutoRecovery,
};
