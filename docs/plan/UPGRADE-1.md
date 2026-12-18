# UPGRADE-1 — Nâng cấp UI/UX & Performance cho `plc-db-gui`

> **Ngày lập:** 2026-12-14
> **Nguồn:** Review mã nguồn DbGate (`/Users/mac/Downloads/Code/OpenSource/dbgate`, v7.3.7) theo 3 mảng (Frontend perf, Backend perf, UI/UX), đối chiếu với `PLAN.md` và code hiện tại của `plc-db-gui` (commit `106d1cd Init`).
> **Mục đích:** Danh sách việc cần làm cho phiên nâng cấp tiếp theo. Mỗi hạng mục có: mức ưu tiên, file cần sửa, việc cần làm, tiêu chí nghiệm thu.

**Quy ước**
- `P0` = lỗi kiến trúc/an toàn, phải làm trước khi thêm tính năng mới. `P1` = ảnh hưởng rõ đến trải nghiệm. `P2` = hoàn thiện.
- ✅ **Đã xác minh** = đã đọc code và thấy đúng. ❓ **Cần kiểm tra** = suy luận, cần xác nhận lại trước khi sửa.
- Đường dẫn `dbgate/...` tính từ `/Users/mac/Downloads/Code/OpenSource/dbgate`. Đường dẫn còn lại tính từ gốc repo `plc-db-gui`.

---

## 1. Tóm tắt hiện trạng `plc-db-gui`

Một số lỗi lớn của DbGate đã được tránh từ khâu thiết kế:
- Cancel query thật: Postgres có `CancelToken` (`crates/plc-db-drivers/src/postgres.rs:231-242`), MySQL dùng `KILL QUERY` (`mysql.rs:519`).
- Changeset được đánh chỉ mục theo PK (`src/stores/useChangesetStore.ts:9-10`, `updatesByPk`/`deletesByPk`). DbGate tìm tuyến tính, còn ở đây tra cứu O(1).
- Đã có bộ kiểm tra SQL nguy hiểm ở Rust (`check_sql_safety`, `src-tauri/src/commands/query.rs:278-291`) và đã có `DangerConfirmDialog`.
- Grid đã virtualize theo hàng (`src/components/DataGrid/DataGrid.tsx:243`).

Còn các lỗ hổng nghiêm trọng (✅ đã xác minh trong code):

| # | Vấn đề | Vị trí |
|---|---|---|
| 1 | **Postgres nạp toàn bộ kết quả vào RAM rồi mới cắt.** `client.query()` collect hết các dòng, decode hết, sau đó tầng command mới `truncate(max_rows)`. Chạy `SELECT * FROM bang_10_trieu_dong` có thể làm tràn RAM. | `crates/plc-db-drivers/src/postgres.rs:672-684`, `src-tauri/src/commands/query.rs:131-134` |
| 2 | **Phím tắt nguy hiểm, lặp lại lỗi của DbGate.** `Mod-Enter` chạy cả script, `Shift-Mod-Enter` mới chạy câu tại con trỏ. | `src/components/SqlEditor/SqlEditor.tsx:157-170, 186` |
| 3 | **Kiểm tra an toàn SQL chưa được nối vào UI.** `checkSqlSafety` chỉ được khai báo trong `bindings.ts`; `requestDangerConfirm` không có nơi nào gọi. Chạy `DELETE` không có `WHERE` trên Prod sẽ không có cảnh báo nào. | `src/lib/bindings.ts:613`, `src/stores/useUiStore.ts:35`, `src/views/QueryTab.tsx` |
| 4 | **`COUNT(*)` chạy lại mỗi lần đổi trang.** `includeTotalCount: true` được gửi ở mọi lần tải trang, và count không có timeout. Với bảng lớn, mỗi lần bấm "trang sau" là một lần quét toàn bảng. | `src/views/TableDataTab.tsx:79`, `postgres.rs:787-797` |
| 5 | **Một connection dùng cho mọi việc.** Metadata, schema cache, grid và query của người dùng đi chung một `DbSession`. Một query dài sẽ làm treo cả cây đối tượng lẫn autocomplete. | `src-tauri/src/state.rs:11-16` |
| 6 | **Object Tree không virtualize.** Cây `map` toàn bộ bảng của mỗi schema; 10k bảng sẽ sinh ra 10k node React. | `src/components/ObjectTree/ObjectTree.tsx:310-349` |
| 7 | **Grid dùng `getCoreRowModel()` của TanStack Table trên toàn bộ dữ liệu,** chưa virtualize cột, và vùng chọn chỉ có một ô (`selectedCell`). | `DataGrid.tsx:71, 235-247` |

