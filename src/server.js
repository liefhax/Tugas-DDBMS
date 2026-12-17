const crypto = require('crypto');
const path = require('path');
const express = require('express');
const config = require('./config');
const db = require('./db');
const { getShardId, shuffledShardIds } = require('./router');
const coordinator = require('./coordinator');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '../public')));

function parsePositiveInt(val) {
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// 1. Health check across active shards
app.get('/health', async (req, res) => {
  const results = await Promise.all(
    config.activeShards.map((shardMeta) => db.checkShardHealth(shardMeta))
  );
  const upCount = results.filter((r) => r.status === 'up').length;
  const status = upCount === results.length ? 'ok' : upCount > 0 ? 'degraded' : 'down';
  const httpCode = upCount === 0 ? 503 : 200;

  res.status(httpCode).json({
    status,
    shardCount: config.shardCount,
    autoRecovery: config.autoRecovery,
    commitDelayMs: config.commitDelayMs,
    commitDelayMode: config.commitDelayMode,
    shards: results,
  });
});

// 2. Single-shard customer lookup (must include shard number)
app.get('/customers/:id', async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    return res.status(400).json({ error: 'Customer id must be a positive integer' });
  }

  const shard = getShardId(id, config.shardCount);
  try {
    const result = await db.queryShard(
      shard,
      `SELECT c.id, c.name, c.email, c.created_at, a.balance::float8 AS balance
       FROM customers c
       JOIN accounts a ON a.customer_id = c.id
       WHERE c.id = $1`,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Customer not found', shard });
    }

    const payload = {
      shard,
      customer: result.rows[0],
    };

    if (req.query.includeOrders === '1' || req.query.includeOrders === 'true') {
      const ordersRes = await db.queryShard(
        shard,
        `SELECT o.id, o.customer_id, o.product_id, p.name AS product_name,
                o.quantity, o.total_amount::float8 AS total_amount, o.status, o.created_at
         FROM orders o
         JOIN products p ON p.id = o.product_id
         WHERE o.customer_id = $1
         ORDER BY o.created_at DESC
         LIMIT 50`,
        [id]
      );
      payload.orders = ordersRes.rows;
    }

    return res.json(payload);
  } catch (err) {
    return res.status(503).json({
      error: `Shard ${shard} unavailable`,
      shard,
      detail: err.message,
    });
  }
});

// 3. Scatter-gather customers across all active shards (merged, sorted, limit 100)
app.get('/customers', async (req, res) => {
  const shardIds = db.getActiveShardIds();
  const settled = await Promise.allSettled(
    shardIds.map(async (shardId) => {
      const r = await db.queryShard(
        shardId,
        `SELECT c.id, c.name, c.email, c.created_at, a.balance::float8 AS balance
         FROM customers c
         JOIN accounts a ON a.customer_id = c.id
         ORDER BY c.id ASC
         LIMIT 100`
      );
      return r.rows.map((row) => ({ ...row, shard: shardId }));
    })
  );

  const merged = [];
  const unavailableShards = [];
  settled.forEach((outcome, idx) => {
    const shardId = shardIds[idx];
    if (outcome.status === 'fulfilled') {
      merged.push(...outcome.value);
    } else {
      unavailableShards.push({ shard: shardId, error: outcome.reason.message });
    }
  });

  if (unavailableShards.length === shardIds.length) {
    return res.status(503).json({
      error: 'All shards unavailable',
      unavailableShards,
    });
  }

  merged.sort((a, b) => a.id - b.id);
  const customers = merged.slice(0, 100);

  return res.json({
    shardCount: config.shardCount,
    partial: unavailableShards.length > 0,
    unavailableShards,
    count: customers.length,
    customers,
  });
});

