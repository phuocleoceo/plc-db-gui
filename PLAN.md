# Kế Hoạch Xây Dựng `plc-db-gui` — Ứng Dụng Quản Trị Database Đa Nền Tảng Bằng Rust & Tauri v2

> **Mục tiêu:** Xây dựng một ứng dụng desktop quản trị cơ sở dữ liệu (SQL & NoSQL) lấy cảm hứng từ những phần cốt lõi tốt nhất của **DbGate**, sử dụng **Tauri v2** (toàn bộ lõi kết nối, xử lý dữ liệu và bảo mật viết bằng **Rust**, giao diện WebView bằng **React 19 + TypeScript**), hỗ trợ đầy đủ **Linux, Windows và macOS**.
>
> **Nguyên tắc thiết kế:** Tập trung sâu vào các tác vụ hàng ngày của lập trình viên/DBA (quản lý kết nối, duyệt & sửa dữ liệu, viết & chạy script SQL, xem/sửa schema, import/export) — chủ động loại bỏ các phần cồng kềnh ít dùng như hệ thống dynamic plugin, theme marketplace, cloud sync, web portal hay AI chat.
>
> **Accessibility (U-30):** Toàn bộ giao diện tuân thủ ngữ nghĩa chuẩn (`tree`/`treeitem`, `grid`/`row`/`gridcell` kèm `aria-rowcount`/`aria-colcount`, `tablist`/`tab`), dùng `<button>` cho mọi thao tác bấm, giữ vòng focus rõ ràng (`:focus-visible`), container toast dùng `aria-live="polite"`, và đảm bảo độ tương phản WCAG AA (>= 4.5:1) trên cả Light và Dark theme.

---

## 1. Phạm Vi Dự Án (Scope)

### 1.1. Tính năng cốt lõi (In Scope)
1. **Quản lý kết nối (Connection Manager)**
   - Hỗ trợ tích hợp sẵn (built-in) qua Cargo features:
     - **Giai đoạn 1 (MVP):** PostgreSQL, MySQL / MariaDB, SQLite.
     - **Giai đoạn 2:** SQL Server (MSSQL), Redis, MongoDB.
     - **Giai đoạn 3 (Mở rộng):** DuckDB, ClickHouse.
   - Cấu hình kết nối đầy đủ: Host/Port/User/Password, Connection String (URI), SSL/TLS, **SSH Tunnel** tích hợp sẵn, Test Connection, gắn nhãn môi trường (Dev / Staging / Prod), chế độ **Read-Only** bảo vệ Production.
   - Lưu thông tin nhạy cảm (mật khẩu, SSH passphrase) an toàn bằng **OS Keychain** (macOS Keychain, Windows Credential Manager, Linux Secret Service).
2. **Database Explorer (Object Tree)**
   - Cây đối tượng trực quan: Databases → Schemas → Tables, Views, Indexes, Foreign Keys, Triggers, Functions/Procedures (Collections với MongoDB, Key namespace tree theo dấu `:` với Redis).
   - Tìm kiếm mờ (fuzzy search) nhanh theo tên bảng/đối tượng.
   - Menu ngữ cảnh nhanh: `Select Top 100`, `View Structure`, `Show DDL`, `Export Data`, `Truncate`, `Drop`, `Copy Name`.
3. **Data Grid (Duyệt, Lọc & Chỉnh Sửa Dữ Liệu)**
   - Virtual Scrolling mượt mà cho cả **hàng và cột** (`useVirtualizer` 2 chiều kết hợp tự đo độ rộng cột bằng `canvas.measureText` trên 20 dòng đầu và prefix-sum layout), phân trang Keyset (khi sort theo PK) hoặc `LIMIT/OFFSET` và cửa sổ dòng từ `ResultStore`.
   - **Vùng chọn dạng range (`CellRange`):** Lưu selection bằng danh sách hình chữ nhật `{ r1, c1, r2, c2 }` (kiểm tra `O(số range)` thay vì lưu từng ô), hỗ trợ Shift+mũi tên, Ctrl/Cmd+A, Ctrl/Cmd+click; copy vùng lớn (>1000 ô) xử lý trực tiếp tại Rust (`copy_result_range`) với nhiều định dạng (TSV, CSV, JSON, Markdown, SQL `INSERT`/`UPDATE`).
   - **Đếm dòng thông minh:** Không chạy `COUNT(*)` mỗi lần đổi trang — ưu tiên ước lượng catalog (`pg_class.reltuples`, `information_schema.TABLES.TABLE_ROWS`, `sys.dm_db_partition_stats`) hiển thị dạng `~1.2M rows` kèm nút **Count exact** chạy nền có timeout (`3s`).
   - Lọc dữ liệu trực tiếp theo từng cột (cú pháp lọc kiểu Excel như `=10`, `>100`, `~abc`, `NULL`, `IN (...)`, `BETWEEN ... AND ...`) kèm kiểm tra lỗi cú pháp ngay tại chỗ (chặn áp dụng filter lỗi) và sắp xếp đa cột (`ORDER BY`).
   - **Chỉnh sửa dữ liệu tại chỗ (Inline Edit) theo cơ chế Changeset:** Đánh dấu rõ các ô bị sửa / dòng thêm mới / dòng xóa, hỗ trợ **Preview SQL Script** trước khi bấm Commit (`Cmd/Ctrl + S`), Revert từng dòng / Undo (`Cmd/Ctrl + Z`), hoặc Revert toàn bộ; chỉnh sửa theo **thang nhận diện dòng**: Primary Key → Unique NOT NULL → System RowID (`rowid` / `tableoid+ctid` / `ROWID`, kèm optimistic check giá trị gốc) → All Comparable Columns (hoặc Virtual Key do người dùng chọn); mọi UPDATE/DELETE kiểm tra `rows_affected` và tự rollback khi lệch; khóa chỉnh sửa với View / Materialized View (UPGRADE-2).
   - Cell Inspector xem/sửa giá trị dài (Text, JSON format đẹp, Binary/Hex, `NULL` tách biệt hoàn toàn với chuỗi rỗng `""`).
   - Nhảy nhanh theo khóa ngoại (Foreign Key lookup / jump).