---

## 2. Backlog nâng cấp

### 2.1. P0 — Kiến trúc dữ liệu & an toàn (làm trước)

#### U-01 · Giới hạn số dòng ngay tại driver (streaming), không collect toàn bộ ✅
- **Sửa:** `crates/plc-db-drivers/src/{postgres,mysql,sqlite,mssql,duckdb}.rs` (`execute_statement`), `crates/plc-db-core/src/driver.rs` (signature), `src-tauri/src/commands/query.rs:125-134`.
- **Làm:**
  - Truyền `max_rows` xuống driver: `execute_statement(sql, cancel, limits: FetchLimits { max_rows })`.
  - Postgres: thay `client.query()` bằng `client.query_raw()` (là một `RowStream`), đọc tối đa `max_rows + 1` dòng để biết `has_more`, rồi drop stream. Nếu còn dòng thì gửi cancel để server ngừng gửi.
  - MySQL: `query_iter` đọc tới đủ giới hạn thì dừng (kiểm tra cách driver đang dùng ở `mysql.rs:525`).
  - SQLite: gọi `step()` theo giới hạn, không `collect` hết. Mỗi N dòng kiểm tra `cancel`.
  - MSSQL (`tiberius`): dùng `QueryStream`, giới hạn tương tự.
  - Bỏ đoạn `truncate` ở tầng command; dùng `has_more` từ driver.
- **Nghiệm thu:** `SELECT *` trên bảng 10 triệu dòng trả về 5000 dòng đầu trong dưới 1 giây; RSS tăng dưới 50MB; `has_more = true`. Viết integration test với testcontainers.

#### U-02 · Giữ kết quả ở Rust, frontend lấy theo cửa sổ ("Result Store")
- **Bối cảnh:** DbGate ghi kết quả ra file JSONL để UI không phải giữ hết trong RAM; đây là ý tưởng tốt. Nhưng cách đọc lại của họ rất chậm: một lock toàn cục và đọc lại từ dòng 0 (xem mục 3). Kết quả query tùy ý không thể "chạy lại với OFFSET" như dữ liệu bảng, nên cần một bộ đệm.
- **Làm:**
  - Thêm `crates/plc-db-core` (hoặc module mới) `ResultStore`: `result_id -> ResultBuffer { columns, rows: Vec<Row> (giới hạn RAM), spill: Option<TempFile + Vec<u64> offset index> }`.
  - Thêm các command: `get_result_rows(result_id, offset, limit)`, `fetch_more(result_id, n)` (đọc tiếp từ stream còn mở, hoặc chạy lại có giới hạn mới), `release_result(result_id)` khi đóng tab hoặc chạy lại query.
  - **Mỗi buffer một lock riêng**, tuyệt đối không dùng lock toàn cục.
  - Frontend chỉ giữ các trang đang hiển thị cộng một ít overscan, cache trang theo LRU (ví dụ 20 trang × 500 dòng).
- **Nghiệm thu:** Cuộn mượt qua 1 triệu dòng kết quả; RAM của WebView ổn định (dưới 300MB); đóng tab thì RAM phía Rust được trả lại.

#### U-03 · Nối kiểm tra SQL nguy hiểm vào luồng chạy query ✅
- **Sửa:** `src/views/QueryTab.tsx` (trước khi gọi `executeScript`), `src/stores/useUiStore.ts`, `src/components/Modals/DangerConfirmDialog.tsx`.
- **Làm:**
  - Trước khi chạy, gọi `api.checkSqlSafety(sessionId, sql)`. Nếu có cảnh báo (`DELETE`/`UPDATE` không có `WHERE`, `DROP`, `TRUNCATE`, `ALTER ... DROP`) thì gọi `requestDangerConfirm(...)`.
  - Mức độ phụ thuộc môi trường:
    - **Prod:** luôn hỏi; với `DROP`/`TRUNCATE` bắt gõ lại tên object.
    - **Staging:** hỏi.
    - **Dev:** chỉ hỏi với `DELETE`/`UPDATE` không có `WHERE`.
  - Connection ở chế độ Read-Only: chặn ngay ở Rust, không phụ thuộc UI. Kiểm tra lại `execute_script` và `commit_changeset` có tôn trọng read-only không. ❓
