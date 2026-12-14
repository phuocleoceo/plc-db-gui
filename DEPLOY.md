# Hướng dẫn chạy, build và phát hành `plc-db-gui` (macOS, Windows, Linux)

## 1. Yêu cầu môi trường

- **Rust (stable)** qua [rustup.rs](https://rustup.rs/)
- **Node.js (≥ 20)** (kèm sẵn `npm`)
- **macOS:** `xcode-select --install`
- **Windows:** Visual Studio C++ Build Tools (*Desktop development with C++*) + WebView2 Runtime (có sẵn trên Windows 10/11)
- **Linux (Ubuntu / Debian 22.04+):**
  ```bash
  sudo apt-get update
  sudo apt-get install -y \
    build-essential cmake pkg-config \
    libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf \
    libsecret-1-dev
  ```

> Toàn bộ TLS (`rustls`), SSH Tunnel (`russh`), SQLite (`bundled`) và MSSQL TDS (`tiberius`) đều 100% thuần Rust nên **không cần** cài OpenSSL hay ODBC driver hệ thống.

---

## 2. Chạy Dev & Build Local

```bash
# Cài dependencies frontend
npm install

# Chạy ứng dụng chế độ dev (hot-reload)
npm run tauri dev

# Build bộ cài đặt (.app/.dmg trên macOS, .msi/.exe trên Windows, .deb/.rpm trên Linux)
npm run tauri build
```

Cross-compile bản macOS Intel (`x86_64`) trên máy Apple Silicon:
```bash
rustup target add x86_64-apple-darwin
npm run tauri build -- --target x86_64-apple-darwin
```

---

## 3. Bump Version & Phát hành tự động qua GitHub Actions

Dự án cung cấp sẵn `Makefile` và `scripts/bump-version.sh` để đồng bộ version chính xác trên toàn bộ 5 file (`Cargo.toml`, `Cargo.lock`, `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`):

```bash
# Chỉ cập nhật version trên các file (chưa commit/tag)
make bump VERSION=0.2.0

# Cập nhật version, tạo commit, gắn tag v0.2.0 và push lên origin để kích hoạt GitHub Actions Release
make release VERSION=0.2.0
```

Workflow [.github/workflows/release.yml](.github/workflows/release.yml) sẽ tự động build song song cho cả 4 target:
- `macos-latest`: `aarch64-apple-darwin` & `x86_64-apple-darwin` (`.app`, `.dmg`)
- `windows-latest`: `x86_64-pc-windows-msvc` (`.msi`, `.exe`)
- `ubuntu-22.04`: `x86_64-unknown-linux-gnu` (`.deb`, `.rpm`)

Sau khi workflow hoàn tất, vào **GitHub → Releases** để kiểm tra bản Draft và Publish.

---

## 4. Kiểm thử trước khi phát hành

```bash
# Frontend
npm run typecheck && npm run build

# Rust format, clippy & unit tests
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace --exclude plc-db-gui --exclude plc-db-tests
cargo test -p plc-db-tests sqlite

# Integration tests với Docker (Postgres, MySQL, MSSQL, Redis, MongoDB)
cargo test -p plc-db-tests -- --ignored --test-threads=1
```
