# Kế hoạch sửa lỗi Oracle Connection Reset & Cải thiện phân trang Query Tab

## 1. Tóm tắt nguyên nhân

Thông báo lỗi:
> `Query error at line 1`  
> `Query failed - Oracle closed the connection without providing error details. This typically indicates insufficient privileges or the object doesn't exist. (the Oracle session was reset: it reconnects on the next action, and uncommitted changes in it were rolled back)`

Chỉ sinh ra tại **1 nơi duy nhất**: `ConnectionInner::handle_marker_reset()` (`vendor/oracle-rs/src/connection.rs:654-712`), khi Oracle gửi gói TNS `MARKER` (type `12`). Khi chạy `SELECT *` không kèm `WHERE`/`LIMIT` trên bảng > 2.000 dòng, chuỗi lỗi xảy ra như sau:

1. `QueryTab` yêu cầu tối đa `5.000` dòng (`src/views/QueryTab.tsx:355`), trong khi `OracleSession` đặt `FETCH_BATCH = 2_000` (`crates/plc-db-drivers/src/oracle.rs:58`).
2. Sau 2.000 dòng đầu, driver gọi `conn.fetch_more()` → `FetchMessage::build_request()` (`vendor/oracle-rs/src/messages/fetch.rs:50-89`) gửi gói tin sai định dạng (4 lỗi wire-protocol).
3. Oracle ngắt lệnh bằng gói `MARKER` → `handle_marker_reset()` gọi `send_marker()` (`vendor/oracle-rs/src/connection.rs:627-649`), hàm này lại sai độ dài header 4-byte `large_sdu` → Oracle đóng kết nối thay vì trả về mã lỗi `ORA-xxxxx` thật.
4. Ngoài ra còn 3 nguyên nhân phụ cùng dẫn tới gói `MARKER`: câu SQL dài vượt SDU, nhận diện nhầm bind variable (`:`) khi không có `params`, và đếm thiếu server-side cursor (`ORA-01000`).

---

## 2. Chi tiết thay đổi

### Phần A — Vá wire-protocol trong `vendor/oracle-rs` (Patch #5)

#### A1. Sửa `FetchMessage` và `Connection::fetch_more`
- **File**: `vendor/oracle-rs/src/messages/fetch.rs`, `vendor/oracle-rs/src/connection.rs`
- **Thay đổi**:
  - Thêm trường `sequence_number: u8` và `set_sequence_number(&mut self, seq: u8)` cho `FetchMessage` (mặc định `0` để giữ tương thích test cũ).
  - Trong `FetchMessage::build_request_with_sdu(&self, caps: &Capabilities, large_sdu: bool)` (và giữ `build_request(&self, caps)` gọi `build_request_with_sdu(caps, false)`):
    1. Ghi `self.sequence_number` thay vì hardcode `0`.
    2. Nếu `caps.ttc_field_version >= 18` (Oracle 23ai), ghi thêm `buf.write_ub8(0)?` (`token_num`), khớp với `ExecuteMessage` và `send_simple_function_inner`.
    3. Sửa `packet_len = PACKET_HEADER_SIZE + 2 + payload.len()` (cộng đủ 2 byte `data_flags`).
    4. Khi `large_sdu == true`, ghi 4-byte big-endian `packet.put_u32(packet_len as u32)`; khi `false`, ghi `packet.put_u16(packet_len as u16)` + `packet.put_u16(0)`.
  - Trong `Connection::fetch_more`: lấy `seq_num = inner.next_sequence_number()` và `large_sdu = inner.large_sdu`, gọi `fetch_msg.set_sequence_number(seq_num)` và `fetch_msg.build_request_with_sdu(&inner.capabilities, large_sdu)`.