// 4. Create customer + initial account on target shard
app.post('/customers', async (req, res) => {
  const { id: rawId, name, email, initialBalance } = req.body || {};
  if (!name || !email) {
    return res.status(400).json({ error: 'name and email are required' });
  }

  const balance = initialBalance === undefined ? 0 : Number(initialBalance);
  if (!Number.isFinite(balance) || balance < 0) {
    return res.status(400).json({ error: 'initialBalance must be a non-negative number' });
  }

  let customerId;
  if (rawId !== undefined && rawId !== null && rawId !== '') {
    customerId = parsePositiveInt(rawId);
    if (!customerId) {
      return res.status(400).json({ error: 'id must be a positive integer' });
    }
  } else {
    // Determine next global id across active shards
    const shardIds = db.getActiveShardIds();
    const maxResults = await Promise.allSettled(
      shardIds.map((sid) => db.queryShard(sid, 'SELECT COALESCE(MAX(id), 0)::int AS max_id FROM customers'))
    );
    const failed = maxResults.find((r) => r.status === 'rejected');
    if (failed) {
      return res.status(503).json({ error: 'Cannot generate global id while a shard is down', detail: failed.reason.message });
    }
    const currentMax = Math.max(0, ...maxResults.map((r) => r.value.rows[0].max_id));
    customerId = currentMax + 1;
  }

  const shard = getShardId(customerId, config.shardCount);
  const pool = db.getPool(shard);
  let client;

  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const custRes = await client.query(
      `INSERT INTO customers (id, name, email) VALUES ($1, $2, $3) RETURNING id, name, email, created_at`,
      [customerId, String(name).trim(), String(email).trim()]
    );
    const accRes = await client.query(
      `INSERT INTO accounts (customer_id, balance) VALUES ($1, $2) RETURNING balance::float8 AS balance`,
      [customerId, balance.toFixed(2)]
    );
    await client.query('COMMIT');

    return res.status(201).json({
      shard,
      customer: {
        ...custRes.rows[0],
        balance: accRes.rows[0].balance,
      },
    });
  } catch (err) {
    if (client) {
      await client.query('ROLLBACK').catch(() => {});
    }
    if (err.code === '23505') {
      return res.status(409).json({ error: `Customer id ${customerId} already exists`, shard });
    }
    return res.status(503).json({ error: `Failed to create customer on shard ${shard}`, shard, detail: err.message });
  } finally {
    if (client) client.release();
  }
});

// 5. Create order (co-located local ACID transaction on customer's shard)
app.post('/orders', async (req, res) => {
  const body = req.body || {};
  const customerId = parsePositiveInt(body.customer_id ?? body.customerId);
  const productId = parsePositiveInt(body.product_id ?? body.productId);
  const quantity = parsePositiveInt(body.quantity);

  if (!customerId || !productId || !quantity) {
    return res.status(400).json({ error: 'customer_id, product_id, and positive integer quantity are required' });
  }

  const shard = getShardId(customerId, config.shardCount);
  const pool = db.getPool(shard);
  let client;

  try {
    client = await pool.connect();
    await client.query('BEGIN');

    const prodRes = await client.query(
      'SELECT id, name, price::float8 AS price FROM products WHERE id = $1',
      [productId]
    );
    if (prodRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: `Product ${productId} not found`, shard });
    }
    const product = prodRes.rows[0];
    const totalAmount = Number((product.price * quantity).toFixed(2));

    const accCheck = await client.query(
      'SELECT balance::float8 AS balance FROM accounts WHERE customer_id = $1 FOR UPDATE',
      [customerId]
    );
    if (accCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: `Customer ${customerId} not found`, shard });
    }
    if (accCheck.rows[0].balance < totalAmount) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'Insufficient balance for order',
        shard,
        balance: accCheck.rows[0].balance,
        required: totalAmount,
      });
    }

    const updatedAcc = await client.query(
      `UPDATE accounts SET balance = balance - $1, updated_at = NOW()
       WHERE customer_id = $2 RETURNING balance::float8 AS balance`,
      [totalAmount.toFixed(2), customerId]
    );

    const orderId = crypto.randomUUID();
    const orderRes = await client.query(
      `INSERT INTO orders (id, customer_id, product_id, quantity, total_amount, status)
       VALUES ($1, $2, $3, $4, $5, 'COMPLETED')
       RETURNING id, customer_id, product_id, quantity, total_amount::float8 AS total_amount, status, created_at`,
      [orderId, customerId, productId, quantity, totalAmount.toFixed(2)]
    );

    await client.query('COMMIT');
    return res.status(201).json({
      shard,
      order: orderRes.rows[0],
      productName: product.name,
      remainingBalance: updatedAcc.rows[0].balance,
    });
  } catch (err) {
    if (client) {
      await client.query('ROLLBACK').catch(() => {});
    }
    return res.status(503).json({ error: `Order failed on shard ${shard}`, shard, detail: err.message });
  } finally {
    if (client) client.release();
  }
});

