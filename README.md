# DDBMS E-Commerce (`ddbms-commerce`)

Aplikasi web e-commerce berbasis **Distributed Database Management System (DDBMS)** menggunakan Node.js (Express + `pg`), PostgreSQL 16 (3 shard dalam container Docker), dan frontend statis satu halaman. Proyek ini mengimplementasikan *hash sharding*, *co-location*, replikasi penuh untuk katalog produk, *scatter-gather query*, *Two-Phase Commit (2PC)* dengan log koordinator durable (`fsync`), serta pemulihan otomatis (*auto-recovery* & *presumed abort*).

- **Video Presentasi & Demo (YouTube):** https://youtu.be/1R6aLiCjG6Y

---

## Arsitektur Singkat

- **`ddbms_api`** (`node:20-alpine`, `384 MB`, `0.50 CPU`, port `3000`): API gateway, router hash `md5(key) mod SHARD_COUNT`, koordinator 2PC, dan penyaji frontend statis.
- **`ddbms_shard1`**, **`ddbms_shard2`**, **`ddbms_shard3`** (`postgres:16-alpine`, masing-masing `512 MB`, `0.50 CPU`, `max_prepared_transactions=50`, port host `127.0.0.1:54321..54323`): node database dengan data persisten bind-mounted ke `/opt/ddbms-commerce/data/shard{1..3}`.
- **Log Koordinator 2PC**: disimpan secara durable (`fsync` file + rename atomik + `fsync` direktori) di `/opt/ddbms-commerce/data/coordinator/`.

### Skema Fragmentasi & Alokasi

| Tabel | Strategi | Shard Key | Justifikasi |
|---|---|---|---|
| `customers` | Hash sharding (`md5(id) mod SHARD_COUNT`) | `id` | Distribusi merata dan *point lookup* O(1) ke satu shard. |
| `accounts` | Hash sharding (*co-located* dengan `customers`) | `customer_id` | Join profil + saldo (`GET /customers/:id`) tetap lokal tanpa lintas node. |
| `orders` | Hash sharding (*co-located* dengan `customers`), ID `UUID` | `customer_id` | Pembuatan order (`POST /orders`) mendebit saldo dan mencatat order dalam satu transaksi ACID lokal. |
| `products` | Replikasi penuh di semua shard | `-` | Data katalog relatif jarang berubah dan sering dibaca; mendukung *random replica read + failover* serta FK lokal dari `orders`. |

---

## Cara Menjalankan

1. Masuk ke direktori `app/` dan siapkan `.env` dari `.env.example`:
   ```bash
   cd /opt/ddbms-commerce/app
   cp .env.example .env
   # Edit POSTGRES_PASSWORD pada .env
   ```

2. Install dependensi lokal (untuk menjalankan script seed, uji kegagalan, dan benchmark dari host VM):
   ```bash
   npm install
   ```

3. Build dan jalankan seluruh container:
   ```bash
   docker compose -p ddbms-commerce up -d --build
   ```

4. Isi data awal tetap (1.000 pelanggan dengan saldo 1.000, ID 7 dipastikan ada, dan 20 produk):
   ```bash
   node scripts/seed.js
   ```

5. Akses dashboard demo melalui browser:
   - Dari VM: `http://localhost:3000/`
   - Dari jaringan lokal: `http://10.10.10.102:3000/`

---

## Endpoint Utama

| Method & Path | Deskripsi |
|---|---|
| `GET /health` | Status kesehatan tiap shard aktif (`up`/`down`) dan latensi |
| `GET /customers/:id` | Lookup 1 shard berdasarkan `md5(id) mod SHARD_COUNT` (sertakan `?includeOrders=1` untuk riwayat order) |
| `GET /customers` | *Scatter-gather* seluruh shard aktif, digabung, diurutkan `id ASC`, dibatasi `100` |
| `POST /customers` | Membuat pelanggan + akun awal pada shard target |
| `POST /orders` | Transaksi ACID lokal (*co-located*) dengan ID order `UUID` |
| `GET /products` | Baca dari replika acak dengan *automatic failover* ke replika lain |
| `POST /products` | Tambah produk ke seluruh replika secara atomik melalui 2PC |
| `GET /total-balance` | Agregasi saldo global lintas shard (*fail-closed* `503` jika ada shard mati) |
| `GET /stats` | Statistik per shard & agregat (mendukung mode *partial* saat ada shard mati) |
| `POST /transfer` | Transaksi ACID lokal jika 1 shard; 2PC jika lintas shard |
| `GET /2pc/status` | Inspeksi `pg_prepared_xacts` tiap shard dan log keputusan koordinator |
| `POST /recovery/run` | Memicu proses recovery 2PC secara manual |

---

## Pengujian Kegagalan & Benchmark

* **Pengujian kegagalan (4 skenario berulang):**
  ```bash
  cd /opt/ddbms-commerce/app
  node scripts/failure-tests.js
  ```
* **Benchmark `autocannon` (konfigurasi 1, 2, dan 3 shard):**
  ```bash
  cd /opt/ddbms-commerce/app
  node scripts/run-benchmark.js
  ```
  Output `--json` mentah disimpan di `/opt/ddbms-commerce/benchmark/`.

* **Flag Demo pada `.env`:**
  * `SHARD_COUNT`: `1`, `2`, atau `3`
  * `COMMIT_DELAY`: jeda milidetik pada 2PC (mis. `8000`)
  * `COMMIT_DELAY_MODE`: `after_decision` (setelah keputusan `COMMIT` dicatat, sebelum `COMMIT PREPARED`) atau `before_decision` (sebelum keputusan `COMMIT` dicatat → menguji *presumed abort*)
  * `AUTO_RECOVERY`: `true` atau `false`

---

## Sumber Materi yang Diadaptasi

1. **PostgreSQL 16 Documentation — Two-Phase Transactions & System Catalogs** (`PREPARE TRANSACTION`, `COMMIT PREPARED`, `ROLLBACK PREPARED`, `pg_prepared_xacts`, `pg_locks`): acuan implementasi protokol 2PC pada level database dan inspeksi lock transaksi *in-doubt*.
2. **Buku Praktikum / Materi Kuliah Komputasi Paralel dan Terdistribusi**: rancangan fragmentasi horizontal (*hash sharding*), *co-location*, replikasi penuh, *scatter-gather*, protokol *Two-Phase Commit* dengan *presumed abort*, serta rubrik pengujian kegagalan dan benchmark.
3. **Teorema CAP (Eric Brewer) & Model PACELC (Daniel Abadi, 2012)**: kerangka analisis *trade-off* konsistensi, ketersediaan, dan latensi per endpoint saat kondisi partisi/kegagalan node maupun operasi normal.
4. **Node.js `pg` (`node-postgres`) & Express Documentation**: pengelolaan *connection pool*, `connectionTimeoutMillis`, `lock_timeout`, dan `statement_timeout`.