#### A2. Sửa `send_marker`, `handle_marker_reset`, `parse_error_response` và `send_simple_function_inner`
- **File**: `vendor/oracle-rs/src/connection.rs`
- **Thay đổi**:
  - Tạo helper dùng chung `build_marker_packet(marker_type: u8, large_sdu: bool) -> Result<Bytes>`:
    - Khi `large_sdu == true`: ghi `write_u32_be((PACKET_HEADER_SIZE + 3) as u32)`.
    - Khi `large_sdu == false`: ghi `write_u16_be((PACKET_HEADER_SIZE + 3) as u16)` + `write_u16_be(0)`.
    - Dùng helper này cho cả `ConnectionInner::send_marker`, `Connection::send_marker` và `send_oob_check`.
  - Trong `Connection::send_simple_function_inner`: ghi 4-byte length khi `inner.large_sdu == true` (tránh lỗi framing khi gửi `Logoff`).
  - Trong `ConnectionInner::handle_marker_reset`: giữ lại thông tin lỗi thực `e` trong thông báo trả về khi vòng đọc thứ 2 gặp `Err(e)` thay vì nuốt `Err(_)` hoàn toàn.
  - Trong `Connection::parse_error_response`:
    - Nhận thêm `ttc_field_version: u8`.
    - Lặp qua các message phụ có thể đứng trước `MessageType::Error` (`Warning = 15`, `ServerSidePiggyback = 23`, `Parameter = 8`).
    - Tái sử dụng `self.parse_error_info_with_rowcount(&mut buf, ttc_field_version)` thay vì tự parse cứng layout 19c (sửa luôn lỗi lệch byte trên Oracle 20c+/23ai).
    - Cập nhật toàn bộ các điểm gọi `parse_error_response` trong `connection.rs`.

#### A3. Hỗ trợ gửi multi-packet khi request SQL vượt `sdu_size`
- **File**: `vendor/oracle-rs/src/messages/execute.rs`, `vendor/oracle-rs/src/connection.rs`
- **Thay đổi**:
  - Tách `ExecuteMessage::build_message_payload(&self, caps: &Capabilities) -> Result<Bytes>` (chỉ phần TTC message, không gồm TNS header & 2-byte data flags).
  - Thêm `ConnectionInner::send_data_payload(&mut self, payload: &[u8]) -> Result<()>`:
    - Nếu `PACKET_HEADER_SIZE + 2 + payload.len() <= self.sdu_size as usize`: gửi 1 gói như cũ.
    - Ngược lại: gọi `self.send_multi_packet(payload, 0)` để chia nhỏ theo đúng `self.sdu_size` đã thương lượng với server.
  - Đảm bảo `send_multi_packet` tính `max_payload_per_packet` an toàn (không underflow khi `sdu_size` nhỏ).
  - Áp dụng `send_data_payload` cho `execute_query_with_params` (cả lượt đầu và LOB define re-execute), `execute_dml_with_params`, `execute_plsql`, `execute_batch`, `fetch_cursor_with_size`, `open_scrollable_cursor`, `scroll`.

#### A4. Sửa false-positive bind parsing & cờ `exec_option::BIND`
- **File**: `vendor/oracle-rs/src/statement.rs`, `vendor/oracle-rs/src/messages/execute.rs`
- **Thay đổi**:
  - Trong `Statement::parse_bind_variables`:
    - Bỏ qua định danh trong dấu ngoặc kép `"..."` (tránh nhận nhầm `"col:1"`).
    - Bỏ qua chuỗi alternative quote của Oracle `q'[...]'`, `q'{...}'`, `q'(...)'`, `q'<...>'`, `q'!...!'` (cả `Q'...'` và `nq'...'` / `NQ'...'`).
  - Trong `ExecuteMessage::write_execute_message`:
    - Chỉ đặt `num_params > 0` và bật `exec_option::BIND` khi thực sự có dữ liệu bind để ghi (`self.has_bind_values()`), tránh gửi cờ `BIND` nhưng bỏ trống phần bind metadata/values.

#### A5. Cập nhật tài liệu patch & unit tests wire-format
- **File**: `vendor/oracle-rs/PATCHES.md`, `vendor/oracle-rs/src/messages/fetch.rs`, `vendor/oracle-rs/src/statement.rs`, `vendor/oracle-rs/src/messages/execute.rs`, `vendor/oracle-rs/src/connection.rs`
- **Thay đổi**:
  - Bổ sung mục `## 5.` vào `vendor/oracle-rs/PATCHES.md`.
  - Thêm unit tests kiểm tra:
    - `FetchMessage` với `large_sdu = false` / `true`, `packet_len == packet.len()`, `sequence_number`, và `token_num` khi `ttc_field_version >= 18`.
    - `build_marker_packet` cho cả small SDU và large SDU.
    - `parse_error_response` với 19c và 20c+ (có `Warning` đứng trước `Error`).
    - `Statement::parse_bind_variables` với `q'[http://a:8080]'` và `"col:1"`; `ExecuteMessage` không set `BIND` khi `params` rỗng.

---

### Phần B — Sửa theo dõi số lượng open cursors trong `plc-db-drivers`