- **Nghiệm thu:** E2E/unit test: chạy `DELETE FROM t` trên connection Prod phải hiện dialog; bấm Cancel thì không có câu lệnh nào chạy.

#### U-04 · Đổi phím tắt chạy query ✅
- **Sửa:** `src/components/SqlEditor/SqlEditor.tsx:157-186`, `src/lib/shortcuts.ts`, Command Palette.
- **Làm:**
  - `Mod-Enter` = chạy **vùng đang bôi đen**, nếu không bôi đen thì chạy **câu lệnh tại con trỏ** (dùng splitter của `plc-db-sql`).
  - `Shift-Mod-Enter` = chạy **toàn bộ script**.
  - Highlight thoáng qua câu lệnh sắp chạy (khoảng 300ms) để người dùng thấy rõ phạm vi.
  - Không bao giờ âm thầm chuyển sang chạy cả script khi không xác định được câu lệnh: hiển thị gợi ý thay vào đó. Đây chính là lỗi của DbGate ở `dbgate/packages/web/src/query/AceEditor.svelte:219-229`.
  - Cập nhật placeholder ở dòng 186.
- **Nghiệm thu:** Với script 3 câu lệnh, con trỏ ở câu thứ 2, bấm `Mod-Enter` chỉ chạy câu 2.

#### U-05 · Hai session cho mỗi connection: `user` và `meta` ✅
- **Sửa:** `src-tauri/src/state.rs` (`ActiveSessionEntry`), `src-tauri/src/commands/{metadata,schema}.rs`, `connections.rs` (lúc mở connection).
- **Làm:**
  - `ActiveSessionEntry { user_session, meta_session (lazy), ... }`.
  - Mọi lệnh `list_*`, `get_table_structure`, `build_schema_cache`, `get_ddl` dùng `meta_session`. `execute_script` và `query_table_page` dùng `user_session`.
  - SQLite: có thể dùng chung (file local), nhưng chạy qua `spawn_blocking` riêng.
- **Nghiệm thu:** Đang chạy `SELECT pg_sleep(30)` mà vẫn mở/lọc được Object Tree và autocomplete vẫn hoạt động.

#### U-06 · Thiết kế vùng chọn dạng range cho DataGrid (chốt trước khi mở rộng grid) ✅
- **Bối cảnh:** Đây là lỗi hiệu năng số 1 của DbGate. Họ lưu từng ô thành một `[row,col]` (`dbgate/packages/web/src/datagrid/selection.ts:40-57`), nên Ctrl+Shift+End trên 100k×50 tạo ra khoảng 5 triệu mảng và mọi phép kiểm tra đều quét tuyến tính.
- **Sửa:** `src/components/DataGrid/DataGrid.tsx:71` (hiện tại `selectedCell` chỉ một ô); tách ra `src/components/DataGrid/selection.ts`.
- **Làm:**
  - `type Selection = { ranges: CellRange[]; anchor: Cell; focus: Cell }`, với `CellRange = { r1, c1, r2, c2 }`. Có các dạng đặc biệt: cả cột, cả dòng, tất cả.
  - `isSelected(r, c)` là O(số range). Chỉ khi copy mới mở rộng thành từng ô, và việc copy lớn làm ở Rust (`copy_result_range(result_id, ranges, format)`) thay vì ở JS.
  - Kéo chuột chỉ cập nhật state khi ô dưới con trỏ thay đổi.
  - Hỗ trợ bàn phím: Shift+mũi tên, Ctrl/Cmd+A, Ctrl/Cmd+Shift+End, Ctrl/Cmd+click để thêm range.
- **Nghiệm thu:** Chọn tất cả 100k×50 mất dưới 16ms; copy 100k dòng ra CSV mất dưới 1 giây và không làm đơ UI.

#### U-07 · Bỏ `COUNT(*)` mỗi trang; đếm có giới hạn ✅
- **Sửa:** `src/views/TableDataTab.tsx:79`, các driver `query_table_page`, `crates/plc-db-sql/src/generator.rs:57-58`.
- **Làm:**
  - Chỉ đếm ở lần tải đầu tiên và khi filter thay đổi; các lần chuyển trang thì tái dùng kết quả.
  - Dùng số ước lượng trước: Postgres `pg_class.reltuples`, MySQL `information_schema.TABLES.TABLE_ROWS`, MSSQL `sys.dm_db_partition_stats`. Hiển thị dạng "~1.2M rows".
  - Đếm chính xác chạy nền, có timeout (Postgres `SET LOCAL statement_timeout = '3s'`), hoặc qua nút "Count exactly".
