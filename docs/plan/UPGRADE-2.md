# UPGRADE-2 — Hỗ trợ chỉnh sửa dữ liệu cho bảng không có Primary Key

> **Ngày lập:** 2026-12-18
> **Bối cảnh:** Hiện tại `plc-db-gui` khóa hoàn toàn `UPDATE` / `DELETE` inline trên mọi bảng không có `PRIMARY KEY` tường minh (`ChangesetBar.tsx`, `DataGrid.tsx`, `plc-db-sql/src/generator.rs`). Điều này an toàn nhưng bất tiện với các bảng log, bảng staging/import, bảng legacy hoặc bảng chỉ có `UNIQUE` index — trong khi các công cụ như DataGrip, DBeaver, TablePlus đều cho phép sửa có kiểm soát.
> **Mục đích:** Lập kế hoạch triển khai cơ chế chỉnh sửa bảng không có Primary Key theo chuẩn an toàn (không bao giờ âm thầm sửa/xóa nhầm nhiều dòng), áp dụng đồng bộ cho toàn bộ SQL drivers.

**Quy ước**
- `P0` = nền tảng kiến trúc & an toàn dữ liệu, bắt buộc xong trước khi mở khóa sửa trên UI. `P1` = triển khai đầy đủ trải nghiệm. `P2` = hoàn thiện & tính năng nâng cao.
- ✅ **Đã xác minh** = đã đối chiếu trực tiếp mã nguồn hiện tại của `plc-db-gui`.
- Đường dẫn tính từ gốc repo `plc-db-gui`.

---

## 1. Hiện trạng mã nguồn & các điểm nghẽn (✅ đã xác minh)

| # | Hiện trạng / Giới hạn | Vị trí |
|---|---|---|
| 1 | **Khóa cứng khi `primary_key_columns` rỗng.** Cả frontend lẫn Rust generator đều chỉ cho phép `UPDATE`/`DELETE` khi có `is_primary_key = true`. | `src/views/TableDataTab.tsx:166-167`, `src/components/DataGrid/DataGrid.tsx:497`, `crates/plc-db-sql/src/generator.rs:373-380` |
| 2 | **`TableStructure.kind` bị hardcode là `TableKind::Table`.** Trong `get_table_structure`, cả 6 SQL driver đều trả `TableKind::Table` kể cả khi object là View / Materialized View (chỉ `list_tables` phân biệt đúng). Nếu mở edit không kiểm tra loại object, View sẽ hiện như bảng sửa được và lỗi khi commit hoặc khi `SELECT rowid`. | `crates/plc-db-drivers/src/{postgres,mysql,sqlite,mssql,oracle,duckdb}.rs` |
| 3 | **`execute_transaction` chưa có guard `expected_rows` cho từng câu lệnh.** Cả 6 SQL driver đã đọc `rows_affected` và rollback khi lỗi SQL, nhưng chưa rollback khi một câu `UPDATE`/`DELETE` tác động `0` hoặc `> 1` dòng. | `crates/plc-db-core/src/driver.rs:102-106`, `src-tauri/src/commands/data_edit.rs:52-55` |
| 4 | **`useChangesetStore` dùng `serializePk(pk)` vừa làm UI row key vừa làm điều kiện `WHERE`.** Nếu fallback sang `AllColumns` trên bảng có 2 dòng giống hệt nhau, 2 dòng sẽ đụng cùng 1 key trong `updatesByPk` / `deletesByPk`. | `src/stores/useChangesetStore.ts:10-20, 65-68` |
| 5 | **Các cột `Truncated` (>64 KiB) và kiểu không so sánh bằng (`json` Postgres, `CLOB`/`BLOB`, `xml`/`text`/`image`, `float`) chưa được lọc ra khỏi `WHERE`.** Đưa thẳng vào `WHERE` sẽ gây lỗi SQL hoặc trượt match (`0 rows affected`). | `crates/plc-db-core/src/value.rs:18-44`, `crates/plc-db-sql/src/generator.rs:444-460` |
| 6 | **Lỗi `cached_table_structure` bị nuốt âm thầm trong `query_table_page`.** Khối `if let Ok(structure) = ...` khiến lỗi quyền đọc system catalog bị hiểu nhầm thành "bảng không có Primary Key". | `crates/plc-db-drivers/src/{postgres,mysql,sqlite,mssql,oracle,duckdb}.rs` |

---

## 2. Thiết kế kiến trúc — Thang nhận diện dòng (Row Identity Ladder)

Thay vì chỉ dựa vào `WHERE` toàn bộ cột ngay lập tức, `plc-db-gui` sẽ chọn chiến lược định danh dòng theo **thứ tự ưu tiên từ an toàn nhất xuống linh hoạt nhất**:

