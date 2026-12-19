# UPGRADE-2 — Hỗ trợ chỉnh sửa dữ liệu cho bảng không có Primary Key

> **Ngày lập:** 2026-12-18 · **Review & cập nhật:** 2026-12-18 (đối chiếu lại toàn bộ với mã nguồn, xem mục 6 "Nhật ký review")
> **Bối cảnh:** Hiện tại `plc-db-gui` khóa hoàn toàn `UPDATE` / `DELETE` inline trên mọi bảng không có `PRIMARY KEY` tường minh (`TableDataTab.tsx`, `DataGrid.tsx`, `plc-db-sql/src/generator.rs`). Điều này an toàn nhưng bất tiện với các bảng log, bảng staging/import, bảng legacy hoặc bảng chỉ có `UNIQUE` index — trong khi các công cụ như DataGrip, DBeaver, TablePlus đều cho phép sửa có kiểm soát.
> **Mục đích:** Lập kế hoạch triển khai cơ chế chỉnh sửa bảng không có Primary Key theo chuẩn an toàn (không bao giờ âm thầm sửa/xóa nhầm dòng — kể cả nhầm **đúng 1** dòng khác), áp dụng đồng bộ cho toàn bộ SQL drivers.

**Quy ước**
- `P0` = nền tảng kiến trúc & an toàn dữ liệu, bắt buộc xong trước khi mở khóa sửa trên UI. `P1` = triển khai đầy đủ trải nghiệm. `P2` = hoàn thiện & tính năng nâng cao.
- ✅ **Đã xác minh** = đã đối chiếu trực tiếp mã nguồn hiện tại của `plc-db-gui`.
- Đường dẫn tính từ gốc repo `plc-db-gui`.

**Nguyên tắc an toàn xuyên suốt**
1. **Mọi** `UPDATE`/`DELETE` từ grid chạy với guard `rows_affected == expected` (mặc định `1`), sai lệch → rollback toàn bộ batch.
2. Định danh bằng rowid vật lý **luôn kèm điều kiện giá trị gốc** (optimistic check) — rowid có thể bị tái sử dụng cho dòng khác, guard `== 1` không phát hiện được trường hợp đó.
3. Cột chỉ được đưa vào `WHERE` khi **đã chứng minh round-trip** (giá trị đọc ra → literal → so sánh `=` khớp lại chính nó). Mặc định **loại** (allowlist), không mặc định giữ (denylist).

---

## 1. Hiện trạng mã nguồn & các điểm nghẽn (✅ đã xác minh)

| # | Hiện trạng / Giới hạn | Vị trí |
|---|---|---|
| 1 | **Khóa cứng khi `primary_key_columns` rỗng.** Cả frontend lẫn Rust generator đều chỉ cho phép `UPDATE`/`DELETE` khi có `is_primary_key = true`. | `src/views/TableDataTab.tsx:166-167`, `src/components/DataGrid/DataGrid.tsx:497`, `crates/plc-db-sql/src/generator.rs:373-380` |
| 2 | **`TableStructure.kind` bị hardcode là `TableKind::Table`.** Trong `get_table_structure`, cả 6 SQL driver đều trả `TableKind::Table` kể cả khi object là View / Materialized View (chỉ `list_tables` / `build_schema_cache` phân biệt đúng). Nếu mở edit không kiểm tra loại object, View sẽ hiện như bảng sửa được và lỗi khi commit hoặc khi `SELECT rowid`. | `postgres.rs:1095`, `mysql.rs:637`, `sqlite.rs:509`, `mssql.rs:533`, `oracle.rs:1153`, `duckdb.rs:286` |
| 3 | **`execute_transaction` chưa có guard `expected_rows` cho từng câu lệnh.** Cả 6 SQL driver đã đọc `rows_affected` và rollback khi lỗi SQL, nhưng chưa rollback khi một câu `UPDATE`/`DELETE` tác động `0` hoặc `> 1` dòng. Hàm này có **~17 call site** (import, schema DDL, bulk import, tests) nên không thể đổi signature tùy tiện. | `crates/plc-db-core/src/driver.rs:101-106`, `src-tauri/src/commands/data_edit.rs:52-55`, `crates/plc-db-io/src/import.rs:435,511`, `src-tauri/src/commands/schema.rs:64,91,119` |
| 4 | **`useChangesetStore` dùng `serializePk(pk)` vừa làm UI row key vừa làm điều kiện `WHERE`.** Nếu fallback sang `AllColumns` trên bảng có 2 dòng giống hệt nhau, 2 dòng sẽ đụng cùng 1 key trong `updatesByPk` / `deletesByPk`. | `src/stores/useChangesetStore.ts:10-20, 65-68` |
| 5 | **Các cột `Truncated` (>64 KiB) và kiểu không so sánh bằng chưa được lọc khỏi `WHERE`.** `format_literal` biến `Truncated` thành chuỗi preview, `Json` thành `'…'::jsonb` (cột `json` Postgres sẽ lỗi `operator does not exist: json = jsonb`), `Float64` thành `f.to_string()` của giá trị đã widen từ `f32` (không bao giờ khớp cột `real`). | `crates/plc-db-core/src/value.rs:18-44`, `crates/plc-db-sql/src/dialect.rs:94-160`, `generator.rs:444-460` |
| 6 | **Lỗi `cached_table_structure` bị nuốt âm thầm trong `query_table_page`.** Khối `if let Ok(structure) = ...` khiến lỗi quyền đọc system catalog bị hiểu nhầm thành "bảng không có Primary Key". | `postgres.rs:1531`, `mysql.rs:874`, `sqlite.rs:820`, `mssql.rs:883`, `oracle.rs:1354`, `duckdb.rs:520` |
| 7 | **Metadata index chưa đủ để chọn Unique Key.** `IndexDef.columns` **luôn rỗng** ở Postgres (`postgres.rs:1072-1079`, `is_unique` đoán bằng `def.contains("UNIQUE INDEX")` → tính cả partial index), MSSQL (`mssql.rs:511-519`) và DuckDB (`indexes: vec![]`, `duckdb.rs:290`). SQLite không đọc cờ `partial` và **âm thầm bỏ cột biểu thức** (`index_info.name` = NULL bị `filter_map(Result::ok)` nuốt → unique index `(a, lower(b))` trông như unique trên `(a)`!) (`sqlite.rs:486-500`). MySQL không đọc `SUB_PART` và functional key part (`COLUMN_NAME` NULL) (`mysql.rs:553-558`). `unique_constraints` chỉ Oracle điền. | xem cột trái |
| 8 | **MySQL `affected_rows` đếm dòng *changed*, không phải *matched*.** Pool không bật `CLIENT_FOUND_ROWS`, nên `UPDATE … SET x = <giá trị hiện tại>` trả `0` → guard `== 1` sẽ rollback nhầm. | `mysql.rs:221` (`OptsBuilder`), `mysql.rs:811` |
| 9 | **MSSQL cộng dồn `res.total()`** — gồm cả các `DONEINPROC` do trigger phát ra (nếu trigger không `SET NOCOUNT ON`) → con số có thể lớn hơn số dòng của chính câu lệnh. | `mssql.rs:787-788` |
| 10 | **Postgres/MySQL chạy `SELECT` trang và `cached_table_structure` song song** (`join`). Bậc 3 cần biết structure *trước* khi sinh `SELECT` (có kèm `ctid` hay không). | `postgres.rs:1516-1531`, `mysql.rs:864-874` |
| 11 | **`fetch_full_cell` nhận `primary_key: &BTreeMap` và chỉ có ở Postgres/MySQL/SQLite/Oracle** (MSSQL, DuckDB trả `Unsupported`). `CellInspector` chỉ gọi khi có PK. | `driver.rs:154-164`, `CellInspector.tsx:53-58` |
| 12 | **`ErrorPayload` không có trường có cấu trúc** (chỉ `code/message/line/col/detail: String`) → frontend không đọc được `expected/actual/statement` của lỗi mismatch nếu không thêm chỗ chứa. | `crates/plc-db-core/src/error.rs:82-90` |
| 13 | **Oracle đã có savepoint `PLC_BATCH`** trong `execute_transaction` (giữ nguyên pending work của manual transaction) → guard chỉ cần `rollback_to_savepoint("PLC_BATCH")`, không cần thiết kế mới. | `oracle.rs:1231-1262` |