- **Nghiệm thu:** Chuyển trang trên bảng 50 triệu dòng mất dưới 200ms.

### 2.2. P1 — Hiệu năng giao diện

#### U-08 · DataGrid: chỉ đưa dữ liệu cửa sổ vào grid, virtualize cột ✅
- **Sửa:** `src/components/DataGrid/DataGrid.tsx:235-247, 317`.
- **Làm:**
  - Không đưa toàn bộ dòng vào `getCoreRowModel()`, vì nó tạo object `Row` cho mọi dòng. Cách 1: tự render grid bằng `useVirtualizer` cho cả hàng lẫn cột, dữ liệu lấy từ page cache (U-02). Cách 2: chỉ dùng TanStack Table để quản lý cột (resize, thứ tự, sort header).
  - Virtualize cột khi có hơn khoảng 30 cột (`horizontal: true`), độ rộng cột lấy theo prefix-sum giống `dbgate/packages/web/src/datagrid/SeriesSizes.ts`.
  - Tự tính độ rộng cột bằng `canvas.measureText` trên 20 dòng đầu, memo theo bộ cột. Đây là cách DbGate làm tốt.
  - Ô: `React.memo` theo `(value, isSelected, isDirty)`; tránh tạo closure mới cho từng ô; dùng event delegation ở cấp container.
  - Cache giá trị JSON đã parse theo từng dòng bằng `WeakMap` nếu cần hiển thị.
- **Nghiệm thu:** 100k dòng × 80 cột cuộn ở 60fps (đo bằng Performance panel); số DOM node ở mức vài trăm đến 2k, không tăng theo số dòng.

#### U-09 · Virtualize Object Tree, debounce bộ lọc ✅
- **Sửa:** `src/components/ObjectTree/ObjectTree.tsx:181-349`.
- **Làm:**
  - Làm phẳng cây thành `FlatNode[]` (`depth`, `id`, `kind`, `expanded`), render bằng `useVirtualizer` với chiều cao dòng cố định.
  - Trạng thái chọn/ghim tính một lần ở cấp cha (`Set`); không để từng node subscribe store. DbGate để mỗi node subscribe, nên bấm một bảng là đánh thức 10k component.
  - Debounce ô lọc khoảng 120-150ms; tạo sẵn `nameLower` khi tải schema; fuzzy match chạy trên mảng chuỗi, không trên component.
- **Nghiệm thu:** Schema có 10k bảng: mở schema dưới 100ms; mỗi lần gõ phím trong ô lọc dưới 16ms.

#### U-10 · Schema cache tăng dần & autocomplete được cache ❓
- **Sửa:** `crates/plc-db-core/src/schema.rs` (`SchemaCache`), các `build_schema_cache`, `src/stores/useSchemaStore.ts`, extension autocomplete trong `SqlEditor.tsx`.
- **Làm:**
  - `SchemaCache` có `version` và đánh chỉ mục `HashMap<(schema, table), TableMeta>`.
  - Refresh tăng dần: so sánh snapshot nhẹ từ system catalog (Postgres: `pg_class.oid` + `relfilenode`, hoặc hash định nghĩa cột) và chỉ tải lại object thay đổi. DbGate làm việc này ở `dbgate/plugins/dbgate-plugin-postgres/src/backend/sql/tableModifications.js`.
  - Frontend: giữ nguyên object của bảng không đổi (structural sharing) để tránh re-render.
  - Autocomplete: tạo danh sách completion **một lần cho mỗi `version`**, dùng `Set` tên đã viết hoa; chỉ phân tích **câu lệnh hiện tại**, không phải cả document. DbGate quét toàn văn bản × toàn bộ tên bảng sau mỗi ký tự gõ.
- **Nghiệm thu:** Autocomplete trên DB có 10k bảng phản hồi dưới 30ms mỗi lần gõ.

#### U-11 · Phân trang keyset cho bảng có PK ❓
- **Sửa:** `crates/plc-db-sql/src/generator.rs:15-42`.
- **Làm:** Khi sort theo PK hoặc cột có index unique, dùng `WHERE (pk) > (:last) ORDER BY pk LIMIT n` thay cho `OFFSET`. Nhảy tới trang xa thì vẫn dùng OFFSET (chấp nhận chậm). Giữ OFFSET làm phương án dự phòng.
- **Nghiệm thu:** Trang 10.000 của bảng 50 triệu dòng tải dưới 200ms khi sort theo PK.

