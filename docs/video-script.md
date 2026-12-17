# Naskah Video Presentasi & Demo (Maksimal 10 Menit)

**Target durasi:** 09 menit 30 detik  
**Persiapan sebelum rekam:**
- Pastikan seluruh container dalam keadaan sehat (`SHARD_COUNT=3`, `COMMIT_DELAY=0`, data ter-seed 1.000 pelanggan & 20 produk).
- Buka 2 jendela: (1) Browser di `http://10.10.10.102:3000/`, (2) Terminal Windows yang terhubung via `ssh ddbms-vm` di direktori `/opt/ddbms-commerce/app`.

---

## Pembagian Waktu, Perintah, Tampilan Layar, dan Narasi

### 1. Pembukaan & Arsitektur Sistem (`00:00 – 01:15`, durasi 75 detik)
- **Perintah yang diketik:**
  ```bash
  docker compose -p ddbms-commerce ps
  ```
- **Yang tampak di layar:**
  - Slide/diagram arsitektur (atau halaman awal laporan) lalu terminal yang menampilkan 4 container aktif: `ddbms_api` (port 3000) dan `ddbms_shard1..3` (`healthy`, port hanya bind ke `127.0.0.1:54321..54323`).
- **Narasi:**
  > "Selamat pagi/siang Bapak/Ibu dosen. Perkenalkan saya [Nama], NIM [NIM]. Hari ini saya mempresentasikan proyek e-commerce berbasis Distributed Database Management System (`ddbms-commerce`) yang berjalan di VM Ubuntu 24.04 dengan 2 vCPU dan 3,8 GiB RAM. Arsitektur sistem terdiri dari satu service API Node.js (`ddbms_api`, limit 384 MB) sebagai router dan koordinator Two-Phase Commit, yang terhubung ke tiga shard PostgreSQL 16 (`ddbms_shard1`, `ddbms_shard2`, `ddbms_shard3`, masing-masing dibatasi 512 MB dan 0,5 CPU) pada jaringan internal Docker `ddbms-network`. Port PostgreSQL hanya di-bind ke `127.0.0.1` demi keamanan."

---

### 2. Desain Data, Fragmentasi, dan Routing (`01:15 – 02:30`, durasi 75 detik)
- **Perintah yang diketik:**
  ```bash
  cat init.sql | head -n 45
  curl -s http://localhost:3000/stats | python3 -m json.tool
  ```
- **Yang tampak di layar:**
  - Skema tabel `customers`, `accounts`, `products`, `orders` (dengan `id UUID`) dan hasil `/stats` yang menunjukkan distribusi pelanggan seimbang (`326`, `339`, `335` = `1.000` pelanggan) dan `20` produk tereplikasi di setiap shard.
- **Narasi:**
  > "Untuk desain data, kami membagi empat tabel dengan dua strategi. Tabel `customers` di-shard menggunakan hash `md5(id) mod SHARD_COUNT`. Tabel `accounts` dan `orders` (dengan primary key `UUID`) di-sharding secara *co-located* memakai `customer_id`, sehingga query profil, saldo, maupun pembuatan order tidak perlu menyeberang node. Sebaliknya, tabel `products` direplikasi penuh di seluruh shard agar proses baca bisa memilih replika acak dengan failover, sekaligus memungkinkan *foreign key* lokal dari `orders` ke `products`."

---

### 3. Demo Frontend & Operasi Normal (`02:30 – 04:00`, durasi 90 detik)
- **Perintah / Aksi yang diketik:**
  - Pindah ke browser `http://10.10.10.102:3000/`.
  - Klik **Cek Health**, cari pelanggan ID `7`, klik **Baca Replika Acak** dua kali, buat **Order** untuk pelanggan `7`, dan lakukan **Transfer** dari ID `1` ke ID `7` sebesar `100`.
- **Yang tampak di layar:**
  - Header menunjukkan Shard 1, 2, 3 berstatus `UP`. Pencarian ID `7` menampilkan `Shard: 1` dan saldo `1000`. Baca produk berpindah-pindah antar shard. Order baru menghasilkan ID `UUID` dan mengurangi saldo lokal. Transfer `1 -> 7` menampilkan respons `mode: "2pc"` dengan `gid` unik, sementara Total Saldo Global tetap konsisten.
- **Narasi:**
  > "Pada dashboard demo satu halaman ini, terlihat status ketiga shard hijau. Saat mencari pelanggan #7, router langsung mengarahkan query ke Shard 1 tanpa menyentuh shard lain. Untuk tabel `products`, setiap klik baca memilih replika acak. Ketika pelanggan #7 membuat order, transaksi berjalan lokal secara ACID. Sedangkan saat transfer dari pelanggan #1 di Shard 2 ke #7 di Shard 1, API otomatis memakai Two-Phase Commit dan total saldo global tetap terjaga."

---