---

## 2. Thiết kế kiến trúc — Thang nhận diện dòng (Row Identity Ladder)

Tên chế độ dưới đây **trùng với tên variant Rust** (`RowIdentityMode`, U2-02).

| Bậc | Chế độ (`RowIdentityMode`) | Điều kiện kích hoạt | `WHERE` sinh ra | Guard |
|---|---|---|---|---|
| **0** | `ReadOnly` | `TableKind::View` / `MaterializedView` / `SystemTable`, **hoặc** không đọc được structure (U2-10). | — (khóa sửa, thông báo *"Views are read-only"* / lỗi metadata, không nhầm với "No Primary Key"). | — |
| **1** | `PrimaryKey` | Có `PRIMARY KEY` tường minh. | Cột PK. | `== 1` (phát hiện dòng đã bị xóa/đổi PK ở phiên khác). |
| **2** | `UniqueKey` | Không PK, có unique constraint/index **toàn bảng** (không partial, không expression, không prefix) mà **mọi cột `NOT NULL`**; nhiều ứng viên → ít cột nhất. | Cột unique key. | `== 1` |
| **3** | `HiddenRowId` | Không bậc 1–2, engine có rowid vật lý: SQLite (bảng có rowid), DuckDB `rowid`, Postgres `tableoid`+`ctid` (relkind `r`/`p`), Oracle `ROWID`. | rowid **AND** giá trị gốc của các cột comparable (optimistic check). | `== 1` |
| **4** | `AllColumns` | Không bậc 1–3 (MySQL, MSSQL, SQLite `WITHOUT ROWID`, Postgres foreign table, fallback). | Giá trị gốc của mọi cột comparable & không truncate. | `== 1` (hoặc `== N` khi gộp N dòng trùng hệt, xem U2-04). |
| **5** *(P2)* | `VirtualKey` | Người dùng chọn cột làm khóa tạm cho tab (kiểu DBeaver). | Cột đã chọn. | `== 1` |

**Vì sao Bậc 3 phải kèm optimistic check:** rowid không ổn định lâu dài — SQLite `VACUUM` **đánh số lại rowid** của bảng không có `INTEGER PRIMARY KEY` (đúng loại bảng ta nhắm tới), Postgres `VACUUM FULL`/`CLUSTER` hoặc slot được tái dùng sau `VACUUM`, Oracle `ALTER TABLE MOVE`/`SHRINK SPACE`/row movement, DuckDB sau delete + checkpoint. Khi rowid cũ trỏ sang **một dòng khác**, câu lệnh vẫn khớp đúng 1 dòng → guard `== 1` không cứu được. Thêm điều kiện giá trị gốc biến trường hợp này thành `0 rows` → rollback. Chi phí gần như bằng 0 vì DB định vị bằng rowid trước.

**Vì sao Postgres dùng `tableoid` + `ctid`:** trên bảng partitioned (relkind `p`) hoặc bảng có inheritance children, `ctid` **chỉ duy nhất trong từng partition** — cùng `(0,1)` xuất hiện ở nhiều partition. Ghép `tableoid` (rẻ, có sẵn) làm locator duy nhất.

### Ma trận hỗ trợ theo hệ CSDL