// 6. Read products from a random replica with automatic failover
app.get('/products', async (req, res) => {
  const candidates = shuffledShardIds(db.getActiveShardIds());
  const errors = [];

  for (let i = 0; i < candidates.length; i += 1) {
    const shardId = candidates[i];
    try {
      const result = await db.queryShard(
        shardId,
        'SELECT id, name, price::float8 AS price, stock, created_at FROM products ORDER BY id ASC'
      );
      return res.json({
        servedByShard: shardId,
        attempts: i + 1,
        failedAttempts: errors,
        count: result.rows.length,
        products: result.rows,
      });
    } catch (err) {
      errors.push({ shard: shardId, error: err.message });
    }
  }

  return res.status(503).json({
    error: 'All product replicas are unavailable',
    attempts: candidates.length,
    failedAttempts: errors,
  });
});

// 7. Total balance aggregation across all active shards (fail-closed if any shard down)
app.get('/total-balance', async (req, res) => {
  const shardIds = db.getActiveShardIds();
  const settled = await Promise.allSettled(
    shardIds.map(async (shardId) => {
      const r = await db.queryShard(
        shardId,
        'SELECT COUNT(*)::int AS accounts, COALESCE(SUM(balance), 0)::float8 AS balance FROM accounts'
      );
      return { shard: shardId, ...r.rows[0] };
    })
  );

  const perShard = [];
  const unavailableShards = [];
  settled.forEach((outcome, idx) => {
    const shardId = shardIds[idx];
    if (outcome.status === 'fulfilled') {
      perShard.push(outcome.value);
    } else {
      unavailableShards.push({ shard: shardId, error: outcome.reason.message });
    }
  });

  if (unavailableShards.length > 0) {
    return res.status(503).json({
      error: 'Cannot compute consistent global total-balance while a shard is unavailable',
      unavailableShards,
      partialShards: perShard,
    });
  }

  const totalBalance = Number(
    perShard.reduce((sum, s) => sum + Number(s.balance), 0).toFixed(2)
  );
  const totalAccounts = perShard.reduce((sum, s) => sum + s.accounts, 0);

  return res.json({
    shardCount: config.shardCount,
    totalBalance,
    totalAccounts,
    perShard,
  });
});

// 8. Global stats aggregation across active shards
app.get('/stats', async (req, res) => {
  const shardIds = db.getActiveShardIds();
  const settled = await Promise.allSettled(
    shardIds.map(async (shardId) => {
      const r = await db.queryShard(
        shardId,
        `SELECT
          (SELECT COUNT(*)::int FROM customers) AS customers,
          (SELECT COUNT(*)::int FROM accounts) AS accounts,
          (SELECT COALESCE(SUM(balance), 0)::float8 FROM accounts) AS total_balance,
          (SELECT COUNT(*)::int FROM orders) AS orders,
          (SELECT COALESCE(SUM(total_amount), 0)::float8 FROM orders) AS order_volume,
          (SELECT COUNT(*)::int FROM products) AS products`
      );
      return { shard: shardId, status: 'up', ...r.rows[0] };
    })
  );

  const perShard = [];
  const unavailableShards = [];
  let totalCustomers = 0;
  let totalAccounts = 0;
  let totalBalance = 0;
  let totalOrders = 0;
  let totalOrderVolume = 0;
  let maxProducts = 0;

  settled.forEach((outcome, idx) => {
    const shardId = shardIds[idx];
    if (outcome.status === 'fulfilled') {
      const s = outcome.value;
      perShard.push(s);
      totalCustomers += s.customers;
      totalAccounts += s.accounts;
      totalBalance += Number(s.total_balance);
      totalOrders += s.orders;
      totalOrderVolume += Number(s.order_volume);
      maxProducts = Math.max(maxProducts, s.products);
    } else {
      unavailableShards.push({ shard: shardId, error: outcome.reason.message });
      perShard.push({ shard: shardId, status: 'down', error: outcome.reason.message });
    }
  });

  if (unavailableShards.length === shardIds.length) {
    return res.status(503).json({
      error: 'All shards unavailable',
      unavailableShards,
    });
  }

  return res.json({
    shardCount: config.shardCount,
    partial: unavailableShards.length > 0,
    unavailableShards,
    totals: {
      customers: totalCustomers,
      accounts: totalAccounts,
      totalBalance: Number(totalBalance.toFixed(2)),
      orders: totalOrders,
      orderVolume: Number(totalOrderVolume.toFixed(2)),
      replicatedProducts: maxProducts,
    },
    perShard,
  });
});