### 4. Demo Pengujian Kegagalan 2PC, Lock In-Doubt, dan Recovery (`04:00 – 06:30`, durasi 150 detik)
- **Perintah yang diketik:**
  ```bash
  node scripts/failure-tests.js
  ```
  *(Atau bila ingin memperlihatkan skenario 1–3 secara terfokus saat demo, soroti bagian Skenario 1, 2, dan 3 pada output terminal `failure-tests.js` serta file log di `../data/coordinator/`):*
  ```bash
  ls -la ../data/coordinator/ | head -n 8
  ```
- **Yang tampak di layar:**
  - Output **Skenario 1**: Transfer 2PC sukses (`totalBalance` tetap `1000000`).
  - Output **Skenario 2**: Transfer melebihi saldo (`99999`) ditolak HTTP `400`, `pg_prepared_xacts = 0`.
  - Output **Skenario 3**: `ddbms_api` di-kill saat `COMMIT_DELAY=8000ms` (`after_decision`), tampilan `pg_prepared_xacts` dan `pg_locks` (`7` baris lock pada `accounts`), lalu `UPDATE` terkena `ERROR: canceling statement due to lock timeout`, dan saat `ddbms_api` menyala kembali, log `[recovery:startup] ... -> COMMIT PREPARED` menyelesaikan transaksi serta melepas lock.
- **Narasi:**
  > "Sekarang kita jalankan script pengujian kegagalan berulang. Pada Skenario 1 dan 2, transfer lintas shard berhasil menjaga total saldo `1.000.000`, dan transfer melebihi saldo langsung dibatalkan tanpa menyisakan *prepared transaction*. Pada Skenario 3, kami mengaktifkan `COMMIT_DELAY=8000ms` lalu me-kill container `ddbms_api` tepat setelah keputusan `COMMIT` ditulis dengan `fsync` ke `data/coordinator/`. Terlihat `pg_prepared_xacts` dan `pg_locks` pada Shard 1 menahan kunci baris pelanggan #7 sehingga query update lain terkena *lock timeout*. Begitu `ddbms_api` hidup kembali, mekanisme *auto-recovery* membaca log durable dan mengeksekusi `COMMIT PREPARED`, sehingga lock lepas dan saldo akhir konsisten."

---

### 5. Demo Shard Mati & Analisis CAP/PACELC (`06:30 – 08:00`, durasi 90 detik)
- **Yang tampak di layar:**
  - Lanjutan output **Skenario 4** pada `failure-tests.js` (saat `ddbms_shard2` dimatikan), memperlihatkan status & latensi seluruh endpoint (`GET /customers/7` `200` `7ms`, `GET /customers/1` `503` `2504ms`, `GET /products` `200` failover, `POST /products` & `GET /total-balance` `503` `~2505ms`), lalu pemulihan setelah `shard2` dinyalakan lagi.
- **Narasi:**
  > "Pada Skenario 4, `ddbms_shard2` dimatikan. Perhatikan perbedaan perilakunya: data sharded di Shard 2 seperti pelanggan #1 dan order-nya langsung tidak tersedia (`503`) dalam ~2,5 detik karena `connectionTimeoutMillis=2500`, sebab sharding tidak memiliki replika. Sebaliknya, `GET /products` tetap berjalan (`200`) lewat failover ke Shard 1 atau 3 karena `products` direplikasi penuh. Operasi global yang menuntut konsistensi ketat seperti `POST /products`, `GET /total-balance`, dan transfer lintas shard ke Shard 2 menolak eksekusi (`CP` / `PC-EC`), sementara `GET /customers` memberi hasil parsial dengan penanda eksplisit. Setelah `shard2` dinyalakan lagi, seluruh endpoint kembali normal."

---

### 6. Hasil Benchmark 1, 2, dan 3 Shard (`08:00 – 09:15`, durasi 75 detik)
- **Perintah yang diketik:**
  ```bash
  cat ../benchmark/summary.json | python3 -c "import sys,json; [print(f'S{r[\"shardCount\"]} {r[\"endpoint\"]:13} RPS={r[\"medianRps\"]:6} avg={r[\"medianLatencyAvgMs\"]:6}ms p99={r[\"medianLatencyP99Ms\"]}ms') for r in json.load(sys.stdin)['results']]"
  ```
- **Yang tampak di layar:**
  - Ringkasan median RPS & latensi untuk 1, 2, dan 3 shard + grafik pada laporan PDF.
- **Narasi:**
  > "Untuk benchmark menggunakan `autocannon -c 20 -d 15` dengan 3 kali pengulangan setelah pemanasan, terlihat pola yang menarik dan jujur. Pada point lookup `GET /customers/7`, throughput datar di kisaran `610–621 RPS` karena selalu menyentuh satu shard dan dibatasi CPU `ddbms_api` (0,5 CPU). Pada `GET /products`, throughput sedikit naik dari `505` ke `515 RPS` berkat penyebaran baca antar replika. Namun pada *scatter-gather* `GET /customers`, menambah shard justru menurunkan throughput dari `223` ke `146` hingga `111 RPS` karena amplifikasi 3x query paralel, penggabungan data di API, dan kontensi seluruh container serta `autocannon` pada satu VM dengan hanya 2 vCPU."