| Bậc | Chế độ (`RowIdentityMode`) | Điều kiện kích hoạt | Độ an toàn & tốc độ |
|---|---|---|---|
| **0** | `ReadOnlyView` | `TableKind::View`, `MaterializedView`, `SystemTable` | Khóa sửa inline, hiện thông báo rõ *"Views are read-only"* (không nhầm với "No Primary Key"). |
| **1** | `PrimaryKey` | Bảng có `PRIMARY KEY` tường minh (1 hoặc nhiều cột). | Tuyệt đối, dùng index PK (`O(log N)`). Giữ nguyên hành vi hiện tại. |
| **2** | `UniqueNotNull` | Không có PK, nhưng có `UNIQUE` constraint/index mà **mọi cột đều `NOT NULL`** (nếu có nhiều index, ưu tiên ít cột nhất). | Tương đương PK, dùng unique index (`O(log N)`). |
| **3** | `HiddenRowId` | Không có PK/Unique và engine hỗ trợ cột rowid vật lý ổn định: `rowid` (SQLite không phải `WITHOUT ROWID`, DuckDB), `ctid` (PostgreSQL), `ROWID` (Oracle). | Rất cao & nhanh; với Postgres `ctid` kèm guard `rows_affected == 1` + khuyến nghị thêm giá trị gốc cột bị sửa vào `WHERE` để chống stale `ctid` sau `VACUUM`/`UPDATE` đồng thời. |
| **4** | `AllColumns` | Không thỏa Bậc 1–3 (MySQL, MSSQL, SQLite `WITHOUT ROWID`, v.v.). | Sinh `WHERE` theo giá trị gốc của **tất cả các cột so sánh được & không bị truncate**, **bắt buộc** chạy qua `execute_checked_transaction` với `expected_rows = Some(1)` (tự động `ROLLBACK` nếu ảnh hưởng `0` hoặc `> 1` dòng). |
| **5** *(P2)* | `VirtualKey` | Người dùng chủ động chọn 1 hoặc nhiều cột làm khóa tạm cho tab hiện tại (kiểu DBeaver). | Dùng các cột đã chọn trong `WHERE`, vẫn giữ guard `expected_rows = Some(1)` khi commit. |

### Ma trận hỗ trợ theo hệ CSDL

| Engine | Bậc 1 (PK) | Bậc 2 (Unique NOT NULL) | Bậc 3 (Hidden RowID) | Bậc 4 (All Columns + Guard) |
|---|---|---|---|---|
| **PostgreSQL** | ✅ | ✅ | ✅ `ctid` (`text` cast `ctid::text`) | ✅ (fallback nếu cần) |
| **SQLite** | ✅ | ✅ | ✅ `_rowid_` / `rowid` (trừ bảng `WITHOUT ROWID` hoặc có cột trùng tên) | ✅ (cho `WITHOUT ROWID`) |
| **Oracle** | ✅ | ✅ | ✅ `ROWID` (`ROWIDTOCHAR(ROWID)`) | ✅ |
| **DuckDB** | ✅ | ✅ | ✅ `rowid` | ✅ |
| **MySQL / MariaDB** | ✅ | ✅ | ❌ (InnoDB không expose rowid) | ✅ (chính cho MySQL không PK) |
| **MSSQL** | ✅ | ✅ | ❌ (không có rowid chuẩn cho `UPDATE`) | ✅ (chính cho MSSQL không PK) |
| **MongoDB** | ✅ (`_id`) | — | — | Không áp dụng (mọi document đều có `_id`) |
| **Redis** | — | — | — | Không áp dụng (dùng `RedisView` riêng) |

---

## 3. Backlog triển khai chi tiết

### 3.1. P0 — Nền tảng dữ liệu, loại bảng & bảo vệ Transaction (làm trước)

#### U2-01 · Xác định chính xác `TableKind` trong `get_table_structure` ✅
- **Vấn đề:** Hiện tại cả 6 SQL driver đều hardcode `kind: TableKind::Table` trong `get_table_structure`.
- **Sửa:** `crates/plc-db-drivers/src/{postgres,mysql,sqlite,mssql,oracle,duckdb}.rs`.
- **Làm:**
  - **Postgres:** Truy vấn `c.relkind` từ `pg_catalog.pg_class` (gộp vào batch `try_join!` hiện có) → map qua `pg_relkind_to_table_kind` (`v` → `View`, `m` → `MaterializedView`, còn lại → `Table`).
  - **MySQL:** Kiểm tra `TABLE_TYPE` từ `information_schema.TABLES` (`VIEW` → `View`).
  - **SQLite:** Kiểm tra `type` từ `sqlite_master` (`view` → `View`), đồng thời kiểm tra định nghĩa `sql` có chứa `WITHOUT ROWID` (lưu cờ nội bộ hoặc helper `has_rowid`) để phục vụ U2-06.
  - **MSSQL:** Kiểm tra `TABLE_TYPE` từ `INFORMATION_SCHEMA.TABLES` (gộp thêm 1 câu `SELECT` vào batch hiện có ở `mssql.rs:453`).
  - **Oracle:** Kiểm tra `ALL_OBJECTS.OBJECT_TYPE` (`VIEW`, `MATERIALIZED VIEW`).
  - **DuckDB:** Kiểm tra `table_type` từ `information_schema.tables`.
- **Nghiệm thu:** Unit/integration test xác nhận `get_table_structure` trả `TableKind::View` cho View và `TableKind::Table` cho bảng thường trên cả 6 driver; mở View trong `TableDataTab` luôn bị khóa ở chế độ `ReadOnlyView`.