4. **SQL / Script Editor & Query Runner**
   - Làm việc đa tab (Multi-tab, preview tab kiểu VS Code, tab overflow dropdown, giữ 5 tab LRU gần nhất, mở lại tab đã đóng `Shift+Cmd/Ctrl+T`) và chia màn hình (Split pane).
   - Syntax highlighting theo từng SQL dialect, format SQL, **Autocomplete thông minh** dựa trên metadata schema tăng dần có `version` (chỉ phân tích câu lệnh hiện tại, build index 1 lần mỗi `version`).
   - **Phím tắt an toàn (U-04):**
     - `Cmd/Ctrl + Enter`: Chạy **vùng đang bôi đen**, nếu không bôi đen thì chạy **câu lệnh tại con trỏ** (highlight thoáng qua 300ms); không bao giờ âm thầm chạy toàn bộ script nếu con trỏ không nằm trên câu lệnh nào.
     - `Shift + Cmd/Ctrl + Enter`: Chạy **toàn bộ script**.
   - Kiểm tra SQL nguy hiểm (`check_sql_safety`) nối thẳng vào luồng chạy theo môi trường (Prod bắt gõ lại tên object với `DROP`/`TRUNCATE`, Staging hỏi xác nhận, Dev hỏi với `DELETE`/`UPDATE` thiếu `WHERE`); Read-Only chặn chặt tại tầng Rust.
   - Hỗ trợ **Multiple Result Sets**, gạch chân lỗi SQL đúng `line:col` bằng `@codemirror/lint`, toast lỗi không tự tắt kèm "Copy details", tab **Messages / Logs**, và nút **Cancel** (`Esc`) thực sự hủy truy vấn phía DB server mà vẫn giữ session sống.
   - **Query History** theo từng kết nối (tối đa 1000 mục/connection, có tìm kiếm, thời gian chạy, số dòng, trạng thái) và **Saved Scripts**.
   - Hỗ trợ chạy `EXPLAIN` xem query plan dạng text/JSON.
5. **Quản lý Cấu trúc Bảng (Schema / DDL)**
   - Xem và chỉnh sửa cấu trúc bảng: Columns, Data Types, Nullable, Default, Primary Key, Foreign Keys, Indexes, Unique Constraints.
   - Luôn sinh **Preview `CREATE TABLE` / `ALTER TABLE`** trước khi áp dụng.
   - Xem DDL của Table, View, Trigger, Function/Procedure.
6. **Import / Export & Chạy Script Lớn (Streaming)**
   - Export kết quả query hoặc toàn bộ bảng sang: **CSV, JSON, NDJSON, SQL `INSERT`, Excel (`.xlsx`)**.
   - Import dữ liệu từ **CSV, JSON, NDJSON** và thực thi file **`.sql` dung lượng lớn** theo cơ chế stream ở tầng Rust (không nạp toàn bộ file vào RAM, không đẩy dữ liệu lớn qua IPC), có thanh tiến trình và hủy ngang.
7. **Tiện ích thao tác nhanh**
   - Command Palette (`Cmd/Ctrl + K`) tìm nhanh bảng, mở tab mới, chuyển kết nối.
   - Bộ phím tắt chuẩn IDE (`Cmd/Ctrl + Enter` chạy query, `Cmd/Ctrl + S` lưu/commit, `Cmd/Ctrl + W` đóng tab).
   - Giao diện sáng/tối (Light/Dark) mặc định theo hệ điều hành.