- **File**: `crates/plc-db-drivers/src/oracle.rs`
- **Thay đổi**:
  - Đổi `distinct_sql: HashSet<u64>` trong `SessionTracker` thành `opened_cursors: usize` (đếm tổng số lệnh mở cursor trên connection hiện tại, vì `oracle-rs` reset `cursor_id = 0` sau mỗi lần chạy nên chạy lại cùng 1 SQL vẫn mở cursor mới trên server).
  - Tăng `opened_cursors` cho mọi truy vấn qua `fetch_rows` (bao gồm cả catalog/metadata queries), `run_statement`, `execute_checked_transaction`, `explain`, `commit`/`rollback`/`ping`.
  - Reset `opened_cursors = 0` trong `reconnect()`.
  - Giữ nguyên nguyên tắc chỉ recycle khi `!t.pending` để không làm mất transaction chưa commit.

---

### Phần C — Cải thiện giới hạn dòng & phân trang cho `QueryTab`

- **File**: `src/views/QueryTab.tsx`
- **Thay đổi**:
  - Thêm state `rowLimit` với giá trị mặc định **`500`** (thay vì hardcode `5000`), khớp với `INITIAL_INLINE_WINDOW = 500` ở backend nên `SELECT *` không kèm `WHERE`/`LIMIT` trả kết quả nhanh hơn và nhẹ hơn nhiều.
  - Thêm `<Select>` chọn giới hạn dòng trên toolbar của `QueryTab` (dùng component `Select` từ `../components/ui/primitives` với `size="xs"`, đồng nhất với `TableDataTab`):
    - Các mức chọn: `200`, `500`, `1,000`, `2,000`, `5,000`, `10,000` (`Limit: 500`, v.v.).
  - Truyền `maxRowsPerResult: rowLimit` vào `api.executeScript(...)`.
  - Cập nhật `handleLoadMore` và nhãn nút: dùng đúng `rowLimit` làm bước tải thêm (`api.fetchMoreResultRows(rs.resultId, rowLimit)` và nhãn `Load +${rowLimit.toLocaleString()} more`).

---

### Phần D — Tối ưu giới hạn dòng phía server cho MSSQL (`SET ROWCOUNT`)

- **File**: `crates/plc-db-drivers/src/mssql.rs`
- **Thay đổi**:
  - Thêm `is_plain_read_select(sql)` chỉ chấp nhận `SELECT` / `WITH` thuần đọc (loại trừ `SELECT ... INTO`, `WITH ... INSERT/UPDATE/DELETE/MERGE`, `EXEC`, DDL và batch tự gọi `ROWCOUNT`).
  - Tách `MssqlSession::run_statement(..., cap_selects: bool)`:
    - Với `execute_statement` (`cap_selects = true`): đặt `SET ROWCOUNT (max_rows + 1)` trước khi chạy `SELECT` thuần đọc, và luôn reset `SET ROWCOUNT 0` ngay sau đó (nếu reset thất bại hoặc bị cancel, hủy kết nối `*guard = None` để không bao giờ rò rỉ `ROWCOUNT` sang lệnh sau).
    - Tránh việc phải drop/reconnect trên session thường, và tránh phải đọc bỏ (drain) hàng triệu dòng qua mạng khi đang mở `BEGIN TRAN` / `#temp` table.
    - `query_table_page` truyền `cap_selects = false` (vì SQL phân trang đã có `OFFSET ... FETCH NEXT`).

---

## 3. Kế hoạch kiểm tra

- **Không** chạy `cargo build` / `cargo test`.
- Chạy kiểm tra formatting (`rustfmt --check` trên các file `.rs` đã sửa, kiểm tra formatting/syntax cho `QueryTab.tsx`).
- Kịch bản kiểm thử thực tế với Oracle khi build app:
  1. `SELECT * FROM <bảng > 2.000 dòng>` không `WHERE`/`LIMIT` với limit mặc định `500`, rồi đổi limit lên `5,000` hoặc bấm `Load more` vượt qua mốc `2,000` dòng.
  2. Query lỗi giữa chừng (ví dụ `SELECT 1 / (LEVEL - 10) FROM DUAL CONNECT BY LEVEL <= 20`) → hiển thị đúng mã `ORA-01476` thay vì `Oracle closed the connection without providing error details`.
  3. Query dài > 8 KB (trên Oracle 19c default SDU) và query chứa `q'[http://a:8080]'` hoặc `"col:1"`.