#### U-12 · Định dạng payload IPC ❓ (đo trước rồi mới làm)
- **Làm:** Đo thời gian serialize và deserialize 5000 dòng × 30 cột qua `invoke`. Nếu quá 50ms thì chuyển sang payload dạng cột (`columns: Vec<ColumnData>`), hoặc gửi các dòng dưới dạng `tauri::ipc::Response` raw bytes (MessagePack). Giữ `DbValue` tagged chỉ cho các kiểu cần chính xác (i64 lớn, Decimal, Bytes).

#### U-13 · Lazy-load view nặng, tối ưu khởi động ❓
- **Sửa:** `src/App.tsx`, `src/components/Layout/AppShell.tsx`.
- **Làm:** `React.lazy` cho `ImportExportModal`, `MongoView`, `RedisView`, `StructureTab`, `ConnectionModal`; nạp ngôn ngữ CodeMirror theo dialect khi cần. Chạy `vite build` và xem kích thước chunk (`rollup-plugin-visualizer`). DbGate build một file IIFE duy nhất, nạp sẵn khoảng 57 mode Ace.
- **Nghiệm thu:** Chunk ban đầu dưới 400KB gzip; cold start dưới 800ms (theo PLAN.md).

#### U-14 · Lưu trạng thái workspace có debounce ❓
- **Làm:** Khi thêm chức năng lưu tab/workspace hoặc nháp SQL, ghi với debounce (khoảng 1-5 giây) hoặc lúc `requestIdleCallback`, không ghi mỗi lần thay đổi. DbGate ghi `localStorage` mỗi mousemove khi kéo splitter (`dbgate/packages/web/src/stores.ts:73-88`). Lưu ý: zustand selector nào trả về object mới cần `shallow` để tránh re-render.

### 2.3. P1 — UI/UX & an toàn thao tác

#### U-20 · Thiết kế lại hộp thoại xác nhận nguy hiểm
- **Sửa:** `src/components/Modals/DangerConfirmDialog.tsx`, `SqlPreviewModal.tsx`.
- **Làm:**
  - Tiêu đề theo đúng hành động ("Drop table `public.users`?", "Run 2 dangerous statements on **prod-db**?").
  - Hiển thị **tên và màu connection, tên database**; nút xác nhận màu đỏ (`variant="danger"`); focus mặc định đặt vào nút **Cancel**.
  - Trên Prod: `DROP`/`TRUNCATE` bắt gõ lại tên object.
  - Nếu có "Don't ask again": chỉ lưu khi bấm OK, chỉ cho connection đó, và không áp dụng cho Prod/Read-Only. DbGate lưu ngay khi tick checkbox và áp dụng cho mọi connection (`dbgate/packages/web/src/modals/ConfirmSqlModal.svelte:161-171`).
  - Phân biệt dialog "Save changes" (commit changeset) với dialog "Destructive action". DbGate dùng chung tiêu đề "Save changes" cho cả DROP.

#### U-21 · Hiển thị changeset rõ ràng
- **Sửa:** `src/components/DataGrid/ChangesetBar.tsx`, `DataGrid.tsx`.
- **Làm:**
  - Badge "**N thay đổi chưa lưu**" (sửa/thêm/xóa), kèm nút Preview SQL / Save (`Mod-S`) / Revert all; có Revert từng dòng.
  - Dấu chấm "chưa lưu" trên tab.
  - Chuyển trang, đổi filter hoặc đóng tab khi còn thay đổi chưa lưu thì hỏi lại.
  - Cảnh báo rõ khi bảng không có PK, đồng thời khóa chức năng sửa.

#### U-22 · Đóng tab chưa lưu: Save / Discard / Cancel
- **Làm:**
  - Dialog có đủ 3 lựa chọn, focus mặc định ở Save. Nhấn `Mod-W` lần nữa **không** được tính là xác nhận đóng; DbGate bị lỗi này (`dbgate/packages/web/src/modals/CloseTabModal.svelte:10-16`).
  - Tab SQL tự lưu nháp khi đóng app (đã có trong PLAN.md).
  - Có "Reopen closed tab" (`Mod-Shift-T`).

#### U-23 · Cancel query: giữ session, phản hồi rõ ràng
- **Làm:**
  - Nút gọi là **Cancel** (không phải "Kill"), có phím `Esc` khi focus đang ở editor hoặc result, kèm spinner và đồng hồ đếm thời gian.
  - Sau khi cancel, session vẫn còn sống. Nếu đang trong transaction thì báo rõ "Transaction vẫn mở — Commit / Rollback?".
  - Kiểm tra MSSQL, SQLite (`sqlite3_interrupt`), DuckDB và Mongo đều có cancel thật. ❓