### 1.2. Chủ động bỏ qua (Out of Scope)
- Hệ thống Dynamic Plugin runtime (cài plugin từ NPM/registry bên ngoài) → thay bằng driver biên dịch tĩnh gọn nhẹ trong Rust.
- Custom Theme Editor / Theme Marketplace.
- Cloud Sync, tài khoản người dùng, phân quyền Team/RBAC, OAuth/LDAP, Web Server mode (Docker/Browser).
- AI Chat / LangChain / MCP Server.
- Visual Query Designer kéo thả, Perspectives lồng nhau, Chart Builder nâng cao, bản đồ GEO.
- Đa ngôn ngữ (i18n) ở giai đoạn đầu (dùng tiếng Anh chuẩn, có thể tách string sau nếu cần).

---

## 2. Công Nghệ Sử Dụng (Tauri v2 + Rust Stack)

### 2.1. Tổng quan kiến trúc Tauri v2
- **Backend (Rust Core):** Đảm nhiệm 100% logic nặng: kết nối DB, SSH tunnel, phân tích/tách SQL, sinh câu lệnh Changeset/DDL, streaming Import/Export, lưu trữ cục bộ và quản lý bí mật trong OS Keychain.
- **Frontend (WebView gốc của OS — WKWebView / WebView2 / WebKitGTK):** Chỉ làm nhiệm vụ hiển thị UI siêu phản hồi (DataGrid, SQL Editor, Object Tree, Tabs), giao tiếp với Rust qua **Tauri Commands** (request/response) và **Tauri Channels** (streaming dữ liệu & tiến trình).
- **Lợi ích nổi bật so với Electron (DbGate):** Không đóng gói Chromium/Node.js → bộ cài nhỏ hơn ~8–10 lần (`<20MB`), khởi động nhanh hơn, bộ nhớ ổn định khi xử lý file/bảng lớn nhờ Rust streaming, đồng thời vẫn tận dụng được hệ sinh thái UI web đỉnh cao (CodeMirror 6, TanStack Virtual) và hỗ trợ gõ tiếng Việt/IME hoàn hảo trên cả 3 hệ điều hành.

### 2.2. Backend Crates (Rust)

| Lớp chức năng | Crates đề xuất | Lý do lựa chọn |
|---|---|---|
| **App Framework** | `tauri` (v2), `tauri-plugin-dialog`, `tauri-plugin-window-state`, `tauri-plugin-clipboard-manager` | Đóng gói native đa nền tảng, chọn file hệ thống (SQLite/CSV/SQL), ghi nhớ kích thước cửa sổ, IPC Channel hiệu năng cao. |
| **Async Runtime** | `tokio`, `tokio-util` (`CancellationToken`), `futures` | Quản lý đa kết nối bất đồng bộ và hủy query tức thì. |
| **PostgreSQL Driver** | `tokio-postgres`, `tokio-postgres-rustls`, `postgres-types` | Driver low-level đọc dynamic schema/OID, streaming rows, hỗ trợ `CancelToken` (linh hoạt hơn `sqlx` vốn thiên về compile-time query). |
| **MySQL / MariaDB** | `mysql_async` | Thuần Rust, hỗ trợ `rustls`, multi-result sets, streaming kết quả lớn. |
| **SQLite** | `rusqlite` (feature `bundled`) | Nhúng sẵn mã nguồn SQLite — không cần thư viện hệ thống trên Win/Mac/Linux; chạy qua `spawn_blocking`. |
| **SQL Server (MSSQL)** | `tiberius`, `tokio-util` (`Compat`) | Giao thức TDS thuần Rust, không yêu cầu cài ODBC driver. |
| **Redis / MongoDB** | `redis` (async `tokio-comp`), `mongodb`, `bson` | Official / chuẩn cộng đồng Rust, hỗ trợ async đầy đủ. |
| **TLS & SSH Tunnel** | `rustls`, `rustls-native-certs`, `russh`, `russh-keys` | **100% thuần Rust**, tránh hoàn toàn vấn đề link OpenSSL khi cross-build trên Windows/Linux. |
| **SQL Parsing & Filter** | `sqlparser`, `sqlformat`, `winnow` | Parse SQL đa dialect, format SQL, dịch chuỗi lọc cột Excel-like thành AST an toàn (chống SQL injection). |
| **Import / Export** | `csv`, `serde`, `serde_json`, `rust_xlsxwriter`, `calamine` | Xử lý stream CSV/JSON/NDJSON và đọc/ghi Excel `.xlsx` trực tiếp tại Rust, không tốn RAM WebView. |
| **Local Store & Bảo mật** | `rusqlite`, `directories`, `keyring`, `aes-gcm`, `argon2` | Lưu config/history theo chuẩn thư mục từng OS; mật khẩu trong OS Keychain (có fallback file mã hóa AES-GCM cho Linux tối giản). |
| **Type Safety IPC** | `tauri-specta` + `specta` | Tự động sinh TypeScript bindings chuẩn xác từ Rust structs & `#[tauri::command]`, loại bỏ lỗi lệch type giữa FE và BE. |
| **Logging & Lỗi** | `tracing`, `tracing-subscriber`, `tracing-appender`, `thiserror`, `anyhow` | Structured logging xoay vòng file log, chuẩn hóa lỗi trả về UI. |
| **Integration Tests** | `testcontainers`, `testcontainers-modules` | Dựng container Postgres/MySQL/MSSQL/Redis/MongoDB thật để test driver tự động. |