// 9. Atomic product creation across all replicas via 2PC
app.post('/products', async (req, res) => {
  const body = req.body || {};
  const { id: rawId, name } = body;
  const price = Number(body.price);
  const stock = body.stock === undefined ? 100 : Number(body.stock);

  if (!name || !Number.isFinite(price) || price < 0 || !Number.isInteger(stock) || stock < 0) {
    return res.status(400).json({
      error: 'name, non-negative price, and non-negative integer stock are required',
    });
  }

  let productId;
  if (rawId !== undefined && rawId !== null && rawId !== '') {
    productId = parsePositiveInt(rawId);
    if (!productId) {
      return res.status(400).json({ error: 'id must be a positive integer' });
    }
  } else {
    const shardIds = db.getActiveShardIds();
    const maxResults = await Promise.allSettled(
      shardIds.map((sid) => db.queryShard(sid, 'SELECT COALESCE(MAX(id), 0)::int AS max_id FROM products'))
    );
    const failed = maxResults.find((r) => r.status === 'rejected');
    if (failed) {
      return res.status(503).json({
        error: 'Cannot assign product id while a replica shard is down',
        detail: failed.reason.message,
      });
    }
    productId = Math.max(0, ...maxResults.map((r) => r.value.rows[0].max_id)) + 1;
  }

  const shardIds = db.getActiveShardIds();
  const participants = shardIds.map((shardId) => ({
    shardId,
    prepareFn: async (client) => {
      const r = await client.query(
        `INSERT INTO products (id, name, price, stock)
         VALUES ($1, $2, $3, $4)
         RETURNING id, name, price::float8 AS price, stock, created_at`,
        [productId, String(name).trim(), price.toFixed(2), stock]
      );
      return r.rows[0];
    },
  }));

  try {
    const { gid, prepareResults } = await coordinator.executeTwoPhaseCommit({
      type: 'product',
      participants,
      payload: { productId, name: String(name).trim(), price, stock },
    });

    return res.status(201).json({
      mode: '2pc',
      gid,
      replicatedShards: shardIds,
      product: prepareResults[shardIds[0]],
    });
  } catch (err) {
    if (err instanceof coordinator.AppError) {
      return res.status(err.statusCode).json({ error: err.message, ...err.extra });
    }
    return res.status(500).json({ error: err.message });
  }
});