#### U2-02 · Mở rộng mô hình `RowIdentityMode`, `RowLocator` và lỗi `AffectedRowsMismatch` ✅
- **Sửa:** `crates/plc-db-core/src/changeset.rs`, `crates/plc-db-core/src/query.rs`, `crates/plc-db-core/src/error.rs`, sau đó regen `src/lib/bindings.ts` (specta).
- **Làm:**
  - Thêm enum `RowIdentityMode` vào `plc-db-core`:
    ```rust
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
    #[serde(rename_all = "camelCase")]
    pub enum RowIdentityMode {
        #[default]
        PrimaryKey,
        UniqueKey,
        HiddenRowId,
        AllColumns,
        VirtualKey,
        ReadOnly,
    }
    ```
  - Mở rộng `ColumnMeta` (`crates/plc-db-core/src/query.rs:7-15`):
    - `#[serde(default)] pub is_hidden: bool` — đánh dấu cột ẩn như `__plc_rowid` (không render trên grid, không đưa vào export/copy/filter).
    - `#[serde(default)] pub is_unique_key: bool` — đánh dấu cột thuộc khóa unique đã chọn (Bậc 2).
  - Mở rộng `QueryResult` (`crates/plc-db-core/src/query.rs:19-31`):
    - `#[serde(default)] pub row_identity_mode: Option<RowIdentityMode>` — cho UI biết trang dữ liệu này đang dùng chiến lược nào.
    - `#[serde(default)] pub row_identity_columns: Vec<String>` — danh sách cột định danh thực tế (PK cols, Unique cols, tên cột hidden rowid, hoặc danh sách cột comparable).
    - `#[serde(default)] pub metadata_warning: Option<String>` — phục vụ U2-10.
  - Mở rộng `TableChangeSet` (`crates/plc-db-core/src/changeset.rs:9-20`):
    - `#[serde(default)] pub identity_mode: RowIdentityMode`
    - `#[serde(default)] pub hidden_rowid_expr: Option<String>` (ví dụ `"rowid"`, `"ctid"`, `"ROWID"` — chỉ dùng khi `identity_mode == HiddenRowId`, không quote như tên cột thường).
    - `#[serde(default)] pub allow_multi_row: bool` (mặc định `false` — chỉ bật khi người dùng xác nhận tường minh trên modal).
    - Giữ trường `primary_key` trên `RowUpdate` / `RowDelete` (hoặc thêm alias/trường `match_values: BTreeMap<String, DbValue>` và `column_types: BTreeMap<String, String>` để generator biết kiểu cột khi lọc điều kiện `WHERE`, đảm bảo tương thích ngược sạch sẽ).
  - Thêm variant lỗi vào `DbError` (`crates/plc-db-core/src/error.rs`):
    ```rust
    AffectedRowsMismatch {
        statement_index: u32,
        expected: u64,
        actual: u64,
        sql_preview: String,
    }
    ```
    Map sang `ErrorPayload { code: "AFFECTED_ROWS_MISMATCH", ... }` để frontend nhận diện chính xác tình huống duplicate row hoặc stale row.
- **Nghiệm thu:** `cargo test -p plc-db-core` pass; `bindings.ts` đồng bộ không lỗi TypeScript.

#### U2-03 · Thêm `execute_checked_transaction` với guard `expected_rows` & auto-rollback ✅
- **Bối cảnh:** Khi `identity_mode` là `AllColumns`, `HiddenRowId` hoặc `VirtualKey`, mỗi câu `UPDATE`/`DELETE` đại diện cho đúng **1 dòng trên lưới**. Nếu DB trả `rows_affected == 0` (dòng đã đổi ở phiên khác) hoặc `rows_affected > 1` (trùng dòng), transaction **phải tự rollback ngay lập tức**.
- **Sửa:** `crates/plc-db-core/src/driver.rs`, `crates/plc-db-drivers/src/{postgres,mysql,sqlite,mssql,oracle,duckdb}.rs`, `src-tauri/src/commands/data_edit.rs`.
- **Làm:**
  - Định nghĩa struct:
    ```rust
    pub struct CheckedStatement {
        pub sql: String,
        /// `Some(1)` cho UPDATE/DELETE ở chế độ cần kiểm soát; `None` cho INSERT hoặc khi `allow_multi_row = true`.
        pub expected_rows: Option<u64>,
    }
    ```
  - Thêm method `execute_checked_transaction(&self, statements: &[CheckedStatement], cancel: CancellationToken) -> DbResult<u64>` trên trait `DbSession` (mặc định có thể delegate hoặc yêu cầu 6 SQL driver implement chung helper với `execute_transaction` để tránh trùng code).
  - Trong vòng lặp thực thi của mỗi driver:
    - Sau khi thực thi câu thứ `idx` và nhận `actual = rows_affected`:
    - Nếu `let Some(expected) = stmt.expected_rows` và `actual != expected`:
      - Gọi `ROLLBACK` (hoặc `rollback_to_savepoint("PLC_BATCH")` với Oracle để giữ nguyên manual transaction của user!).
      - Trả về `Err(DbError::AffectedRowsMismatch { statement_index: idx as u32, expected, actual, sql_preview })`.
  - Cập nhật `commit_changeset` trong `src-tauri/src/commands/data_edit.rs:42-55`:
    - Khi `identity_mode` là `AllColumns | HiddenRowId | VirtualKey` và `!changeset.allow_multi_row`: gắn `expected_rows: Some(1)` cho mọi câu `UPDATE`/`DELETE`, `None` cho `INSERT`.
    - Khi `identity_mode == PrimaryKey | UniqueKey`: vẫn nên gắn `expected_rows: Some(1)` nếu muốn phát hiện stale row (`actual == 0`), hoặc ít nhất kiểm tra `actual <= 1` để đảm bảo tính nhất quán.