### 2.3. Frontend Stack (React trong Tauri WebView)

| Thành phần | Công nghệ đề xuất | Lý do lựa chọn |
|---|---|---|
| **UI Framework** | **React 19** + **TypeScript** + **Vite** | Hệ sinh thái lớn nhất, thư viện phong phú, dễ mở rộng đội ngũ và bảo trì lâu dài. |
| **State Management** | **Zustand** | Nhẹ, ít boilerplate, hỗ trợ selector tối ưu re-render cho workspace nhiều tab, session, schema cache và changeset. |
| **UI Primitives & Styling** | **Tailwind CSS v4** + **Radix UI** (hoặc **shadcn/ui**) + **`lucide-react`** | Có sẵn ContextMenu, Dialog, Dropdown, Tabs, Tooltip chuẩn desktop & accessibility; hỗ trợ Light/Dark theo OS (`prefers-color-scheme`). |
| **SQL / Script Editor** | **CodeMirror 6** (`@codemirror/lang-sql`, `@codemirror/autocomplete`, `@codemirror/search`) | Nhẹ hơn Monaco ~5 lần, khởi động tức thì, hỗ trợ IME tiếng Việt hoàn hảo, dễ cắm schema-aware autocomplete và nhiều SQL dialect. |
| **Data Grid** | **TanStack Table v8** (`@tanstack/react-table`) + **TanStack Virtual** (`@tanstack/react-virtual`) | Hệ sinh thái React mạnh mẽ cho virtual hóa hàng/cột (mượt với hàng trăm nghìn dòng), resize cột, sort đa cột, inline editing và điều hướng bàn phím kiểu Excel. |
| **Layout & Command Palette** | **`react-resizable-panels`** + **`cmdk`** | Chia panel Sidebar / Editor / Result / Cell Inspector mượt mà; Command Palette (`Cmd/Ctrl + K`) chuẩn IDE. |

---

## 3. Cấu Trúc Workspace & Thư Mục

```text
plc-db-gui/
├── Cargo.toml                      # Rust Cargo workspace manifest
├── Cargo.lock
├── package.json                    # Frontend dependencies & scripts (npm)
├── vite.config.ts                  # Cấu hình Vite cho Tauri frontend
├── PLAN.md                         # Tài liệu kế hoạch này
├── crates/                         # Toàn bộ lõi Rust độc lập, dễ test CLI/unit không cần mở GUI
│   ├── plc-db-core/                # Domain models, traits (DbDriver, DbSession), DbValue enum,
│   │                               # Schema metadata, Changeset model, DbError
│   ├── plc-db-sql/                 # SQL statement splitter (đa dialect), SQL generator
│   │                               # (INSERT/UPDATE/DELETE/DDL), Excel-like filter parser (winnow),
│   │                               # Schema-aware autocomplete helper
│   ├── plc-db-ssh/                 # SSH Tunnel manager (russh local port forwarding)
│   ├── plc-db-drivers/             # Hiện thực DbDriver (bật/tắt qua Cargo features)
│   │   └── src/
│   │       ├── postgres.rs
│   │       ├── mysql.rs
│   │       ├── sqlite.rs
│   │       ├── mssql.rs
│   │       ├── redis.rs
│   │       └── mongo.rs
│   ├── plc-db-io/                  # Streaming Import/Export (CSV, JSON, NDJSON, SQL, XLSX)
│   │                               # & Batch SQL Script Runner
│   └── plc-db-storage/             # SQLite local store (connections, history, saved scripts,
│                                   # workspace state) + OS Keychain / Credential Vault
├── src-tauri/                      # Lớp vỏ Tauri v2 (mỏng, nối IPC vào crates/*)
│   ├── Cargo.toml
│   ├── tauri.conf.json             # App metadata, window config, bundle targets (dmg/msi/AppImage/deb)
│   ├── capabilities/               # Tauri v2 permissions & security capabilities
│   ├── icons/                      # App icons (.icns, .ico, .png)
│   └── src/
│       ├── main.rs
│       ├── lib.rs                  # Khởi tạo Tauri app, plugins, AppState
│       ├── state.rs                # Active sessions, CancellationTokens, SSH tunnels
│       └── commands/               # #[tauri::command] handlers (connections, metadata, query,
│                                   # data_edit, schema, io, history)
├── src/                            # Frontend React 19 + TypeScript
│   ├── main.tsx
│   ├── App.tsx
│   ├── lib/
│   │   └── bindings.ts             # Auto-generated TypeScript types & commands từ tauri-specta
│   ├── stores/                     # Zustand stores (connections, tabs, activeSession, schemaCache, changeset)
│   ├── components/                 # DataGrid, SqlEditor (CodeMirror 6), ObjectTree, CellInspector,
│   │                               # FilterBar, CommandPalette (cmdk), ui/ (Radix / shadcn)
│   └── views/                      # ConnectionModal, TableDataTab, QueryTab, StructureTab, ImportExportModal
└── tests/                          # Rust integration tests với testcontainers
```