#### U-24 · Thông báo lỗi bộ lọc ngay tại chỗ
- **Sửa:** `src/components/DataGrid/FilterBar.tsx`, `crates/plc-db-sql/src/filter.rs`.
- **Làm:**
  - Parser trả về lỗi kèm vị trí; UI hiển thị thông báo dưới ô lọc hoặc trong tooltip và **không áp dụng** filter lỗi. DbGate chỉ đổi màu nền và vẫn áp dụng filter lỗi khi rời ô.
  - Có menu gợi ý cú pháp (`=`, `>`, `~`, `NULL`, `IN`, `BETWEEN`).

#### U-25 · Lỗi SQL: gạch chân đúng `line:col`, toast không tự tắt
- **Làm:**
  - Map vị trí lỗi của driver (Postgres `position`, MySQL/MSSQL theo dòng) về toạ độ trong editor bằng offset của từng câu lệnh mà splitter trả về; dùng diagnostics của CodeMirror (`@codemirror/lint`) để gạch chân.
  - Bấm vào lỗi trong tab Messages thì nhảy tới vị trí lỗi.
  - Toast lỗi **không tự tắt** (toast thông tin thì có thể tự tắt); có nút "Copy details"; container toast đặt `aria-live="polite"`. DbGate tự tắt toast lỗi sau 3 giây.

#### U-26 · Bàn phím cho Object Tree và Grid
- **Làm:**
  - Tree: `↑/↓` di chuyển, `→` mở/vào con, `←` đóng/lên cha, `Enter` mở data, `Mod-Enter` mở structure, gõ chữ để nhảy theo tên (type-ahead). DbGate chỉ mở/đóng bằng NumPad +/-.
  - Grid: mũi tên, `Tab`, `Enter`/`F2` để sửa, `Esc` để hủy sửa, `Mod-C`/`Mod-V`, `Delete` để đặt NULL hoặc xóa dòng (cần nhất quán), `Mod-Z` để undo thay đổi.

#### U-27 · NULL, chuỗi rỗng và giá trị lớn
- **Làm:**
  - Hiển thị `NULL` khác hẳn chuỗi rỗng (chữ nghiêng, màu xám nhưng độ tương phản ≥ 4.5:1).
  - Đặt NULL bằng một lệnh riêng (menu hoặc phím tắt), **không** coi chuỗi người dùng gõ là `"(NULL)"` thành NULL. DbGate mắc lỗi này ở `dbgate/packages/tools/src/stringTools.ts:121-123`.
  - Ô lớn hơn 64KB chỉ hiển thị bản xem trước; Cell Inspector mới gọi `fetch_full_cell` (đã có trong PLAN.md).

#### U-28 · Form connection & môi trường
- **Sửa:** `src/views/ConnectionModal.tsx`.
- **Làm:**
  - Đưa **Environment (Dev/Staging/Prod) + màu + Read-Only** lên đầu form; cho phép sửa các trường này khi connection đang mở. DbGate khóa các trường này khi đang kết nối và đặt chúng ở cuối form dài 669 dòng.
  - Màu của môi trường hiển thị trên tab, status bar và viền editor.
  - Nút "Import URI" và "Test connection" có kết quả rõ ràng (thời gian, phiên bản server).

#### U-29 · Màn hình trống & onboarding
- **Làm:** Khi chưa mở tab nào, hiển thị các connection gần đây, nút "New connection", "Open SQL file" và danh sách 6-8 phím tắt chính. Khi chưa có connection nào, hướng dẫn tạo connection đầu tiên (có sẵn mẫu SQLite).

#### U-30 · Accessibility (làm song song với các mục trên)
- **Làm:**
  - Thêm `eslint-plugin-jsx-a11y` vào CI; **không** tắt cảnh báo a11y. DbGate tắt các cảnh báo này trong `dbgate/packages/web/rolldown.config.mjs:194`.
  - Dùng `<button>` cho mọi phần tử bấm được; icon button phải có `aria-label` và tooltip.
  - Role đúng ngữ nghĩa: `tree`/`treeitem`, `grid`/`row`/`gridcell` (kèm `aria-rowcount`/`aria-colcount` khi virtualize), `tablist`/`tab`.
  - Không dùng `outline: none`; dùng `:focus-visible` với ring rõ ràng.
  - Kiểm tra độ tương phản WCAG AA cho cả Light và Dark.