| Engine | Bậc 1 (PK) | Bậc 2 (Unique NOT NULL) | Bậc 3 (Hidden RowID) | Bậc 4 (All Columns + Guard) |
|---|---|---|---|---|
| **PostgreSQL** | ✅ | ✅ (cần sửa metadata, #7) | ✅ `tableoid::oid` + `ctid::text` (relkind `r`, `p`) | ✅ foreign table (`f`), fallback |
| **SQLite** | ✅ | ✅ (cần lọc partial/expression, #7) | ✅ `_rowid_`/`rowid`/`oid` (alias đầu tiên không bị cột thật che; trừ `WITHOUT ROWID`) | ✅ `WITHOUT ROWID` |
| **Oracle** | ✅ | ✅ (constraint `U` + unique index không phải function-based) | ✅ `ROWIDTOCHAR(t.ROWID)` | ✅ |
| **DuckDB** | ✅ | ✅ (cần đọc `duckdb_constraints()` UNIQUE, #7) | ✅ `rowid` | ✅ |
| **MySQL / MariaDB** | ✅ | ✅ (lọc `SUB_PART`, functional, #7) | ❌ (InnoDB không expose rowid) | ✅ (chính; cần `CLIENT_FOUND_ROWS`, #8) |
| **MSSQL** | ✅ | ✅ (cần đọc cột + `has_filter`, #7) | ❌ (`%%physloc%%` không hỗ trợ chính thức) | ✅ (chính; cần đếm đúng per-statement, #9) |
| **MongoDB** | ✅ (`_id`) | — | — | Không áp dụng |
| **Redis** | — | — | — | Không áp dụng (`RedisView`) |

---

## 3. Backlog triển khai chi tiết

### 3.1. P0 — Nền tảng dữ liệu, loại bảng & bảo vệ Transaction (làm trước)

#### U2-01 · Xác định chính xác `TableKind` + khả năng rowid trong `get_table_structure` ✅
- **Vấn đề:** cả 6 SQL driver hardcode `kind: TableKind::Table` (#2); chưa có chỗ lưu "bảng có rowid không".
- **Sửa:** `crates/plc-db-core/src/schema.rs`, `crates/plc-db-drivers/src/{postgres,mysql,sqlite,mssql,oracle,duckdb}.rs`.
- **Làm:**
  - Thêm vào `TableStructure`: `#[serde(default)] pub hidden_row_id: Option<HiddenRowIdKind>` — enum `SqliteRowid { alias }`, `PgCtid`, `OracleRowid`, `DuckDbRowid`; `None` = không dùng được. Driver điền một lần, `query_table_page` / generator chỉ việc đọc.
  - **Postgres:** lấy `c.relkind` từ `pg_class` (gộp vào batch `try_join!` hiện có) → `pg_relkind_to_table_kind` (`postgres.rs:762`). `hidden_row_id = PgCtid` chỉ khi relkind ∈ {`r`, `p`}; `f` (foreign) → `None`.
  - **MySQL:** `TABLE_TYPE` từ `information_schema.TABLES` (`VIEW` → `View`, `SYSTEM VIEW` → `SystemTable`).
  - **SQLite:** `type` + `sql` từ `sqlite_master`: `view` → `View`; `WITHOUT ROWID` trong `sql` → `hidden_row_id = None`; ngược lại chọn alias đầu tiên trong `_rowid_`, `rowid`, `oid` **không trùng tên cột thật** (nếu cả 3 bị che → `None`).
  - **MSSQL:** `TABLE_TYPE` từ `INFORMATION_SCHEMA.TABLES` (gộp vào batch ở `mssql.rs:453`).
  - **Oracle:** `ALL_OBJECTS.OBJECT_TYPE` (`VIEW`, `MATERIALIZED VIEW`). MView có `ROWID` nhưng vẫn `ReadOnly` (trừ updatable MView — ngoài phạm vi).
  - **DuckDB:** `table_type` từ `information_schema.tables`.
- **Nghiệm thu:** test xác nhận `get_table_structure` trả `View` cho View, `Table` cho bảng thường trên 6 driver; SQLite `WITHOUT ROWID` → `hidden_row_id = None`; Postgres foreign/partitioned table → đúng `hidden_row_id`.

#### U2-02 · Mở rộng hợp đồng dữ liệu Rust↔TS ✅
- **Sửa:** `crates/plc-db-core/src/{changeset,query,error}.rs`, regen `src/lib/bindings.ts` (specta).
- **Làm:**
  - Enum `RowIdentityMode` (tên variant khớp mục 2):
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
  - `QueryResult` (`query.rs:19-31`):
    - `#[serde(default)] pub row_identity_mode: Option<RowIdentityMode>`
    - `#[serde(default)] pub row_identity_columns: Vec<String>` — cột PK / unique key / virtual key (rỗng với `HiddenRowId`, `AllColumns`).
    - `#[serde(default)] pub row_locators: Option<Vec<DbValue>>` — **mảng song song với `rows`** chứa rowid đã tách khỏi dữ liệu (U2-06). **Không** nhét cột ẩn `__plc_rowid` vào `columns`/`rows` → không phải sửa grid, copy, export, filter, resize, keyset… để lọc cột ẩn (bỏ `ColumnMeta.is_hidden` / `is_unique_key` của bản trước — `row_identity_columns` đã đủ).
    - `#[serde(default)] pub metadata_warning: Option<String>` — U2-10.
  - `TableChangeSet` (`changeset.rs:9-20`):
    - `#[serde(default)] pub identity_mode: RowIdentityMode`
    - `#[serde(default)] pub column_types: BTreeMap<String, String>` — **một lần cho cả changeset** (không lặp theo từng dòng), lấy từ `ColumnMeta.data_type`, để generator lọc cột comparable.
    - **Không** có `hidden_rowid_expr` từ frontend: generator suy ra biểu thức rowid từ `dialect` (whitelist cứng trong Rust) → triệt tiêu bề mặt injection thay vì phải validate chuỗi.
  - `RowUpdate` / `RowDelete`: giữ `primary_key` (đổi nghĩa thành "match values", giữ tên để tương thích ngược, doc comment ghi rõ), thêm:
    - `#[serde(default)] pub row_key: Option<String>` — UI row key (U2-07), được trả lại trong lỗi mismatch để UI highlight đúng dòng.
    - `#[serde(default)] pub row_locator: Option<DbValue>` — rowid (chế độ `HiddenRowId`).
    - `#[serde(default)] pub expected_rows: Option<u64>` — chỉ dùng khi user xác nhận "áp dụng cho N dòng trùng" (U2-08); mặc định `None` = `1`. Thay cho cờ toàn cục `allow_multi_row` của bản trước (cờ đó tắt guard cho **mọi** câu lệnh và không chặn được việc số dòng trùng thay đổi giữa 2 lần commit).
  - `DbError::AffectedRowsMismatch { statement_index: u32, row_key: Option<String>, expected: u64, actual: u64, sql_preview: String }` → `ErrorPayload { code: "AFFECTED_ROWS_MISMATCH", … }`. Vì `ErrorPayload` chỉ có chuỗi (#12), thêm `#[serde(default)] pub affected_rows: Option<AffectedRowsMismatchInfo>` (struct specta) thay vì nhồi JSON vào `detail`.
- **Nghiệm thu:** `cargo test -p plc-db-core` pass; `bindings.ts` regen, `npm run typecheck` sạch; JSON changeset cũ (không có trường mới) vẫn deserialize được.

#### U2-03 · `execute_checked_transaction` với guard `expected_rows` & auto-rollback ✅
- **Sửa:** `crates/plc-db-core/src/driver.rs`, `crates/plc-db-drivers/src/{postgres,mysql,sqlite,mssql,oracle,duckdb}.rs`, `src-tauri/src/commands/data_edit.rs`.
- **Làm:**
  - Struct trong `plc-db-core`:
    ```rust
    pub struct CheckedStatement {
        pub sql: String,
        /// `Some(n)`: rollback nếu rows_affected != n. `None`: không kiểm (INSERT, DDL, import).
        pub expected_rows: Option<u64>,
        /// Chuyển tiếp vào `AffectedRowsMismatch` để UI highlight dòng.
        pub row_key: Option<String>,
    }
    ```
  - **Đảo chiều để tránh trùng code & giữ 17 call site (#3):** mỗi SQL driver implement **duy nhất** `execute_checked_transaction(&self, &[CheckedStatement], CancellationToken) -> DbResult<u64>`; `execute_transaction(&[String])` trở thành **default method** trên trait, bọc mỗi câu thành `expected_rows: None` rồi gọi bản checked. Driver không hỗ trợ (Mongo/Redis) giữ `Unsupported`.
  - Trong vòng lặp của từng driver, sau câu thứ `idx`: nếu `expected_rows == Some(e)` và `actual != e` → rollback (Oracle: `rollback_to_savepoint("PLC_BATCH")`, đã có sẵn — #13) và trả `AffectedRowsMismatch`.
  - **Đếm đúng `actual` theo từng engine (điều kiện tiên quyết của guard):**
    - **MySQL:** bật `OptsBuilder::client_found_rows(true)` khi tạo pool (#8) để `affected_rows` = số dòng *matched* (giống mặc định JDBC/DBeaver). Hệ quả: `rows_affected` trong Query tab cũng đổi sang "matched" — ghi chú vào changelog.
    - **MSSQL:** không dùng `res.total()` (#9). Lấy số đếm của chính câu lệnh (ví dụ bọc `…; SELECT @@ROWCOUNT;`), **viết test có trigger không `NOCOUNT`** để chốt phương án.
    - **Postgres / SQLite / DuckDB / Oracle:** command tag / `changes()` / `rows_affected` không tính dòng do trigger → dùng trực tiếp. Lưu ý: trigger `BEFORE … RETURN NULL` (Postgres) làm `actual = 0` → rollback; thông báo lỗi cần gợi ý khả năng này.
  - Generator trả về kế hoạch có cấu trúc thay vì để `commit_changeset` suy lại từ chuỗi SQL: thêm `build_changeset_plan(&TableChangeSet, SqlDialect) -> DbResult<ChangesetPlan { statements: Vec<CheckedStatement>, warnings }>`; `build_changeset_preview` chỉ map sang chuỗi. `commit_changeset` gọi `execute_checked_transaction(&plan.statements, …)`.
  - **Áp guard cho mọi mode**, kể cả `PrimaryKey`/`UniqueKey` (`expected_rows = Some(1)` cho UPDATE/DELETE, `None` cho INSERT): phát hiện dòng đã bị phiên khác xóa thay vì báo "commit thành công, 0 dòng". Chỉ bật sau khi fix MySQL/MSSQL ở trên, nếu không sẽ rollback nhầm trên bảng có PK.
- **Nghiệm thu:**
  - SQLite/Postgres/MySQL: bảng không PK có 2 dòng giống hệt, `UPDATE` 1 dòng ở `AllColumns` → rollback, bảng nguyên vẹn, lỗi `{ expected: 1, actual: 2 }`.
  - MySQL: `UPDATE` đặt giá trị bằng giá trị hiện tại → **không** rollback.
  - MSSQL: bảng có trigger ghi audit → `UPDATE` 1 dòng không bị báo `actual = 2`.
  - Oracle manual-commit: lỗi mismatch chỉ rollback về `PLC_BATCH`, pending work trước đó còn nguyên.
  - Các call site cũ (import, DDL, bulk import) chạy không đổi hành vi.

#### U2-04 · Bộ sinh `WHERE` an toàn trong `plc-db-sql` ✅
- **Sửa:** `crates/plc-db-sql/src/generator.rs`, `crates/plc-db-sql/src/dialect.rs`.
- **Làm:** `build_changeset_plan` rẽ nhánh theo `identity_mode`:
  - `ReadOnly` → `InvalidChangeset("Views and read-only objects cannot be edited inline.")` nếu có update/delete.
  - `PrimaryKey` / `UniqueKey` / `VirtualKey` → `build_pk_where` như cũ (rỗng thì chặn).
  - `HiddenRowId` → biểu thức rowid **sinh từ dialect, không nhận từ client**, giá trị lấy từ `row_locator` và validate định dạng trước khi chèn literal:
    - SQLite / DuckDB: `<alias> = <int>` (chỉ chấp nhận `DbValue::Int64`).
    - Postgres: locator text `"<oid>:(<block>,<offset>)"` → `tableoid = <oid> AND ctid = '(<b>,<o>)'::tid` (regex chặt chẽ).
    - Oracle: `ROWID = CHARTOROWID('<base64 18 ký tự>')` (charset `[A-Za-z0-9+/]`).
    - **Cộng thêm** điều kiện giá trị gốc các cột comparable (cùng bộ lọc với `AllColumns`) — xem mục 2.
  - `AllColumns` → điều kiện theo giá trị gốc, lọc bằng `is_comparable_for_where(col_type, value, dialect)`:
    - **Luôn loại:** `DbValue::Truncated`, `DbValue::Bytes` > 1 KiB, `DbValue::Float64`, `DbValue::Array`, giá trị mà `column_types` không có thông tin.
    - **Allowlist theo dialect** (case-insensitive, bỏ phần `(n,m)`): số nguyên, `numeric/decimal`, `bool`, chuỗi không phải LOB (`char/varchar/nvarchar/text` Postgres-SQLite-DuckDB), `uuid`, `date`, enum (Postgres/MySQL), `bytea`/`varbinary` nhỏ, `jsonb` (Postgres — **không** `json`), và các kiểu thời gian **chỉ khi đã có test round-trip** cho dialect đó.
    - **Đã biết phải loại** (ghi chú để không lỡ cho vào allowlist): Postgres `json`, `xml`, geometric, `real/double precision`; MSSQL `text/ntext/image/xml/geography/geometry/float/real/sql_variant`, và `datetime/smalldatetime` cho tới khi xác nhận literal `%.f` 9 chữ số thập phân của driver (`mssql.rs:271`) không gây lỗi chuyển đổi; Oracle `clob/nclob/blob/bfile/long/long raw/xmltype/binary_float/binary_double`; MySQL `*blob/*text` dài, `json`, `float/double`, `geometry`; SQLite/DuckDB `blob`, `real/float/double`.
    - `NULL` → `"col" IS NULL` (đã có ở `build_pk_where`).
    - Lưu ý ngữ nghĩa so sánh: collation không phân biệt hoa thường / `PAD SPACE` (MySQL, MSSQL) có thể khớp **thêm** dòng → guard rollback (an toàn), thông báo cần gợi ý nguyên nhân.
  - Hết cột comparable → `InvalidChangeset("No comparable columns available to safely identify this row")`.
  - **Gộp dòng trùng hệt:** nếu N mục `RowDelete` (hoặc N `RowUpdate` có cùng `SET`) sinh ra **cùng một mệnh đề `WHERE`**, phát 1 câu lệnh với `expected_rows = N`. Xóa cả 2 bản sao trên lưới thì commit được; DB thực tế có 3 bản sao thì vẫn rollback (đúng).
  - `warnings` cho `SqlPreviewModal`: cột bị loại khỏi `WHERE` (*"Skipped 2 non-comparable/truncated column(s) from WHERE: payload, score"*), cảnh báo chế độ no-PK, cảnh báo full-scan mỗi câu lệnh khi `AllColumns` và số câu lệnh lớn.
  - **Không** thêm `LIMIT 1` / `TOP (1)` mặc định (che giấu duplicate thay vì phát hiện). Xem U2-09 cho tùy chọn tường minh.
- **Nghiệm thu:** unit test đủ 6 dialect: PK, Unique, `tableoid+ctid`, `rowid`, `ROWID`, `AllColumns` (có `NULL`, `Truncated`, `json` vs `jsonb` PG, `float`, bảng toàn `BLOB` bị chặn), locator sai định dạng bị từ chối (chống injection), gộp DELETE trùng hệt.

---

### 3.2. P1 — Tích hợp Drivers & Nâng cấp Frontend DataGrid / Changeset

#### U2-05 · Bậc 2: Phát hiện & chọn khóa `UniqueKey` ở cả 6 SQL driver ✅
- **Sửa:** `crates/plc-db-drivers/src/lib.rs` (helper chung), `crates/plc-db-drivers/src/{postgres,mysql,sqlite,mssql,oracle,duckdb}.rs`.
- **Làm — sửa metadata theo hiện trạng (#7):**
  - **Postgres:** thay đoán chuỗi `def.contains("UNIQUE INDEX")` bằng query `pg_index`: `indisunique AND NOT indisprimary AND indpred IS NULL AND indisvalid AND indimmediate AND NOT (0 = ANY(indkey))`, lấy tên cột theo thứ tự `indkey`. Điền `IndexDef.columns` (hiện luôn rỗng).
  - **SQLite:** đọc cột `partial` (index 4) của `PRAGMA index_list`; dùng `PRAGMA index_xinfo` hoặc kiểm tra `cid = -2` để **loại index có cột biểu thức** thay vì nuốt lỗi bằng `filter_map(Result::ok)`.
  - **MySQL:** thêm `SUB_PART`, đọc `COLUMN_NAME` dạng `Option<String>` (functional key part = NULL); index có prefix/functional → không đủ điều kiện.
  - **MSSQL:** lấy cột từ `sys.index_columns` (`is_included_column = 0`, theo `key_ordinal`) + `has_filter = 0` + `is_disabled = 0`.
  - **Oracle:** constraint `U` đã có; với unique index thường, loại function-based index (cột ẩn `SYS_NC…`, `INDEX_TYPE LIKE 'FUNCTION-BASED%'`).
  - **DuckDB:** đọc `constraint_type = 'UNIQUE'` từ `duckdb_constraints()` vào `unique_constraints`.
- **Helper chung:** `pub(crate) fn pick_unique_not_null_key(structure: &TableStructure) -> Option<Vec<String>>` — xét cả `unique_constraints` và `indexes` (`is_unique && !is_primary && !columns.is_empty()`), mọi cột tồn tại và `nullable == false`; nhiều ứng viên → ít cột nhất, hòa thì theo tên (ổn định).
- **Nghiệm thu:** bảng không PK có `UNIQUE (email)`, `email NOT NULL` → `UniqueKey`; `email` nullable, partial unique index, expression index (`lower(email)`), MySQL prefix index → **không** nhận, rơi xuống Bậc 3/4.

#### U2-06 · Bậc 3: Đọc rowid trong `query_table_page` (SQLite, Postgres, Oracle, DuckDB)
- **Sửa:** `crates/plc-db-sql/src/generator.rs` (`build_select_page_sql_with_keyset`, `build_oracle_select_page_sql_bound`), `crates/plc-db-drivers/src/{postgres,sqlite,oracle,duckdb,mysql,mssql}.rs`, `crates/plc-db-drivers/src/lib.rs`.
- **Làm:**
  - Thêm helper `resolve_row_identity(&TableStructure) -> (RowIdentityMode, Vec<String>)` trong `lib.rs` theo đúng thứ tự mục 2; mọi driver gọi chung.
  - **Thứ tự gọi:** structure phải có *trước* khi sinh `SELECT`. Postgres/MySQL hiện chạy song song (#10): đổi thành `cached_table_structure` trước rồi mới `SELECT` — chỉ tốn thêm 1 RTT ở lần cache miss (TTL 60s), từ trang 2 trở đi 0 RTT. MySQL/MSSQL không có Bậc 3 nên có thể giữ song song.
  - Khi mode = `HiddenRowId`, chèn biểu thức rowid **ở cuối** danh sách cột, sau khi fetch thì `pop()` từng row (O(1)) vào `page.row_locators`:
    - SQLite: `SELECT *, <alias> FROM …` (`DbValue::Int64`).
    - Postgres: `SELECT *, tableoid::oid::text || ':' || ctid::text FROM …` (một giá trị text duy nhất).
    - Oracle: `SELECT t.*, ROWIDTOCHAR(t.ROWID) FROM schema.table t …` (Oracle bắt buộc alias khi kết hợp `.*` với cột khác) — sửa cả nhánh bind.
    - DuckDB: `SELECT *, rowid FROM …`.
    - Đặt rowid ở cuối và tách theo vị trí ⇒ không đụng tên cột của user, không cần alias đặc biệt.
  - **Fallback:** nếu `SELECT` kèm rowid lỗi ở dạng "cột/hàm không tồn tại" (không phải timeout/cancel/mất kết nối), retry `SELECT *` thường và hạ xuống `AllColumns`; ghi `tracing::warn!`.
- **Nghiệm thu:**
  - Bảng không PK trên SQLite, Postgres (kể cả partitioned), Oracle, DuckDB → `HiddenRowId`; `columns`/`rows` không chứa rowid; copy/export không bị ảnh hưởng.
  - SQLite `WITHOUT ROWID`, Postgres foreign table → `AllColumns` mà không báo lỗi tải trang.
  - Thời gian tải trang 2+ không đổi so với trước (đo trên Postgres).

#### U2-07 · Tách Row Key trên UI khỏi `WHERE` locator ở Frontend ✅
- **Bối cảnh:** thay đổi quan trọng nhất ở frontend để tránh đụng key khi 2 dòng trên lưới giống hệt nhau (#4).
- **Sửa:** `src/stores/useChangesetStore.ts`, `src/components/DataGrid/DataGrid.tsx`, `src/views/TableDataTab.tsx`, `src/components/DataGrid/CellInspector.tsx`.
- **Làm:**
  - `useChangesetStore.ts`:
    - `TabChangesetBucket` lưu thêm `identityMode`, `identityColumns`, `columnTypes`.
    - Đổi `updatesByPk`/`deletesByPk` thành `updatesByRow`/`deletesByRow`, key là `rowKey` do caller truyền vào:
      - `PrimaryKey` / `UniqueKey`: `serializePk(keyValues)` (như hiện tại).
      - `HiddenRowId`: `rid:${row_locators[i]}`.
      - `AllColumns` / `VirtualKey`: `row:${existingIdx}` — an toàn vì `TableDataTab` đã `guardUnsavedChanges` khi đổi trang/sort/filter/refresh.
    - Mỗi entry lưu `matchValues` **chụp tại lần sửa đầu tiên** của dòng đó: cột khóa (PK/Unique/Virtual), hoặc mọi cột không `Truncated` (`AllColumns`, `HiddenRowId` — Rust sẽ lọc tiếp theo `columnTypes`), cộng `rowLocator` nếu có.
    - `toTableChangeSet` gửi `identityMode`, `columnTypes`, `rowKey`, `rowLocator` xuống Rust.
  - `DataGrid.tsx`: cho phép sửa dòng hiện có (`beginEditCell`, `Set to NULL`, `Delete Row`, `CellInspector`) khi `identityMode !== "readOnly"` và có locator hợp lệ cho mode đó (thay điều kiện `model.pk` ở `DataGrid.tsx:497`). Không cần lọc cột ẩn vì rowid không nằm trong `columns` (U2-02).
  - `TableDataTab.tsx`: đọc `res.rowIdentityMode`/`rowIdentityColumns`/`rowLocators` thay vì `detectedPkCols` (`TableDataTab.tsx:166-167`); keyset pagination (`TableDataTab.tsx:131-135`) mở rộng cho `UniqueKey` (cột NOT NULL nên an toàn), không bật cho `HiddenRowId`/`AllColumns`.
  - **Sau commit thành công luôn reload trang** (bắt buộc với `HiddenRowId`: Postgres `UPDATE` tạo tuple mới → `ctid` đổi).
- **Nghiệm thu:**
  - Bảng không PK có 2 dòng `(1, 'A')`, `(1, 'A')`: sửa ô dòng 1 chỉ highlight dòng 1.
  - Undo (Mod+Z) vẫn hoạt động với key mới.

#### U2-08 · UX: `ChangesetBar`, `SqlPreviewModal`, xử lý `AFFECTED_ROWS_MISMATCH` & `CellInspector` ✅
- **Sửa:** `src/components/DataGrid/ChangesetBar.tsx`, `src/components/Modals/SqlPreviewModal.tsx`, `src/views/TableDataTab.tsx`, `src/components/DataGrid/CellInspector.tsx`, `crates/plc-db-core/src/driver.rs`, các driver có `fetch_full_cell`.
- **Làm:**
  - **Banner trên `ChangesetBar.tsx`:**
    - `ReadOnly`: *"Read-only view — inline editing is disabled."* (hoặc `metadataWarning` nếu do lỗi metadata).
    - `UniqueKey`: badge nhỏ `Unique Key` khi có thay đổi.
    - `HiddenRowId`: tooltip *"No Primary Key — rows identified by system row ID plus original values."*
    - `AllColumns`: cảnh báo vàng (không chặn): *"No Primary Key — updates/deletes match all comparable columns and roll back automatically unless exactly 1 row matches."*
  - **`SqlPreviewModal.tsx`:** hiển thị `warnings`.
  - **Lỗi `AFFECTED_ROWS_MISMATCH`** (đọc `error.affectedRows`, highlight dòng theo `rowKey`, **giữ nguyên edits**):
    - `actual == 0`: *"Row was modified or deleted by another session (0 rows affected). All changes were rolled back. Refresh data and retry."*
    - `actual > 1`: `DangerConfirmDialog` — *"Statement #N matched {actual} rows instead of 1, so the transaction was rolled back for safety."* Mặc định focus **Cancel / Keep Editing**. Nút phụ **"Apply to all {actual} matching rows"** chỉ set `expectedRows = actual` **cho đúng dòng đó** rồi commit lại (nếu số dòng khớp đã đổi, vẫn rollback). Connection môi trường Prod: bắt gõ tên bảng trước khi cho phép.
  - **`CellInspector` / `fetch_full_cell`** (#11): đổi tham số `primary_key: &BTreeMap` thành `locator: &RowLocator` (`Keys(BTreeMap)` | `HiddenRowId(DbValue)` | `MatchValues(BTreeMap)`), driver thêm điều kiện tương ứng và đọc tối đa 2 dòng — nhận ≠ 1 dòng thì báo lỗi thay vì hiện giá trị của dòng khác. MSSQL/DuckDB hiện chưa có `fetch_full_cell` → implement luôn hoặc ghi rõ ngoài phạm vi.
- **Nghiệm thu:** user thấy ngay cơ chế đang dùng; gặp duplicate/stale row thì transaction bị hủy an toàn, dòng lỗi được highlight, edits chưa lưu còn nguyên.

---

### 3.3. P2 — Hoàn thiện, chẩn đoán & tùy chọn nâng cao

#### U2-09 · Virtual Primary Key theo phiên/tab (kiểu DBeaver) & xử lý dòng trùng hệt
- **Sửa:** `src/views/TableDataTab.tsx`, popover `VirtualKeyPicker.tsx` trên toolbar (chỉ hiện khi mode là `AllColumns` hoặc `HiddenRowId`).
- **Làm:**
  - User tick 1+ cột làm **Virtual Key** cho tab (in-memory theo `tab.id`, tùy chọn nhớ theo `(connectionId, schema, table)` trong SQLite local store). `WHERE` chỉ dùng các cột đã chọn, **vẫn giữ guard `== 1`**.
  - *(Tùy chọn)* "Exact duplicate mode" cho MySQL/MSSQL/SQLite-`WITHOUT ROWID`: khi **không có cột nào bị loại** khỏi `WHERE` (các dòng trùng thực sự không phân biệt được), cho phép `DELETE … LIMIT 1` / `DELETE TOP (1)` với guard `== 1`. Chỉ bật khi user chọn tường minh.
- **Nghiệm thu:** chọn `external_id` làm Virtual Key → SQL Preview chỉ có `WHERE "external_id" = …`; nếu `external_id` trùng trong DB → rollback & `AFFECTED_ROWS_MISMATCH`.

#### U2-10 · Không nuốt lỗi đọc metadata trong `query_table_page` ✅
- **Sửa:** 6 SQL driver (vị trí ở #6), `src/views/TableDataTab.tsx`.
- **Làm:**
  ```rust
  match structure {
      Ok(s) => { /* annotate_columns + resolve_row_identity */ }
      Err(err) => {
          tracing::warn!(table = %request.table, error = %err, "Failed to load table structure for grid annotations");
          page.metadata_warning = Some(format!("Could not read table constraints: {err}"));
          page.row_identity_mode = Some(RowIdentityMode::ReadOnly);
      }
  }
  ```
  Vẫn trả dữ liệu trang (chỉ khóa sửa), UI hiển thị đúng nguyên nhân thay vì *"This table has no Primary Key"*.
- **Nghiệm thu:** thu hồi quyền đọc catalog / mô phỏng lỗi → log `WARN`, grid vẫn hiển thị dữ liệu, banner báo lỗi metadata.
- *Ghi chú:* hạng mục nhỏ, độc lập — có thể làm cùng Đợt 1.

#### U2-11 · Bộ test tự động (Unit + Integration + Testcontainers)
- **Sửa:** `crates/plc-db-sql/src/generator.rs` (unit), `tests/tests/sqlite_e2e.rs`, `tests/tests/containers_drivers.rs`, `crates/plc-db-drivers/src/duckdb.rs`.
- **Kịch bản bắt buộc:**
  1. Không PK, có `UNIQUE NOT NULL` → `UniqueKey`, `UPDATE`/`DELETE` thành công.
  2. `UNIQUE` nullable / partial / expression / prefix (MySQL) → không nhận `UniqueKey`.
  3. Không PK trên SQLite, DuckDB, Postgres (cả partitioned), Oracle → `HiddenRowId`, sửa đúng 1 dòng kể cả khi có 2 dòng giống hệt.
  4. **SQLite: đọc trang → `DELETE` 1 dòng khác + `VACUUM` (rowid bị đánh số lại) → sửa dòng cũ** ⇒ optimistic check cho `0 rows` → rollback, **không** sửa nhầm dòng khác.
  5. Không PK trên MySQL, MSSQL, SQLite `WITHOUT ROWID` → `AllColumns`:
     - Sửa dòng duy nhất (có `NULL`, chuỗi đặc biệt, số âm, `date`) → thành công.
     - Sửa 1 trong 2 dòng giống hệt → rollback, `{ expected: 1, actual: 2 }`, dữ liệu không đổi.
     - Xóa cả 2 dòng giống hệt → 1 câu `DELETE` với `expected_rows = 2`, thành công.
     - Dòng đã bị phiên khác đổi → rollback, `{ expected: 1, actual: 0 }`.
     - Cột `Truncated` / `json` (PG) / `float` → bị loại khỏi `WHERE`, `warnings` ghi rõ.
     - Bảng chỉ 1 cột `BLOB` → chặn trước khi chạy SQL.
  6. MySQL: `UPDATE` đặt lại đúng giá trị cũ trên bảng **có PK** → không rollback (`CLIENT_FOUND_ROWS`).
  7. MSSQL: bảng có trigger audit (không `NOCOUNT`) → guard không báo nhầm.
  8. View & Materialized View → `ReadOnly`, không chạy `SELECT rowid`, không cho sửa inline.
  9. Connection Read-Only → vẫn chặn ở tầng Rust (`DbError::ReadOnly`) cho mọi mode.
  10. Oracle manual-commit + mismatch → chỉ rollback `PLC_BATCH`.

---

## 4. Thứ tự thực hiện đề xuất

| Đợt | Hạng mục | Mục tiêu & lý do |
|---|---|---|
| **Đợt 1 — Nền tảng & An toàn (P0)** | `U2-01`, `U2-02`, `U2-03`, `U2-04`, `U2-10` | Chốt loại object, hợp đồng Rust↔TS, guard `rows_affected` (kèm fix đếm MySQL/MSSQL **trước** khi bật guard cho bảng có PK), generator `WHERE` an toàn, hết nuốt lỗi metadata. Chưa mở khóa UI cho bảng không PK cho tới khi lớp này xanh test. |
| **Đợt 2 — Drivers (Bậc 2 & Bậc 3)** | `U2-05`, `U2-06` | Sửa metadata unique index ở cả 6 driver, đọc rowid (`tableoid+ctid`/`rowid`/`ROWID`). |
| **Đợt 3 — Frontend & Bậc 4** | `U2-07`, `U2-08` | Tách UI row key khỏi locator, mở chỉnh sửa cho mọi mode với banner + xử lý `AFFECTED_ROWS_MISMATCH`. |
| **Đợt 4 — Nâng cao & Kiểm thử toàn diện** | `U2-09`, `U2-11` | Virtual Key, exact-duplicate mode, hoàn thiện testcontainers cho ma trận 6 SQL driver. |

### Lệnh kiểm tra sau mỗi đợt

```sh
cargo fmt --check && cargo clippy --workspace -- -D warnings && cargo test --workspace
npm run typecheck && npm run build
```

---

## 5. Cập nhật cần đưa vào `PLAN.md` (gốc repo) sau khi hoàn thành

- **Mục 1.1 (Data Grid — Inline Edit & Changeset):** đổi *"khóa sửa khi bảng không có Primary Key"* thành *"chỉnh sửa theo thang nhận diện dòng: Primary Key → Unique NOT NULL → System RowID (`rowid` / `tableoid+ctid` / `ROWID`, kèm optimistic check) → All Comparable Columns; mọi UPDATE/DELETE kiểm tra `rows_affected` và tự rollback; khóa chỉnh sửa với View / Materialized View"*.
- **Mục 4.1 (Kiến trúc Rust Core):** ghi chú `execute_checked_transaction` (driver implement, `execute_transaction` là default wrapper), `CheckedStatement`, mã lỗi `AFFECTED_ROWS_MISMATCH`, MySQL bật `CLIENT_FOUND_ROWS`.

---

## 6. Nhật ký review (2026-12-18)

Những thay đổi so với bản nháp đầu, kèm lý do:

| Thay đổi | Lý do |
|---|---|
| Bậc 3 luôn kèm giá trị gốc trong `WHERE` (mọi engine, không chỉ Postgres) | Rowid có thể trỏ sang **dòng khác** sau `VACUUM` (SQLite đánh số lại rowid của bảng không có `INTEGER PRIMARY KEY`), `MOVE`/`SHRINK` (Oracle)… — guard `== 1` không phát hiện được. |
| Postgres dùng `tableoid` + `ctid`; foreign table → `AllColumns` | `ctid` không duy nhất giữa các partition / bảng con kế thừa. |
| Rowid trả qua `QueryResult.row_locators` thay vì cột ẩn `__plc_rowid` | Không phải sửa grid/copy/export/filter để lọc cột ẩn; không đụng tên cột của user. |
| Bỏ `hidden_rowid_expr` từ client | Generator suy ra từ dialect → không còn chuỗi SQL từ client cần whitelist. |
| `allow_multi_row` (cờ toàn cục) → `expected_rows` theo từng dòng + `row_key` | Cờ toàn cục tắt guard cho cả batch; giá trị cụ thể vẫn phát hiện được thay đổi giữa 2 lần commit; `row_key` để UI highlight đúng dòng lỗi. |
| `execute_checked_transaction` làm bản chính, `execute_transaction` thành default wrapper | `execute_transaction` có ~17 call site; tránh nhân đôi vòng lặp transaction ở 6 driver. |
| Thêm fix MySQL `CLIENT_FOUND_ROWS` và cách đếm MSSQL | Nếu không, guard rollback nhầm (MySQL đặt lại cùng giá trị → `0`; MSSQL trigger → `> 1`). |
| Lọc cột `WHERE` theo allowlist + yêu cầu test round-trip | Phát hiện thêm: `Json` luôn format `::jsonb` (lỗi với cột `json`), `Float64` widen từ `f32`, MSSQL `datetime` format `%.f`. |
| Bổ sung hiện trạng metadata index (#7) vào U2-05 | Postgres/MSSQL/DuckDB không có cột index; SQLite nuốt cột biểu thức; MySQL thiếu `SUB_PART` — bản nháp chỉ ghi "kiểm tra". |
| Gộp DELETE/UPDATE trùng hệt thành 1 câu `expected_rows = N` | Cho phép xóa toàn bộ bản sao trên lưới mà không cần tắt guard. |
| Ghi rõ thứ tự gọi structure → `SELECT` (Postgres/MySQL đang song song) và bắt buộc reload sau commit | Bậc 3 cần structure trước khi sinh SQL; `ctid` đổi sau `UPDATE`. |
| `fetch_full_cell` nhận `RowLocator`; đọc tối đa 2 dòng | Không hiện nhầm giá trị dòng khác trên bảng không PK; MSSQL/DuckDB chưa implement. |
| Thống nhất tên mode (`ReadOnly`, `UniqueKey`) giữa mục 2 và code; U2-10 dời lên Đợt 1; sửa đường dẫn `PLAN.md` | Nhất quán; U2-10 nhỏ và độc lập. |

---

## 7. Trạng thái triển khai (2026-12-19)

Đã viết code cho toàn bộ U2-01 → U2-11 (Đợt 1–4). Phần TypeScript đã qua `npm run typecheck` và `npm run build`. **Phần Rust chưa được biên dịch hay chạy test:** máy phát triển không có Rust toolchain. Trước khi merge cần chạy:

```sh
cargo fmt --check && cargo clippy --workspace -- -D warnings && cargo test --workspace
cargo test -p plc-db-tests -- --ignored --test-threads=1   # testcontainers (PG, MySQL, MSSQL, Oracle)
```

Một số chỗ code khác với kế hoạch:
- `RowLocator` là struct `{ mode, matchValues, rowLocator, columnTypes }`, không phải enum, để dùng lại đúng bộ sinh `WHERE` của changeset. MSSQL và DuckDB đã có `fetch_full_cell`.
- `HiddenRowId` vẫn bắt buộc có ít nhất 1 cột comparable. Nếu không có cột nào thì chặn và gợi ý chọn Virtual Key.
- Kiểu thời gian (trừ `date`) và Oracle `DATE` chưa vào allowlist vì chưa có test round-trip.
- `IndexDef.isPartial` đánh dấu index partial / expression / prefix / disabled.
- Không tìm thấy object trong catalog thì coi là chỉ đọc (read-only).
- MSSQL sinh literal `N'…'`. MySQL lấy primary key từ index `PRIMARY`.
- Virtual Key chỉ lưu trong bộ nhớ theo tab. Chưa làm "Exact duplicate mode" (`LIMIT 1`); dòng trùng hệt được xử lý bằng cách gộp DELETE hoặc nút "Apply to all N matching rows".