---

## 4. Thiết Kế Kiến Trúc Cốt Lõi & Giao Tiếp IPC

### 4.1. Chiến lược IPC giữa Frontend và Rust (Tối ưu cho dữ liệu lớn)
1. **Request / Response (`#[tauri::command]` + `tauri-specta`):**
   - Dùng cho các thao tác ngắn và có cấu trúc rõ ràng: kết nối, test connection, lấy danh sách database/table/columns, lấy DDL, chạy truy vấn có phân trang (ví dụ 100–500 dòng/trang), preview & commit changeset.
2. **Streaming (`tauri::ipc::Channel<T>`):**
   - Dùng cho các tác vụ dài hoặc dữ liệu lớn:
     - Chạy SQL script gồm nhiều câu lệnh → stream từng sự kiện `StatementStarted`, `ResultSetReady`, `Message`, `StatementError`, `Finished`.
     - Import/Export file hàng triệu dòng → xử lý **hoàn toàn ở Rust** (đọc DB stream → ghi thẳng ra đĩa), chỉ gửi `ProgressEvent { rows_processed, bytes_written, elapsed_ms }` qua Channel về UI mỗi ~100ms.
3. **Hủy truy vấn thực sự (Cancellation):**
   - Mỗi lần chạy query sinh một `execution_id` gắn với `CancellationToken` trong `AppState`.
   - Nút **Cancel** (`Esc`) gọi command `cancel_execution(execution_id)` → hủy Tokio task và gửi tín hiệu cancel trực tiếp xuống DB (`tokio_postgres::CancelToken`, `KILL QUERY` của MySQL, `sqlite3_interrupt` của SQLite) trong khi giữ session sống.
4. **Result Store tại Rust & API lấy dòng theo cửa sổ (U-02):**
   - Kết quả query lớn được lưu trong `ResultStore` ở `plc-db-core` với **lock riêng cho từng buffer** (`Arc<Mutex<ResultBuffer>>`, không có global lock khi đọc).
   - Khi vượt ngưỡng RAM (25.000 dòng), tự động spill ra file tạm có mảng chỉ mục offset `Vec<u64>` để đọc ngẫu nhiên theo `O(1)` seek.
   - Frontend chỉ giữ cache LRU (~20 trang × 500 dòng) qua `get_result_rows(result_id, offset, limit)`, tải thêm bằng `fetch_more_result_rows`, copy lớn ở Rust bằng `copy_result_range`, và giải phóng RAM bằng `release_result` khi đóng tab/chạy lại.
5. **Hai session riêng cho mỗi connection: `user_session` và `meta_session` (U-05):**
   - `ActiveSessionEntry` tách biệt `user_session` (chạy query người dùng, phân trang bảng) và `meta_session` (mở lazy cho `list_*`, `get_table_structure`, `get_schema_cache`, `get_ddl`, `count_table_rows`).
   - Nhờ đó, một câu lệnh nặng (`SELECT pg_sleep(30)`) không bao giờ làm treo Object Tree hay Autocomplete.