#### U-31 · Query History hữu ích hơn
- **Làm:** Lưu theo connection/database, kèm thời gian chạy, số dòng, trạng thái thành công/lỗi (QueryTab đã có badge `success`); có tìm kiếm và giới hạn khoảng 1000 mục mỗi connection (DbGate chỉ giữ 100 mục, dùng chung cho mọi connection).

### 2.4. P2 — Hoàn thiện

- **U-40** Chế độ mật độ hiển thị (Compact/Comfortable) cho grid và tree; thống nhất đơn vị `rem`/`px` cho font.
- **U-41** Tab overflow: menu thả xuống liệt kê tab, cuộn bằng chuột ngang; preview tab kiểu VS Code (mở một lần thì là preview, sửa hoặc double-click thì ghim). DbGate làm tốt phần preview tab.
- **U-42** Tab không active giữ trạng thái nhưng unmount phần nặng (grid/editor) theo LRU, ví dụ giữ 5 tab gần nhất.
- **U-43** Copy nhiều định dạng (CSV, TSV, JSON, Markdown, SQL INSERT/UPDATE) và nhớ định dạng mặc định. DbGate có 13 định dạng.
- **U-44** Import: dùng `COPY FROM STDIN` (Postgres), `LOAD DATA LOCAL` (MySQL), bulk insert (MSSQL); batch 1-5k dòng; bọc trong transaction tùy chọn. DbGate dùng INSERT 100 dòng một lần dù đã import sẵn `pg-copy-streams`.
- **U-45** Export: tôn trọng backpressure. Khi lỗi phải **báo lỗi**, không kết thúc "thành công" với file thiếu dữ liệu. DbGate mắc lỗi này ở Postgres/MSSQL `readQuery`.

---

## 3. Bài học từ DbGate (tham chiếu nhanh)

### 3.1. Anti-pattern cần tránh (✅ đã xác minh trong code DbGate)

| Anti-pattern | Vị trí trong DbGate | Áp dụng cho plc-db-gui |
|---|---|---|
| Vùng chọn lưu từng ô | `packages/web/src/datagrid/selection.ts:40-57` | U-06 |
| Một lock toàn cục cho mọi lần đọc kết quả | `packages/api/src/utility/JsonLinesDatastore.js:5,76,200,252` | U-02 (mỗi buffer một lock) |
| Đọc lại từ dòng 0 khi đang stream; stats không throttle, broadcast tới mọi client | `packages/api/src/proc/handleQueryStream.js:66-103`, `JsonLinesDatastore.js:74-82` | U-02; giữ throttle ~100ms như PLAN.md |
| Cancel bằng cách kill process (cancel thật bị comment out) | `packages/api/src/controllers/sessions.js:457-475` | U-23 |
| Phân tích schema chung connection với query người dùng | `packages/api/src/proc/databaseConnectionProcess.js:34,96,267` | U-05 |
| Lỗi phân tích schema bị nuốt, trả về schema thiếu mà không báo | `packages/tools/src/DatabaseAnalyser.ts:393-408` | Trả lỗi rõ ràng, schema đánh dấu `partial` |
| Mỗi trang nạp thêm lại copy toàn bộ mảng dòng | `packages/web/src/datagrid/LoadingDataGridCore.svelte:88` | U-02, U-08 |
| Changeset tìm tuyến tính bằng `_.isEqual` | `packages/datalib/src/ChangeSet.ts:93-108` | Đã tránh (`updatesByPk`) — giữ nguyên |
| Cây không virtualize; mỗi node subscribe store | `packages/web/src/appobj/AppObjectList.svelte:142-178` | U-09 |
| Autocomplete quét toàn document × toàn bộ tên bảng | `packages/web/src/query/codeCompletion.ts:115-121` | U-10 |
| Bundle một file IIFE, không code-splitting | `packages/web/rolldown.config.mjs:91` | U-13 |
| "Execute current" âm thầm chạy cả script | `packages/web/src/query/AceEditor.svelte:219-229` | U-04 |
| Dialog DROP dùng tiêu đề "Save changes", nút OK thường | `packages/web/src/modals/ConfirmSqlModal.svelte:86` | U-20 |
| Tắt cảnh báo a11y khi build | `packages/web/rolldown.config.mjs:194-198` | U-30 |
| SQLite gom toàn bộ kết quả vào RAM | `plugins/dbgate-plugin-sqlite/src/backend/helpers.js:19-21` | U-01 |
| Export bỏ qua backpressure, gọi `end()` khi lỗi | `plugins/dbgate-plugin-postgres/src/backend/drivers.js:729-787` | U-45 |