- **Nghiệm thu:**
  - Test trên SQLite/Postgres/MySQL: chèn 2 dòng giống hệt nhau vào bảng không PK, thực hiện `UPDATE` 1 dòng → driver phải rollback, bảng vẫn giữ nguyên cả 2 dòng cũ, trả về `DbError::AffectedRowsMismatch { expected: 1, actual: 2 }`.
  - Test trên Oracle với manual transaction: transaction trước đó của user vẫn còn nguyên (chỉ rollback savepoint `PLC_BATCH`).

#### U2-04 · Bộ sinh `WHERE` an toàn cho `AllColumns` và `HiddenRowId` trong `plc-db-sql` ✅
- **Sửa:** `crates/plc-db-sql/src/generator.rs`, `crates/plc-db-sql/src/dialect.rs`.
- **Làm:**
  - Mở rộng `build_changeset_preview` (`generator.rs:357-442`) theo `changeset.identity_mode`:
    - `ReadOnly`: trả `Err(DbError::InvalidChangeset("Views and read-only objects cannot be edited inline."))`.
    - `PrimaryKey` / `UniqueKey` / `VirtualKey`: dùng `build_pk_where` như cũ (nếu rỗng thì chặn).
    - `HiddenRowId`:
      - Sinh mệnh đề cho cột hệ thống **không quote** (whitelist nghiêm ngặt chỉ chấp nhận `rowid`, `_rowid_`, `ctid`, `ROWID` để tuyệt đối chống SQL injection!):
        - SQLite / DuckDB: `rowid = 123` (kiểu số nguyên).
        - PostgreSQL: `ctid = '(0,5)'::tid` — **cộng thêm** điều kiện giá trị cũ của các cột đang bị sửa (nếu comparable) để chống trường hợp cực hiếm `ctid` bị `VACUUM` tái sử dụng.
        - Oracle: `ROWID = CHARTOROWID('AAAR3sAAEAAAACXAAA')`.
    - `AllColumns`:
      - Lọc các cột trong snapshot giá trị gốc bằng hàm `is_comparable_for_where(col_type: &str, val: &DbValue, dialect: SqlDialect) -> bool`:
        - **Luôn loại bỏ:** `DbValue::Truncated { .. }` (giá trị bị cắt ngắn chắc chắn gây trượt `WHERE`).
        - **Luôn loại bỏ:** `DbValue::Bytes { byte_len, .. }` nếu `byte_len > 1024` (hoặc mọi `BLOB`/`BYTEA`/`IMAGE`/`VARBINARY(MAX)` để tránh SQL khổng lồ).
        - **Loại theo dialect & data type (case-insensitive):**
          - PostgreSQL: `json` (không có toán tử `=`), `xml`, `point`/`line`/`polygon` (geometric types không có `=` chuẩn), `real`/`double precision`/`float4`/`float8`.
          - MSSQL: `text`, `ntext`, `image`, `xml`, `geography`, `geometry`, `float`, `real`.
          - Oracle: `clob`, `nclob`, `blob`, `bfile`, `long`, `long raw`, `xmltype`, `binary_float`, `binary_double`.
          - MySQL: `blob`, `tinyblob`, `mediumblob`, `longblob`, `json`, `float`, `double`.
          - SQLite / DuckDB: `blob`, `real`, `float`, `double`.
        - **Xử lý `NULL`:** luôn sinh `"col" IS NULL` (đã có sẵn trong `build_pk_where` dòng 454).
      - Nếu **sau khi lọc không còn cột nào** có thể đưa vào `WHERE` (ví dụ bảng chỉ gồm 1 cột `BLOB` hoặc 1 cột `TEXT` > 64 KiB bị truncate) → **chặn commit** với lỗi rõ ràng (`InvalidChangeset("No comparable columns available to safely identify this row")`).
      - Ghi `warnings` vào `ChangesetPreview` để hiển thị trên `SqlPreviewModal`:
        - Cảnh báo nếu có cột bị bỏ qua khỏi `WHERE` (ví dụ: *"Skipped 2 non-comparable/truncated column(s) from WHERE: payload, score"*).
        - Cảnh báo chế độ no-PK: *"Table has no Primary Key. Each UPDATE/DELETE must affect exactly 1 row or the transaction will roll back."*
      - **Lưu ý về `LIMIT 1` / `TOP (1)`:** Mặc định **không** thêm `LIMIT 1`/`TOP (1)` vì nó che giấu duplicate rows thay vì phát hiện và rollback. Chỉ cân nhắc thêm như tùy chọn tường minh (hoặc giữ cơ chế `rows_affected == 1` làm chuẩn thống nhất cho mọi dialect).