---

### 7. Keterbatasan & Penutup (`09:15 – 09:45`, durasi 30 detik)
- **Yang tampak di layar:**
  - Slide kesimpulan / halaman akhir laporan.
- **Narasi:**
  > "Keterbatasan sistem saat ini adalah koordinator masih tunggal dan data sharded belum memiliki replika per shard, serta seluruh node berbagi satu VM 2 vCPU. Namun seluruh tujuan praktikum—mulai dari desain sharding/replikasi, 2PC tahan crash, pembuktian lock, analisis CAP/PACELC, hingga benchmark—telah berhasil dibuktikan secara empiris. Terima kasih, saya siap menjawab pertanyaan."

---

## Perkiraan Pertanyaan Dosen & Jawaban

1. **Mengapa `products` direplikasi penuh sedangkan `customers`, `accounts`, dan `orders` di-sharding?**
   * *Jawaban:* `products` adalah data katalog referensi yang relatif kecil dan dominan dibaca (`read-heavy`), sehingga replikasi penuh memungkinkan *random read + failover* serta menjaga *foreign key* lokal dari `orders(product_id)`. Sebaliknya, `customers`, `accounts`, dan `orders` tumbuh seiring transaksi (*write-heavy*), sehingga di-shard secara *co-located* memakai `customer_id` agar join profil–saldo dan pembuatan order tetap berjalan lokal dalam satu node tanpa 2PC.
2. **Mengapa pakai `md5(key) mod SHARD_COUNT` dibanding *range sharding*?**
   * *Jawaban:* ID pelanggan yang berurutan (`1..1000`) akan menumpuk di satu shard (*hotspot*) jika memakai range sharding atau modulo mentah pada ID tertentu, sedangkan hash MD5 mendistribusikan key secara acak seragam (`326`, `339`, `335` pada 1.000 pelanggan). Kelemahannya adalah *rebalancing* saat `SHARD_COUNT` berubah memerlukan migrasi ulang, sehingga untuk benchmark kami melakukan `TRUNCATE` lalu seed ulang.
3. **Apa bedanya me-kill koordinator pada mode `before_decision` dan `after_decision`?**
   * *Jawaban:* Pada `after_decision`, koordinator sudah menulis dan mem-`fsync` `decision: "COMMIT"` di `data/coordinator/` sebelum crash, sehingga saat restart recovery mengeksekusi `COMMIT PREPARED` (transaksi tuntas). Pada `before_decision`, log masih berstatus `PREPARING`, sehingga sesuai aturan *presumed abort*, recovery mengeksekusi `ROLLBACK PREPARED` dan saldo kembali ke keadaan semula.
4. **Bagaimana jika koordinator crash tepat saat satu shard mati?**
   * *Jawaban:* Fungsi recovery kami memeriksa kesehatan semua shard aktif lebih dulu. Jika ada shard partisipan atau shard aktif yang mati, recovery otomatis **ditunda (*deferred*)** agar tidak terjadi kondisi setengah commit dan setengah rollback. Begitu shard yang mati menyala kembali, siklus recovery berikutnya menuntaskannya.
5. **Mengapa pada benchmark `GET /customers` melambat 50% ketika memakai 3 shard?**
   * *Jawaban:* Karena `GET /customers` adalah query *scatter-gather* yang mengeksekusi `SHARD_COUNT` query paralel setiap request lalu menggabung & menyortir hingga 300 baris di satu proses `ddbms_api` (`0,50 CPU`), ditambah kontensi CPU karena 3 container PostgreSQL (`1,50 CPU`), `ddbms_api` (`0,50 CPU`), dan `autocannon` semuanya berebut `2` vCPU fisik pada VM yang sama.
6. **Mengapa `GET /total-balance` mengembalikan HTTP `503` saat `shard2` mati, padahal `GET /customers` tetap mengembalikan `200`?**
   * *Jawaban:* Sesuai analisis CAP/PACELC, agregasi saldo keuangan bersifat `CP` (*fail-closed*): mengembalikan jumlah saldo dari 2 dari 3 shard akan menyesatkan secara bisnis karena sepertiga saldo hilang. Sedangkan daftar pelanggan (`GET /customers`) mengembalikan hasil *best-effort* dengan penanda eksplisit `partial: true` dan daftar `unavailableShards`.
7. **Bagaimana mencegah recovery periodik membatalkan transaksi 2PC yang sebenarnya masih berjalan normal (`COMMIT_DELAY`)?**
   * *Jawaban:* Koordinator menyimpan `Set` memori `inFlightGids` untuk setiap GID yang sedang dieksekusi oleh proses `ddbms_api` aktif. Recovery periodik melewati semua GID yang ada di `inFlightGids` dan hanya memulihkan transaksi yatim (*orphaned*) yang tersisa setelah crash/restart.