### 4.2. Kiểu dữ liệu trung gian (`DbValue`), giới hạn tại driver & payload IPC
- **Giới hạn số dòng ngay tại driver (`FetchLimits`, U-01):** Mọi driver SQL đều stream kết quả (`query_raw` ở Postgres, `result_set.stream` ở MySQL, `step()` ở SQLite/DuckDB, `QueryStream` ở MSSQL), đọc tối đa `max_rows + 1` dòng để xác định `has_more` rồi dừng/cancel ngay phía server — không bao giờ collect toàn bộ bảng lớn vào RAM.
- **Định dạng payload IPC (`DbValue`, U-12):**
  - `Int64` vượt ngưỡng `Number.MAX_SAFE_INTEGER` (cùng `Decimal`, `Bytes`, `Timestamp`) được truyền sang UI kèm type tag và chuỗi hiển thị chính xác, đảm bảo sửa ô khác không làm sai lệch dữ liệu gốc.
  - Các ô `Bytes`/Text rất lớn (>64KB) chỉ gửi bản xem trước (preview + kích thước) trên grid; chỉ tải toàn bộ nội dung khi người dùng mở **Cell Inspector**.
  - Các kết quả >500 dòng chỉ đẩy cửa sổ đầu tiên qua IPC `ResultSetReady`, phần còn lại đọc theo cửa sổ từ `ResultStore`; có thể tối ưu thêm bằng raw bytes/columnar nếu benchmark vượt 50ms/5000 dòng.

### 4.3. Cơ chế Changeset & An Toàn Dữ Liệu (Học hỏi từ DbGate)
- Mọi thao tác sửa ô, thêm dòng, xóa dòng trên DataGrid được gom thành `TableChangeSet`. Mỗi dòng có `rowKey` (khóa UI) tách khỏi điều kiện `WHERE` (`primaryKey` = match values, `rowLocator`); `identityMode` (`RowIdentityMode`) do `query_table_page` quyết định (`QueryResult.rowIdentityMode/rowIdentityColumns/rowLocators`), rowid **không** nằm trong `columns`/`rows`.
- Frontend gửi `TableChangeSet` xuống `plc-db-sql` (Rust):
  - `preview_changeset_sql(...)` → trả về danh sách câu lệnh SQL chuẩn theo từng dialect (kèm `warnings`: cột bị loại khỏi WHERE, chế độ no-PK) để người dùng kiểm tra trước.
  - `commit_changeset(...)` → `build_changeset_plan` sinh `CheckedStatement { sql, expected_rows, row_key }` và gọi `execute_checked_transaction` trong **1 Transaction**; câu UPDATE/DELETE nào tác động khác `expected_rows` (mặc định 1; N khi gộp N dòng trùng hệt hoặc người dùng xác nhận "Apply to all N") → rollback toàn bộ, lỗi `AFFECTED_ROWS_MISMATCH` (`ErrorPayload.affectedRows`). Oracle chỉ rollback về savepoint `PLC_BATCH`.
- Driver implement `execute_checked_transaction`; `execute_transaction(&[String])` là default wrapper (import, DDL không kiểm). MySQL bật `CLIENT_FOUND_ROWS` (affected = matched rows, cả ở Query tab); MSSQL đếm bằng `@@ROWCOUNT` của chính câu lệnh (không cộng dòng do trigger).
- Cột chỉ vào `WHERE` theo giá trị gốc khi kiểu nằm trong allowlist từng dialect và giá trị không `Truncated`/`Float64`/`Array`/binary > 1 KiB.

### 4.4. SQL Statement Splitter & Autocomplete
- **SQL Splitter (Rust — `plc-db-sql`):** Tách script thành các câu lệnh riêng biệt, xử lý chuẩn chuỗi nháy đơn/kép, comment `--` / `/* */`, PostgreSQL dollar-quoting (`$$ ... $$`), MySQL `DELIMITER`, giúp tính năng **"Chạy câu lệnh tại con trỏ"** chính xác tuyệt đối.
- **Autocomplete (CodeMirror 6 + SchemaCache):** Khi kết nối DB, Rust nạp metadata (bảng, view, cột, kiểu dữ liệu) trả về cache nhẹ ở FE; extension autocomplete của CodeMirror 6 gợi ý tức thì tên bảng, cột, alias theo ngữ cảnh `SELECT / FROM / JOIN / WHERE`.

---

## 5. Lộ Trình Thực Hiện (Implementation Roadmap)

### Giai đoạn 0: Khởi Tạo Khung Dự Án Tauri v2 & CI Đa Nền Tảng (1 tuần)
- [ ] Khởi tạo Cargo workspace (`crates/*` + `src-tauri/`) và Frontend (**React 19 + TypeScript + Vite + Tailwind CSS v4 + Zustand + Radix/shadcn**).
- [ ] Tích hợp `tauri-specta` để tự động sinh TypeScript bindings từ Rust commands.
- [ ] Dựng giao diện khung desktop cơ bản: Sidebar Object Tree, Multi-tab workspace, Split pane (`react-resizable-panels`), thanh trạng thái (Status bar), Light/Dark mode theo OS.
- [ ] Thiết lập GitHub Actions CI chạy `cargo fmt`, `cargo clippy`, `cargo test`, `tsc --noEmit` và build thử trên **Linux, Windows, macOS**.