// 10. Balance transfer: local ACID tx if same shard, 2PC if cross-shard
app.post('/transfer', async (req, res) => {
  const body = req.body || {};
  const fromId = parsePositiveInt(body.from_customer_id ?? body.fromCustomerId);
  const toId = parsePositiveInt(body.to_customer_id ?? body.toCustomerId);
  const amount = Number(body.amount);

  if (!fromId || !toId || !Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({
      error: 'from_customer_id, to_customer_id, and positive amount are required',
    });
  }
  if (fromId === toId) {
    return res.status(400).json({ error: 'Cannot transfer to the same customer' });
  }

  const fromShard = getShardId(fromId, config.shardCount);
  const toShard = getShardId(toId, config.shardCount);

  // Case A: Same shard -> single local ACID transaction
  if (fromShard === toShard) {
    const pool = db.getPool(fromShard);
    let client;
    try {
      client = await pool.connect();
      await client.query('BEGIN');

      // Lock in deterministic customer_id order to avoid deadlocks
      const locked = await client.query(
        `SELECT customer_id, balance::float8 AS balance
         FROM accounts
         WHERE customer_id = ANY($1::int[])
         ORDER BY customer_id ASC
         FOR UPDATE`,
        [[fromId, toId]]
      );

      const fromAcc = locked.rows.find((r) => r.customer_id === fromId);
      const toAcc = locked.rows.find((r) => r.customer_id === toId);

      if (!fromAcc) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: `Sender customer ${fromId} not found`, shard: fromShard });
      }
      if (!toAcc) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: `Receiver customer ${toId} not found`, shard: toShard });
      }
      if (fromAcc.balance < amount) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'Insufficient balance',
          mode: 'local',
          shard: fromShard,
          balance: fromAcc.balance,
          requested: amount,
        });
      }

      const debited = await client.query(
        `UPDATE accounts SET balance = balance - $1, updated_at = NOW()
         WHERE customer_id = $2 RETURNING balance::float8 AS balance`,
        [amount.toFixed(2), fromId]
      );
      const credited = await client.query(
        `UPDATE accounts SET balance = balance + $1, updated_at = NOW()
         WHERE customer_id = $2 RETURNING balance::float8 AS balance`,
        [amount.toFixed(2), toId]
      );

      await client.query('COMMIT');
      return res.json({
        mode: 'local',
        shard: fromShard,
        from_customer_id: fromId,
        to_customer_id: toId,
        amount: Number(amount.toFixed(2)),
        fromBalance: debited.rows[0].balance,
        toBalance: credited.rows[0].balance,
      });
    } catch (err) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      return res.status(503).json({
        error: `Local transfer failed on shard ${fromShard}`,
        mode: 'local',
        shard: fromShard,
        detail: err.message,
      });
    } finally {
      if (client) client.release();
    }
  }

  // Case B: Cross-shard -> Two-Phase Commit
  const participants = [
    {
      shardId: fromShard,
      prepareFn: async (client) => {
        const check = await client.query(
          'SELECT balance::float8 AS balance FROM accounts WHERE customer_id = $1 FOR UPDATE',
          [fromId]
        );
        if (check.rows.length === 0) {
          throw new coordinator.AppError(404, `Sender customer ${fromId} not found`, { shard: fromShard });
        }
        if (check.rows[0].balance < amount) {
          throw new coordinator.AppError(400, 'Insufficient balance', {
            shard: fromShard,
            balance: check.rows[0].balance,
            requested: amount,
          });
        }
        const upd = await client.query(
          `UPDATE accounts SET balance = balance - $1, updated_at = NOW()
           WHERE customer_id = $2 RETURNING balance::float8 AS balance`,
          [amount.toFixed(2), fromId]
        );
        return { customerId: fromId, balance: upd.rows[0].balance };
      },
    },
    {
      shardId: toShard,
      prepareFn: async (client) => {
        const check = await client.query(
          'SELECT balance::float8 AS balance FROM accounts WHERE customer_id = $1 FOR UPDATE',
          [toId]
        );
        if (check.rows.length === 0) {
          throw new coordinator.AppError(404, `Receiver customer ${toId} not found`, { shard: toShard });
        }
        const upd = await client.query(
          `UPDATE accounts SET balance = balance + $1, updated_at = NOW()
           WHERE customer_id = $2 RETURNING balance::float8 AS balance`,
          [amount.toFixed(2), toId]
        );
        return { customerId: toId, balance: upd.rows[0].balance };
      },
    },
  ];

  try {
    const { gid, prepareResults } = await coordinator.executeTwoPhaseCommit({
      type: 'transfer',
      participants,
      payload: { fromId, toId, fromShard, toShard, amount: Number(amount.toFixed(2)) },
    });

    return res.json({
      mode: '2pc',
      gid,
      fromShard,
      toShard,
      from_customer_id: fromId,
      to_customer_id: toId,
      amount: Number(amount.toFixed(2)),
      fromBalance: prepareResults[fromShard].balance,
      toBalance: prepareResults[toShard].balance,
    });
  } catch (err) {
    if (err instanceof coordinator.AppError) {
      return res.status(err.statusCode).json({
        error: err.message,
        mode: '2pc',
        fromShard,
        toShard,
        ...err.extra,
      });
    }
    return res.status(500).json({ error: err.message, mode: '2pc' });
  }
});

// 11. 2PC & recovery inspection / manual trigger
app.get('/2pc/status', async (req, res) => {
  const preparedByShard = await coordinator.inspectPreparedTransactions();
  const logs = coordinator.listDurableLogs(30);
  res.json({
    autoRecovery: config.autoRecovery,
    commitDelayMs: config.commitDelayMs,
    commitDelayMode: config.commitDelayMode,
    preparedByShard,
    recentLogs: logs,
  });
});

app.post('/recovery/run', async (req, res) => {
  const result = await coordinator.recoverPreparedTransactions('manual');
  res.json(result);
});

const server = app.listen(config.port, '0.0.0.0', () => {
  console.log(
    `[ddbms_api] listening on port ${config.port} | SHARD_COUNT=${config.shardCount} | AUTO_RECOVERY=${config.autoRecovery} | COMMIT_DELAY=${config.commitDelayMs}ms (${config.commitDelayMode})`
  );
  coordinator.startAutoRecovery(5000);
});

async function shutdown(signal) {
  console.log(`[ddbms_api] received ${signal}, shutting down...`);
  coordinator.stopAutoRecovery();
  server.close(async () => {
    await db.closePools();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
