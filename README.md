# plc-db-gui

Ứng dụng desktop quản lý cơ sở dữ liệu, viết bằng Rust, Tauri v2 và React.

Hỗ trợ PostgreSQL, MySQL / MariaDB, SQLite, SQL Server, Oracle, Redis và MongoDB: duyệt schema,
chạy truy vấn, sửa dữ liệu trên lưới, import / export theo luồng và kết nối qua SSH tunnel.

## Bắt đầu

Cần Rust (stable) và Node.js 24 trở lên. Yêu cầu theo từng hệ điều hành và cách phát hành nằm trong
[DEPLOY.md](DEPLOY.md).

```bash
npm ci
npm run tauri dev
```

## Cấu trúc

| Thư mục | Nội dung |
| --- | --- |
| `src/` | Giao diện React |
| `src-tauri/` | Ứng dụng Tauri và các command mà giao diện gọi |
| `crates/plc-db-core` | Kiểu dữ liệu dùng chung, trait `DbDriver` / `DbSession`, bộ đệm kết quả |
| `crates/plc-db-drivers` | Driver của từng engine |
| `crates/plc-db-sql` | Tách câu lệnh, sinh SQL, kiểm tra câu lệnh nguy hiểm |
| `crates/plc-db-io` | Import, export và chạy file `.sql` |
| `crates/plc-db-ssh` | SSH tunnel |
| `crates/plc-db-storage` | Kết nối đã lưu, lịch sử và mật khẩu |
| `tests/` | Kiểm thử end-to-end và kiểm thử driver bằng Docker |

## Kiểm tra trước khi gửi thay đổi

```bash
npm run typecheck && npm run lint && npm test && npm run check:commands && npm run build
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace --exclude plc-db-gui --exclude plc-db-tests
cargo test -p plc-db-tests --test sqlite_e2e
```

Kiểm thử với máy chủ cơ sở dữ liệu thật cần Docker:
`cargo test -p plc-db-tests -- --ignored --test-threads=1`.

## Giấy phép

[MIT](LICENSE)