### Giai đoạn 1: Core Engine & MVP cho PostgreSQL / MySQL / SQLite (3 – 4 tuần)
- [ ] **`plc-db-core`:** Định nghĩa `DbValue`, `ConnectionConfig`, `TableStructure`, `QueryResult`, traits `DbDriver`/`DbSession`, `DbError`.
- [ ] **`plc-db-storage`:** SQLite cục bộ lưu kết nối, thư mục kết nối; `keyring` lưu mật khẩu (kèm fallback AES-GCM cho Linux).
- [ ] **`plc-db-drivers`:** Hoàn thiện 3 driver đầu tiên: **SQLite (`bundled`)**, **PostgreSQL (`tokio-postgres` + `rustls`)**, **MySQL/MariaDB (`mysql_async`)**.
- [ ] **`plc-db-sql`:** SQL Statement Splitter đa dialect + sinh câu lệnh `SELECT` có phân trang & sắp xếp.
- [ ] **UI MVP (`src/`):**
  - Modal quản lý kết nối (Thêm / Sửa / Xóa / Test Connection / Import URI).
  - Sidebar **Object Tree** (Databases / Schemas / Tables / Views) + tìm kiếm mờ (fuzzy filter).
  - **Table Data Tab** (TanStack Table + Virtual, phân trang, sort cột, Cell Inspector xem JSON/Text/Hex).
  - **SQL Query Tab** (CodeMirror 6 với SQL syntax highlighting, chạy toàn bộ / tại con trỏ / vùng chọn, Multiple Result Sets, tab Messages & thời gian chạy, nút Cancel Query).

### Giai đoạn 2: Chỉnh Sửa Dữ Liệu, Schema & SSH Tunnel (3 tuần)
- [ ] **Inline Data Editing & Changeset:** Sửa/Thêm/Xóa dòng trên grid, highlight ô thay đổi, **Preview SQL**, Commit trong Transaction, Discard changes.
- [ ] **Filter Bar kiểu Excel (`plc-db-sql` dùng `winnow`):** Lọc nhanh từng cột (`=`, `!=`, `>`, `<`, `~`, `NULL`, `IN`, `BETWEEN`).
- [ ] **Schema Viewer & Table Structure Editor:** Xem/sửa Columns, PK, FK, Indexes, xem DDL gốc, sinh preview `ALTER TABLE`.
- [ ] **SSH Tunneling (`plc-db-ssh`):** Kết nối qua Jump Host bằng `russh` (password, private key RSA/Ed25519, SSH agent).
- [ ] **Nâng cấp SQL Editor:** Schema-aware Autocomplete trên CodeMirror 6, SQL Formatter, **Query History**, **Saved Scripts**, nhảy nhanh theo Foreign Key.
- [ ] **Command Palette (`Cmd/Ctrl + K`)** & hệ thống phím tắt chuẩn (`Cmd/Ctrl + Enter`, `Cmd/Ctrl + S`, `Cmd/Ctrl + W`, `Cmd/Ctrl + T`).

### Giai đoạn 3: Streaming Import / Export & Batch Script Runner (2 tuần)
- [ ] **`plc-db-io`:**
  - Export (từ bảng hoặc kết quả query) dạng stream trực tiếp tại Rust sang **CSV, JSON, NDJSON, SQL `INSERT`, Excel (`.xlsx`)**.
  - Import từ **CSV, JSON, NDJSON** với giao diện preview 20 dòng đầu & ánh xạ cột (column mapping).
  - **SQL File Runner:** Chạy file `.sql` hàng trăm MB dạng stream với thanh tiến trình qua Tauri Channel, tùy chọn "Stop on error" hoặc "Continue".
- [ ] **An toàn Production:** Chế độ Read-Only, gắn màu kết nối (Prod/Staging/Dev), hộp thoại xác nhận khi chạy câu lệnh nguy hiểm (`DROP`, `TRUNCATE`, `DELETE`/`UPDATE` thiếu `WHERE`) trên môi trường Prod.

### Giai đoạn 4: Mở Rộng Hệ Quản Trị CSDL (3 tuần)
- [ ] **SQL Server (MSSQL)** dùng `tiberius` (pure Rust TDS).
- [ ] **Redis:** Tree view phân cấp theo dấu `:`, xem/sửa `String`, `Hash`, `List`, `Set`, `ZSet`, chỉnh TTL, Redis command console.
- [ ] **MongoDB:** Duyệt Collections, JSON/Table view cho documents, lọc theo JSON filter, sửa document trực tiếp.
- [ ] *(Tùy chọn)* **DuckDB** (`duckdb` bundled) mở trực tiếp file `.duckdb` / `.parquet` cục bộ.