- **Nghiệm thu:** Bộ unit test đầy đủ trong `crates/plc-db-sql/src/generator.rs` cho cả 6 dialect: PK, Unique, `ctid`, `rowid`, `ROWID`, `AllColumns` (có `NULL`, `Truncated`, `json` PG, `float`, bảng toàn `BLOB` bị chặn, whitelist `hidden_rowid_expr` chống injection).

---

### 3.2. P1 — Tích hợp Drivers & Nâng cấp Frontend DataGrid / Changeset

#### U2-05 · Bậc 2: Phát hiện & chọn khóa `UniqueNotNull` ở cả 6 SQL driver ✅
- **Sửa:** `crates/plc-db-drivers/src/lib.rs` (thêm helper dùng chung `resolve_row_identity`), và kiểm tra dữ liệu `indexes` / `unique_constraints` trong `{postgres,mysql,sqlite,mssql,oracle,duckdb}.rs`.
- **Làm:**
  - Xác minh cả 6 driver điền đầy đủ `TableStructure.indexes` (gồm `is_unique` và danh sách `columns` đúng thứ tự) và/hoặc `unique_constraints`:
    - **SQLite** (`sqlite.rs:455-505`): kiểm tra `PRAGMA index_list` + `PRAGMA index_info` đã có `is_unique` chưa; lưu ý lọc bỏ partial unique index (`partial == 1` trong `index_list` không đảm bảo tính duy nhất toàn bảng!).
    - **Postgres** (`postgres.rs:748-749`): kiểm tra `pg_index` với `indisunique AND NOT indisprimary AND indpred IS NULL AND indisvalid` (không dùng partial index, không dùng expression index `0 = ANY(indkey)`!).
    - **MySQL** (`mysql.rs:554-558`): `NON_UNIQUE = 0` và `SUB_PART IS NULL` (không dùng prefix unique index!).
    - **MSSQL** (`mssql.rs:457`): bổ sung cột của unique index từ `sys.index_columns` + điều kiện `has_filter = 0`.
    - **Oracle** (`oracle.rs:1069-1102`): đã đọc constraint type `U` vào `uniques` — kiểm tra thêm unique index không phải constraint nếu cần.
    - **DuckDB** (`duckdb.rs:266-282`): đọc thêm `constraint_type = 'UNIQUE'` từ `duckdb_constraints()`.
  - Viết hàm dùng chung trong `crates/plc-db-drivers/src/lib.rs`:
    ```rust
    pub(crate) fn pick_unique_not_null_key(structure: &TableStructure) -> Option<Vec<String>>
    ```
    Chọn unique key thỏa mãn: không rỗng, mọi cột đều tồn tại trong `structure.columns` và có `nullable == false`; nếu có nhiều ứng viên, chọn khóa có ít cột nhất (ưu tiên kiểu nguyên / ngắn).
  - Trong `annotate_columns`: đánh dấu `col_meta.is_unique_key = true` cho các cột thuộc khóa này.
- **Nghiệm thu:** Bảng không có `PRIMARY KEY` nhưng có `UNIQUE (email)` với `email NOT NULL` → nhận `RowIdentityMode::UniqueKey`; nếu `email` nullable hoặc là partial unique index (`WHERE active = true`) → **không** nhận làm `UniqueKey`, rơi xuống Bậc 3 hoặc Bậc 4.

#### U2-06 · Bậc 3: Đọc cột `HiddenRowId` ẩn trong `query_table_page` (SQLite, Postgres, Oracle, DuckDB)
- **Sửa:** `crates/plc-db-sql/src/generator.rs` (`build_select_page_sql_with_keyset` & biến thể Oracle bind), `crates/plc-db-drivers/src/{postgres,sqlite,oracle,duckdb}.rs`, `crates/plc-db-drivers/src/lib.rs`.
- **Làm:**
  - Đặt hằng số tên alias ẩn thống nhất: `pub const HIDDEN_ROWID_ALIAS: &str = "__plc_rowid";`.
  - Trước khi sinh câu `SELECT` trong `query_table_page`, đọc `cached_table_structure` (đã cache 60s nên từ trang 2 trở đi tốn `0 RTT`!):
    - Nếu `structure.kind != TableKind::Table` → `RowIdentityMode::ReadOnly`, chạy `SELECT *` bình thường.
    - Nếu có PK → `RowIdentityMode::PrimaryKey`, chạy `SELECT *`.
    - Nếu `pick_unique_not_null_key(&structure)` có kết quả → `RowIdentityMode::UniqueKey`, chạy `SELECT *`.
    - Nếu không có PK/Unique và engine hỗ trợ hidden rowid:
      - **SQLite:** chỉ bật khi bảng không phải `WITHOUT ROWID` và không có cột nào tên trùng `rowid`/`_rowid_` bị ghi đè sai kiểu → `SELECT _rowid_ AS "__plc_rowid", * FROM ...` (trả về `DbValue::Int64`).
      - **Postgres:** `SELECT ctid::text AS "__plc_rowid", t.* FROM schema.table AS t ...` (trả về `DbValue::Text`). *Lưu ý:* khi có alias `t` hoặc qualified `schema.table.*`, đảm bảo `WHERE`/`ORDER BY` không bị lỗi ambiguous nếu có cột trùng tên — ưu tiên `SELECT ctid::text AS "__plc_rowid", * FROM schema.table` (Postgres hỗ trợ `SELECT ctid::text, * FROM ...` trực tiếp không cần alias!).
      - **Oracle:** `SELECT ROWIDTOCHAR(t.ROWID) AS "__plc_rowid", t.* FROM schema.table t ...` (Oracle bắt buộc table alias khi kết hợp cột lẻ với `.*`).
      - **DuckDB:** `SELECT rowid AS "__plc_rowid", * FROM ...`.
      - Đánh dấu `ColumnMeta { name: "__plc_rowid", is_hidden: true, .. }` trên `page.columns` và set `page.row_identity_mode = Some(RowIdentityMode::HiddenRowId)`.
      - *Fallback an toàn:* nếu câu `SELECT` kèm hidden rowid thất bại (ví dụ foreign table trong Postgres, virtual table FTS5/WITHOUT ROWID trong SQLite, IOT table trong Oracle) → tự động retry với `SELECT *` bình thường và hạ xuống `RowIdentityMode::AllColumns`.
    - Ngược lại (MySQL, MSSQL, hoặc fallback) → `RowIdentityMode::AllColumns`.