### 3.2. Pattern tốt nên học

- **Màu connection lan khắp UI** (tab, status bar); **Read-Only được chặn ở cả server.**
- **Changeset có preview SQL**, undo/revert, tùy chọn cascade delete.
- **Preview tab kiểu VS Code**; tab được khôi phục sau restart; mở lại được tab đã đóng.
- **Cache metadata gộp các request đang chờ** (single-flight) và dùng generation counter để chặn response cũ (`packages/web/src/utility/cache.ts:53-91`).
- **Tự đo độ rộng cột bằng canvas trên 20 dòng đầu**; virtualize cột bằng tìm kiếm nhị phân trên prefix sum (`SeriesSizes.ts:110`).
- **Tách SQL trong worker** (ở Rust thì làm trong `spawn_blocking` hoặc trực tiếp trong Rust).
- **Phân tích schema tăng dần dựa trên hash/snapshot** từ system catalog.
- **Command palette và phím tắt tùy chỉnh được**, phạm vi phím theo ngữ cảnh để tránh xung đột.
- **Định dạng copy phong phú**, nhớ định dạng mặc định.

---

## 4. Thứ tự thực hiện đề xuất

| Đợt | Hạng mục | Lý do |
|---|---|---|
| **Đợt 1 — An toàn (nhanh, rủi ro thấp)** | U-03, U-04, U-20, U-07 | Sửa ít file, ngăn mất dữ liệu ngay. |
| **Đợt 2 — Lõi dữ liệu** | U-01, U-05, U-02 | Thay đổi trait `DbSession` và các command; làm trước khi frontend phụ thuộc vào API cũ. |
| **Đợt 3 — Grid & Tree** | U-06, U-08, U-09, U-21, U-26 | Dựa trên API cửa sổ dòng của U-02. |
| **Đợt 4 — Editor & schema** | U-10, U-25, U-23, U-24 | |
| **Đợt 5 — Hoàn thiện** | U-11 → U-14, U-22, U-27 → U-31, P2 | |

### Ngân sách hiệu năng (benchmark cần dựng)

Dựng một kịch bản benchmark cố định bằng testcontainers (Postgres + MySQL), với dữ liệu: bảng 10 triệu dòng × 20 cột, bảng 100k dòng × 80 cột, và schema 10k bảng.

| Chỉ số | Mục tiêu |
|---|---|
| Dòng đầu tiên của `SELECT *` bảng 10M | < 1s, RSS Rust tăng < 50MB |
| Chuyển trang bảng 50M dòng | < 200ms |
| Cuộn grid 100k × 80 | 60fps, DOM node không tăng theo số dòng |
| Chọn tất cả rồi copy 100k dòng | chọn < 16ms, copy < 1s |
| Tree 10k bảng: mở schema / gõ ô lọc | < 100ms / < 16ms mỗi lần gõ phím |
| Autocomplete trên 10k bảng | < 30ms |
| Metadata vẫn phản hồi khi đang chạy query dài | Có (U-05) |
| Cold start / bộ cài / RAM | Theo mục 7 PLAN.md (< 800ms, < 20MB, 80-180MB) |

### Lệnh kiểm tra sau mỗi đợt

```sh
cargo fmt --check && cargo clippy --workspace -- -D warnings && cargo test --workspace
npm run typecheck && npm run build
```

---

## 5. Cập nhật cần đưa vào `PLAN.md` sau khi chốt

- Mục 4.1: thêm **Result Store** (U-02), API lấy dòng theo cửa sổ, và **hai session mỗi connection** (U-05).
- Mục 4.2: thêm quy ước **giới hạn số dòng tại driver** (U-01) và định dạng payload IPC (U-12).
- Mục 1.1 (Data Grid): thêm **vùng chọn dạng range** (U-06), **virtualize cột**, **đếm dòng ước lượng** (U-07).
- Mục 1.1 (SQL Editor): ghi rõ ngữ nghĩa phím `Mod-Enter` / `Shift-Mod-Enter` (U-04).
- Mục 7 (Tiêu chí thành công): bổ sung bảng ngân sách hiệu năng ở mục 4 của tài liệu này.
- Thêm mục **Accessibility** (U-30) vào nguyên tắc thiết kế.