### Giai đoạn 5: Kiểm Thử Chuyên Sâu & Phát Hành Đa Nền Tảng (2 tuần)
- [ ] Bộ **Integration Tests** với `testcontainers` cho tất cả DB drivers (DDL, DML, Unicode, timezone, numeric precision, binary, cancel query).
- [ ] Kiểm thử thực tế trên cả 3 hệ điều hành (macOS Apple Silicon/Intel, Windows 11, Ubuntu/Fedora Linux cả X11 và Wayland).
- [ ] Tối ưu hiệu năng (virtual grid, thời gian load metadata schema lớn hàng nghìn bảng) và hoàn thiện GitHub Actions release pipeline.

---

## 6. Chiến Lược Hỗ Trợ & Đóng Gói Đa Nền Tảng (Linux, Windows, macOS)

### 6.1. Đặc thù từng hệ điều hành với Tauri v2
- **Tránh phụ thuộc thư viện C hệ thống ở Rust:** Dùng `rustls` (thay OpenSSL), `russh` (thay libssh2), `rusqlite` (`bundled`), `tiberius` (thay ODBC).
- **WebView từng OS:**
  - **macOS:** Sử dụng sẵn **WKWebView** (hỗ trợ cả Apple Silicon `aarch64` và Intel `x86_64`).
  - **Windows:** Sử dụng **WebView2** (có sẵn trên Windows 10/11; trình cài đặt Tauri tự xử lý bootstrapper nếu thiếu).
  - **Linux:** Sử dụng **WebKitGTK 4.1**. Lưu ý kiểm tra tương thích với Wayland/NVIDIA (cung cấp flag/hướng dẫn fallback nếu cần) và build AppImage trên Ubuntu 22.04 LTS để tương thích rộng `glibc`.
- **Keychain fallback trên Linux:** Khi chạy trên desktop Linux tối giản không có `gnome-keyring`/`kwallet`, tự động fallback sang local vault mã hóa bằng `aes-gcm` + `argon2`.
- **Phím tắt & Đường dẫn chuẩn OS:** Dùng `directories` cho thư mục config/data/logs; tự động ánh xạ `Cmd` (macOS) ↔ `Ctrl` (Windows/Linux) trong toàn bộ phím tắt và Command Palette.

### 6.2. Đóng gói & Release tự động (GitHub Actions + `tauri-apps/tauri-action`)

| Hệ điều hành | Kiến trúc | Định dạng đầu ra | Ghi chú |
|---|---|---|---|
| **macOS** | `aarch64` & `x86_64` (hoặc Universal) | `.dmg`, `.app` | Hỗ trợ code signing & notarization khi phát hành public |
| **Windows** | `x86_64` (và `aarch64`) | `.msi`, `.exe` (NSIS) | Tận dụng WebView2 gốc nên file cài rất nhẹ |
| **Linux** | `x86_64` & `aarch64` | `.AppImage`, `.deb`, `.rpm` | Build trên `ubuntu-22.04` runner trong GitHub Actions |

---

## 7. Tiêu Chí Thành Công & Ngân Sách Hiệu Năng (Success Metrics)

- **Dung lượng bộ cài:** `< 20MB` trên macOS/Windows/Linux (nhỏ hơn ~10 lần so với Electron); chunk JS khởi tạo `< 400KB` gzip.
- **Thời gian khởi động (Cold start):** `< 800ms` trên cả 3 hệ điều hành.
- **Mức tiêu thụ RAM:** `~80–180MB` khi mở nhiều tab dữ liệu/query; RAM tầng Rust giữ ổn định (`< 50MB` tăng thêm) khi streaming query/export bảng 10.000.000 dòng.
- **Độ tin cậy & An toàn:** Hủy query treo hoạt động tức thì mà không rớt session; chỉnh sửa dữ liệu luôn preview được SQL và bọc trong transaction; kiểm tra SQL nguy hiểm chặn thao tác phá hoại trên Prod; tự động lưu nháp (auto-save có debounce) các tab SQL chưa lưu khi đóng app.

| Chỉ số hiệu năng | Mục tiêu |
|---|---|
| Dòng đầu tiên của `SELECT *` bảng 10M dòng | `< 1s`, RSS Rust tăng `< 50MB` (U-01) |
| Chuyển trang bảng 50M dòng | `< 200ms` (U-07, U-11) |
| Cuộn grid 100k dòng × 80 cột | `60fps`, số DOM node không tăng theo số dòng (U-08) |
| Chọn tất cả rồi copy 100k dòng | chọn `< 16ms`, copy `< 1s` qua Rust `ResultStore` (U-06) |
| Object Tree 10k bảng: mở schema / gõ ô lọc | `< 100ms` / `< 16ms` mỗi lần gõ phím (U-09) |
| Autocomplete trên schema 10k bảng | `< 30ms` mỗi lần gõ (U-10) |
| Metadata phản hồi khi đang chạy query dài | Có — nhờ tách `meta_session` riêng (U-05) |