- **Nghiệm thu:**
  - Bảng không PK trên SQLite, Postgres, Oracle, DuckDB tự dùng `HiddenRowId`, cột `__plc_rowid` không hiện trên grid và không xuất hiện khi copy/export CSV/SQL.
  - Bảng `WITHOUT ROWID` trong SQLite hoặc foreign table trong Postgres tự fallback mượt sang `AllColumns`, không báo lỗi tải trang.

#### U2-07 · Tách Row Key trên UI khỏi `WHERE` Locator trong Frontend ✅
- **Bối cảnh:** Đây là thay đổi quan trọng nhất ở frontend để tránh bug đụng key khi 2 dòng trên lưới giống hệt nhau.
- **Sửa:** `src/stores/useChangesetStore.ts`, `src/components/DataGrid/DataGrid.tsx`, `src/views/TableDataTab.tsx`, `src/components/DataGrid/CellInspector.tsx`.
- **Làm:**
  - Trong `useChangesetStore.ts`:
    - Lưu thêm `identityMode: RowIdentityMode` và `hiddenRowIdExpr: string | null` trong `TabChangesetBucket`.
    - Thay vì tự tính `serializePk(pk)` bên trong store từ điều kiện `WHERE`, tách thành 2 tham số tường minh:
      - `rowKey: string` — khóa duy nhất trên trang UI:
        - `PrimaryKey` / `UniqueKey`: `serializePk(keyValues)` (giữ được edits ngay cả khi sort/filter nếu cần, hoặc nhất quán với hiện tại).
        - `HiddenRowId`: `rowid:${rawRowIdValue}` (duy nhất tuyệt đối trên từng dòng).
        - `AllColumns` / `VirtualKey`: `row:${existingIdx}` (vị trí dòng trong trang hiện tại — vì `TableDataTab` vốn đã gọi `guardUnsavedChanges` mỗi khi đổi trang, đổi sort, đổi filter hoặc refresh!).
      - `matchValues: Record<string, DbValue>` — bộ giá trị gốc gửi xuống Rust để tạo `WHERE`:
        - `PrimaryKey` / `UniqueKey` / `VirtualKey`: chỉ các cột khóa.
        - `HiddenRowId`: `{ [hiddenRowIdExpr]: hiddenValue }` (+ snapshot các cột gốc khác nếu là Postgres `ctid` để generator kèm vào `WHERE`).
        - `AllColumns`: snapshot giá trị gốc của **mọi cột visible không bị `Truncated`** tại thời điểm bắt đầu sửa/xóa dòng đó.
  - Trong `DataGrid.tsx`:
    - Lọc `visibleColumns = columns.filter((c) => !c.isHidden)` để hiển thị trên lưới, copy, resize, filter bar, còn `resolveRow` vẫn đọc được giá trị cột ẩn `isHidden` để lấy `hiddenRowId`.
    - Cho phép chỉnh sửa dòng hiện có (`startEditing`, `Set to NULL`, `Delete Row`, `CellInspector`) khi `identityMode !== "readOnly"` và `rowLocator` hợp lệ (không còn đòi hỏi riêng `primaryKeyColumns.length > 0`).
  - Trong `TableDataTab.tsx`:
    - Truyền `identityMode`, `identityColumns`, `hiddenRowIdExpr`, `columnTypes` vào `initTabChangeset` và `DataGrid`.
    - Keyset pagination (`U-11`, `TableDataTab.tsx:131-135`): giữ nguyên chỉ bật keyset cho `PrimaryKey` và `UniqueKey` (không bật keyset cho `AllColumns` hay `HiddenRowId`).
