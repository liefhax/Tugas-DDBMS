# Laporan Infrastruktur (`ddbms-commerce`)

Dokumen ini mencatat spesifikasi infrastruktur host Proxmox (data pemilik) dan hasil inspeksi aktual VM target `ddbms-commerce` serta seluruh container proyek.

**Keterangan Label Sumber Data:**
- `VERIFIED (SSH / Inspeksi VM Langsung)`: diperiksa langsung di dalam VM `ddbms-commerce` (`10.10.10.102`) menggunakan perintah Linux/Docker.
- `OWNER-PROVIDED (Data Pemilik)`: data infrastruktur host Proxmox dan node lain yang diberikan pemilik proyek (tidak diakses/diinspeksi langsung sesuai aturan batas akses).

---

## 1. Infrastruktur Host Proxmox (Data Pemilik)

| Komponen | Spesifikasi | Status & Sumber |
|---|---|---|
| Hypervisor | Proxmox VE `9.2.0` | `OWNER-PROVIDED (Data Pemilik)` |
| CPU Host | Intel Core i3-6100T (2 core / 4 thread) | `OWNER-PROVIDED (Data Pemilik)` |
| RAM Host | 11 GiB | `OWNER-PROVIDED (Data Pemilik)` |
| Bridge Jaringan | `vmbr0` (`10.10.10.10/24`, gateway `10.10.10.1`) | `OWNER-PROVIDED (Data Pemilik)` |
| Node Lain (Tidak Disentuh) | LXC 100 `docker-host` (`10.10.10.100`), LXC 101 `adguard` (`10.10.10.53`), `/mnt/hdd-data` | `OWNER-PROVIDED (Data Pemilik)` |

---

## 2. Spesifikasi VM Target `ddbms-commerce` (VM 102)

| Parameter | Nilai Aktual Terobservasi | Perintah Verifikasi | Status & Sumber |
|---|---|---|---|
| Hostname | `ddbms-commerce` | `hostname` | `VERIFIED (Inspeksi VM)` |
| Sistem Operasi | Ubuntu 24.04.4 LTS (Noble Numbat) | `cat /etc/os-release` | `VERIFIED (Inspeksi VM)` |
| Kernel | `Linux 6.8.0-155-generic x86_64` | `uname -a` | `VERIFIED (Inspeksi VM)` |
| vCPU | `2` vCPU (`Intel(R) Core(TM) i3-6100T CPU @ 3.20GHz`, 2 cores, 1 thread/core) | `lscpu`, `nproc` | `VERIFIED (Inspeksi VM)` |
| RAM & Swap | Total `3.8Gi`, Swap `0B` | `free -h` | `VERIFIED (Inspeksi VM)` |
| Disk & LVM | Disk `sda` `15G`; LV `/` `9.8G` (`ubuntu-vg/ubuntu-lv` `10.00g`), `/boot` `1.7G`; `VFree <3.25g` pada `ubuntu-vg` | `df -h`, `lsblk`, `vgs`, `lvs` | `VERIFIED (Inspeksi VM)` |
| Ruang Disk Akhir (`/`) | Size `9.8G`, Used `4.5G`, Avail `4.8G` (`49%`) pasca build & benchmark | `df -h` | `VERIFIED (Inspeksi VM)` |
| Antarmuka & IP | `ens18` `UP`, `10.10.10.102/24`, default gateway `10.10.10.1` | `ip -br a`, `ip route` | `VERIFIED (Inspeksi VM)` |
| DNS | `10.10.10.53` (primary), `1.1.1.1` (secondary) | `resolvectl status` | `VERIFIED (Inspeksi VM)` |
| User & Sudo | `liefcbcb` (`uid=1000`), `sudo NOPASSWD: OK` | `id`, `sudo -n true` | `VERIFIED (Inspeksi VM)` |

---

## 3. Perangkat Lunak, Port, dan Container Proyek

| Komponen | Nilai Aktual Terobservasi | Perintah Verifikasi | Status & Sumber |
|---|---|---|---|
| Docker Engine | `Docker version 29.10.2, build 57d3ebd` | `docker --version` | `VERIFIED (Inspeksi VM)` |
| Docker Compose | `Docker Compose version v5.8.1` | `docker compose version` | `VERIFIED (Inspeksi VM)` |
| Node.js / npm | Node.js `v20.20.2`, npm `10.8.2` | `node -v`, `npm -v` | `VERIFIED (Inspeksi VM)` |
| Git | `git version 2.43.0` | `git --version` | `VERIFIED (Inspeksi VM)` |
| Network Docker | `ddbms-network` (`bridge`) | `docker compose config` | `VERIFIED (Inspeksi VM)` |
| Port Host Aktif | `22` (SSH), `3000` (`ddbms_api`), `127.0.0.1:54321..54323` (`ddbms_shard1..3`) | `ss -tulnp`, `docker compose ps` | `VERIFIED (Inspeksi VM)` |

### Alokasi Resource & Konfigurasi Container (`docker inspect`)

| Container | Image | Mem Limit | CPU Limit | Log Driver & Rotasi | Bind Mount Data | Status |
|---|---|---|---|---|---|---|
| `ddbms_api` | `ddbms-commerce-api` (`node:20-alpine`) | `402653184` (`384 MB`) | `500000000` (`0.50 CPU`) | `json-file` (`10m`, max 3 file) | `../data/coordinator` | `VERIFIED (Inspeksi VM)` |
| `ddbms_shard1` | `postgres:16-alpine` | `536870912` (`512 MB`) | `500000000` (`0.50 CPU`) | `json-file` (`10m`, max 3 file) | `../data/shard1` | `VERIFIED (Inspeksi VM)` |
| `ddbms_shard2` | `postgres:16-alpine` | `536870912` (`512 MB`) | `500000000` (`0.50 CPU`) | `json-file` (`10m`, max 3 file) | `../data/shard2` | `VERIFIED (Inspeksi VM)` |
| `ddbms_shard3` | `postgres:16-alpine` | `536870912` (`512 MB`) | `500000000` (`0.50 CPU`) | `json-file` (`10m`, max 3 file) | `../data/shard3` | `VERIFIED (Inspeksi VM)` |

- **Total Memory Limit Gabungan:** `384 MB + (3 × 512 MB) = 1920 MB` (`~1,88 GiB`), berada jauh di bawah batas maksimal `3,5 GB` (`VERIFIED`).
- **Parameter 2PC PostgreSQL:** `max_prepared_transactions = 50` terverifikasi aktif di ketiga shard (`SHOW max_prepared_transactions;`) (`VERIFIED`).