- **Nghiệm thu:**
  - Tạo bảng không PK có 2 dòng giống hệt nhau `(1, 'A')` và `(1, 'A')`: sửa ô ở dòng 1 chỉ highlight đúng dòng 1, dòng 2 không bị đổi màu hay đổi giá trị trên UI.
  - Copy / Export dữ liệu từ bảng dùng `HiddenRowId` không dính cột `__plc_rowid`.

#### U2-08 · Cập nhật UX: `ChangesetBar`, `SqlPreviewModal`, xử lý lỗi `AFFECTED_ROWS_MISMATCH` & `CellInspector` ✅
- **Sửa:** `src/components/DataGrid/ChangesetBar.tsx`, `src/components/Modals/SqlPreviewModal.tsx`, `src/views/TableDataTab.tsx`, `src/components/DataGrid/CellInspector.tsx`.
- **Làm:**
  - **Banner trạng thái rõ ràng trên `ChangesetBar.tsx`:**
    - `ReadOnly`: *"Read-only view — inline editing is disabled."*
    - `UniqueKey`: không cần banner chặn; khi có thay đổi hiện badge nhỏ `Unique Key` để minh bạch.
    - `HiddenRowId`: hiện thông tin nhẹ (hoặc tooltip) *"No Primary Key — identifying rows by system Row ID (`rowid`/`ctid`/`ROWID`)."*
    - `AllColumns`: hiện cảnh báo màu vàng (không chặn sửa!):
      *"No Primary Key — updates/deletes match all comparable columns and abort automatically if >1 row matches."*
  - **Cảnh báo trên `SqlPreviewModal.tsx`:**
    - Hiển thị danh sách `warnings` từ `ChangesetPreview` (cột bị skip do `Truncated` / `BLOB` / `float` / `json`, cảnh báo full-table scan trên bảng lớn).
  - **Xử lý khi `commit_changeset` trả về `AFFECTED_ROWS_MISMATCH`:**
    - `actual == 0`: Toast / dialog báo *"Row was modified or deleted by another session (0 rows affected). All changes were rolled back. Refresh data and retry."*
    - `actual > 1`: Hiện `DangerConfirmDialog` giải thích rõ *"Statement #N matched {actual} duplicate rows instead of 1, so the transaction was rolled back for safety."*
      - Lựa chọn mặc định (focus): **Cancel / Keep Editing**.
      - (Tùy chọn trên non-Prod hoặc sau khi xác nhận rõ) nút phụ **"Apply to all {actual} matching rows"** (gửi lại với `allowMultiRow: true`) — riêng connection môi trường **Prod** có thể khóa hoặc bắt gõ tên bảng trước khi cho phép `allowMultiRow`.
  - **`CellInspector.tsx`:**
    - `fetch_full_cell` (`driver.rs:154`): cho phép dùng `HiddenRowId` / `UniqueKey` / `AllColumns` locator để load full value cho cell bị truncate trên bảng không PK (giới hạn `LIMIT 1` khi chỉ `SELECT` đọc cell).
- **Nghiệm thu:** Người dùng nhìn ngay biết bảng đang sửa theo cơ chế nào; khi gặp duplicate row, giao dịch bị hủy an toàn và thông báo rõ ràng, không mất edits chưa lưu trên lưới (user vẫn có thể sửa lại hoặc revert).

---

### 3.3. P2 — Hoàn thiện, chẩn đoán & tùy chọn nâng cao

#### U2-09 · Virtual Primary Key theo phiên/tab (kiểu DBeaver)
- **Sửa:** `src/views/TableDataTab.tsx`, thêm popover nhỏ `VirtualKeyPicker.tsx` trên toolbar của `TableDataTab` (chỉ hiện khi bảng ở chế độ `AllColumns` hoặc `HiddenRowId`).
- **Làm:**
  - Cho phép user tick chọn 1 hoặc nhiều cột làm **Virtual Key** cho tab hiện tại (lưu in-memory theo `tab.id`, tùy chọn nhớ theo `(connectionId, schema, table)` trong SQLite local store).
  - Khi kích hoạt, `WHERE` chỉ dùng các cột đã chọn (gọn hơn, tận dụng được non-unique index nếu có) nhưng **vẫn giữ nguyên guard `expected_rows = Some(1)`** để không thể sửa nhầm nhiều dòng nếu user chọn nhầm cột không duy nhất.
- **Nghiệm thu:** User chọn cột `external_id` làm Virtual Key → SQL Preview chỉ có `WHERE "external_id" = ...`; nếu `external_id` bị trùng ở DB thì transaction vẫn rollback và báo `AFFECTED_ROWS_MISMATCH`.

#### U2-10 · Không nuốt lỗi đọc metadata trong `query_table_page` ✅
- **Sửa:** `crates/plc-db-drivers/src/{postgres,mysql,sqlite,mssql,oracle,duckdb}.rs`, `src/views/TableDataTab.tsx`.
- **Làm:**
  - Thay vì `if let Ok(structure) = ...` im lặng, đổi thành:
    ```rust
    match structure {
        Ok(s) => { ... }
        Err(err) => {
            tracing::warn!(table = %request.table, error = %err, "Failed to load table structure for grid annotations");
            page.metadata_warning = Some(format!("Could not read table constraints: {err}"));
            page.row_identity_mode = Some(RowIdentityMode::ReadOnly);
        }
    }
    ```
  - UI hiển thị banner cảnh báo chính xác nguyên nhân (ví dụ thiếu quyền đọc catalog) thay vì báo sai là *"This table has no Primary Key"*.
- **Nghiệm thu:** Khi cố tình thu hồi quyền đọc metadata hoặc mô phỏng lỗi structure lookup, log backend ghi `WARN` và UI hiển thị đúng thông điệp lỗi metadata.

#### U2-11 · Bộ test tự động (Unit + Integration + Testcontainers)
- **Sửa:** `crates/plc-db-sql/src/generator.rs` (unit tests), `tests/tests/sqlite_e2e.rs`, `tests/tests/containers_drivers.rs`, `crates/plc-db-drivers/src/duckdb.rs`.
- **Kịch bản bắt buộc phải phủ:**
  1. Bảng không PK nhưng có `UNIQUE NOT NULL` → nhận `UniqueKey`, `UPDATE`/`DELETE` thành công.
  2. Bảng có `UNIQUE` nullable hoặc partial unique index → không nhận `UniqueKey`.
  3. Bảng không PK trên SQLite, DuckDB, Postgres, Oracle → nhận `HiddenRowId`, `UPDATE`/`DELETE` chính xác 1 dòng ngay cả khi bảng có **2 dòng giống hệt nhau**!
  4. Bảng không PK trên MySQL, MSSQL, và SQLite `WITHOUT ROWID` → nhận `AllColumns`:
     - Sửa dòng duy nhất (gồm cả giá trị `NULL`, chuỗi đặc biệt, số âm) → thành công.
     - Sửa 1 trong 2 dòng giống hệt nhau → **rollback**, trả `AffectedRowsMismatch { expected: 1, actual: 2 }`, dữ liệu bảng không đổi.
     - Sửa dòng đã bị phiên khác đổi trước đó → **rollback**, trả `AffectedRowsMismatch { expected: 1, actual: 0 }`.
     - Sửa bảng có cột `Truncated` (>64 KiB) hoặc cột `json` (Postgres) / `float` → cột không so sánh được bị loại khỏi `WHERE`, `ChangesetPreview.warnings` ghi rõ.
     - Bảng chỉ toàn cột không so sánh được (ví dụ 1 cột `BLOB`) → bị chặn trước khi chạy SQL.
  5. View & Materialized View → `RowIdentityMode::ReadOnly`, không chạy `SELECT rowid`, không cho sửa inline.
  6. Connection Read-Only → vẫn chặn ở tầng Rust (`DbError::ReadOnly`) cho mọi `RowIdentityMode`.

---

## 4. Thứ tự thực hiện đề xuất

| Đợt | Hạng mục | Mục tiêu & lý do |
|---|---|---|
| **Đợt 1 — Nền tảng & An toàn (P0)** | `U2-01`, `U2-02`, `U2-03`, `U2-04` | Chốt loại object (`View` vs `Table`), hợp đồng dữ liệu Rust↔TS, cơ chế rollback khi `rows_affected != 1`, và generator `WHERE` an toàn. Chưa mở khóa UI cho đến khi lớp bảo vệ này xanh test. |
| **Đợt 2 — Drivers (Bậc 2 & Bậc 3)** | `U2-05`, `U2-06`, `U2-10` | Tự động mở khóa an toàn cho bảng có `UNIQUE NOT NULL` (mọi DB) và `rowid`/`ctid`/`ROWID` (SQLite, DuckDB, Postgres, Oracle), đồng thời chấm dứt việc nuốt lỗi metadata. |
| **Đợt 3 — Frontend & Bậc 4 (`AllColumns`)** | `U2-07`, `U2-08` | Tách UI row key khỏi `WHERE` locator, ẩn cột `__plc_rowid`, mở chỉnh sửa cho MySQL/MSSQL/no-PK tables với banner + modal xử lý `AFFECTED_ROWS_MISMATCH`. |
| **Đợt 4 — Nâng cao & Kiểm thử toàn diện** | `U2-09`, `U2-11` | Thêm Virtual Primary Key (kiểu DBeaver) và hoàn thiện testcontainers cho toàn bộ ma trận 6 SQL drivers. |

### Lệnh kiểm tra sau mỗi đợt

```sh
cargo fmt --check && cargo clippy --workspace -- -D warnings && cargo test --workspace
npm run typecheck && npm run build
```

---

## 5. Cập nhật cần đưa vào `PLAN.md` sau khi hoàn thành

- **Mục 1.1 (Data Grid — Inline Edit & Changeset):** Cập nhật mô tả từ *"khóa sửa khi bảng không có Primary Key"* thành *"hỗ trợ chỉnh sửa theo thang nhận diện dòng: Primary Key → Unique NOT NULL → System RowID (`rowid`/`ctid`/`ROWID`) → All Comparable Columns (kèm kiểm tra `rows_affected == 1` & tự động rollback trong transaction); khóa chỉnh sửa đối với View / Materialized View"*.
- **Mục 4.1 (Kiến trúc Rust Core):** Ghi chú thêm `execute_checked_transaction` trên `DbSession` và mã lỗi `AFFECTED_ROWS_MISMATCH`.
