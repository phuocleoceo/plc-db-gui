# Local patches to oracle-rs 0.1.7

Upstream: https://github.com/stiang/oracle-rs (crate `oracle-rs` 0.1.7, unchanged
except as listed). Wired in through `[patch.crates-io]` in the workspace `Cargo.toml`.

## 1. Error-info parsing on Oracle 19c and earlier

`Connection::parse_error_info_with_rowcount` always skipped two UB4 fields
(`sql_type`, `server_checksum`) that servers only send from Oracle Database 20c
(TTC field version >= 14, `TNS_CCAP_FIELD_VERSION_20_1` in python-oracledb).
Against 19c and older the parser read past the end of the error block into the
next message, so every statement (including the first `ALTER SESSION` after
login) failed with `invalid length indicator: N`.

Fix: pass the negotiated `ttc_field_version` into the function (and into
`parse_dml_response` / `parse_batch_response`) and skip those fields only when
it is >= `ccap_value::FIELD_VERSION_20_1` (new constant, 14). This matches
`python-oracledb` `messages/base.pyx` `_process_error_info`.

## 2. Per-query prefetch (`Connection::query_with_prefetch`)

The execute round-trip of `Connection::query` always asked for 100 rows
(`execute_query_with_params` hard-coded `prefetch_rows = 100`). A grid page of
100 rows is read with a 101st sentinel row, so every page cost a second
`fetch_more` round-trip just for that one row.

Fix: new public `Connection::query_with_prefetch(sql, params, prefetch_rows)`;
`execute_query_with_params` takes the prefetch as a parameter. `query` and
`execute` keep the old 100-row default (`DEFAULT_PREFETCH_ROWS`). plc-db-drivers
passes `min(max_rows + 1, 2000)`.

Note: `query` / `fetch_more` used to read a single TNS packet per response;
fixed by patch #4.

## 3. Keyword/value pairs, warnings and server-side piggybacks

`parse_return_parameters_internal` read each keyword/value pair of a return
parameter message (TNS_MSG_TYPE_PARAMETER, 8) as two length-prefixed byte
strings plus a UB2. The server sends a UB2 length before each of the text and
binary values (python-oracledb `_process_keyword_value_pairs`, node-oracledb
`MessageWithData.processReturnParameter`). The server sends such pairs when
session state changes, e.g. after `ALTER SESSION SET NLS_DATE_FORMAT …` or
`ALTER SESSION SET CURRENT_SCHEMA = …`. From the second pair on, the parser was
misaligned, so connecting failed on plc-db-drivers' post-login `ALTER SESSION`
with `invalid length indicator: N`.

Also:
- Warning (15) and server-side piggyback (23) messages were not handled in any
  response loop. New `skip_warning_info` / `skip_server_side_piggyback` follow
  node-oracledb `processWarningInfo` / `processServerSidePiggyBack` and are
  wired into the batch, fetch, query, PL/SQL and DML response loops. (The LOB
  response loops are unchanged.)
- The DML and batch response loops skipped one byte on an unknown message type
  and read on, which turned the message body into garbage headers. They now
  return `Error::Protocol("unexpected TTC message type …")`, like
  python-oracledb / node-oracledb.

Wire-format unit tests: `connection::ttc_message_tests`.

## 4. Responses spanning several TNS packets; `has_more_rows`

Symptoms against a 19c server: `buffer underflow: need 11 bytes but only 2
available` on queries, then `connection closed unexpectedly` on later calls, and
schema lists cut off at 100 entries.

- **Multi-packet responses.** `execute_query_with_params` (execute and LOB
  define re-execute), `fetch_more` and `fetch_cursor_with_size` parsed only the
  first TNS packet of a response (`receive()`). A response larger than the SDU
  (8 KB by default, e.g. a 101-row grid page) spans several packets: the parser
  ran off the end of the first one, and the packets left on the socket were
  read as the responses to later calls. New `read_query_response` /
  `read_fetch_response`:
  - with end-of-response support (23ai), read packets until one carries the
    end-of-response flag, then parse;
  - otherwise (19c and earlier, no such flag), parse as packets arrive: a
    message cut off at a packet boundary (`BufferUnderflow`) or a response
    without its completion message yet makes the reader fetch the next packet
    and resume at the start of that message (python-oracledb's save points).
    Parse state lives in `QueryResponseState` / `FetchResponseState`, and each
    message changes it only once it is parsed in full.
  - a MARKER packet in between is handled like the one before the first
    packet (reset, then the Oracle error).
- **`has_more_rows`.** After an execute it was always `false`, so callers never
  called `fetch_more` and a result stopped at the prefetch (100 rows for
  `query`). It is now `true` unless the completion message carries ORA-01403,
  as python-oracledb's `_more_rows_to_fetch`; the same rule replaces the
  `row_count > 0 || flags & 0x20` guess in fetch responses, which would have
  fetched again after the end of the cursor.
- **Fetch completion message.** Fetch responses parsed their Error message with
  a separate parser (fixed 10-byte rowid, no 20c+ fields, cf. patch #1); they
  now use `parse_error_info_with_rowcount`.
- **Statement cache.** Query cursors are still always marked closed after an
  execute (as before, when `has_more_rows` was always `false`), so a cached
  cursor is never re-executed, a path that was never exercised.
- **Broken connections.** New `Error::breaks_connection()` (connection errors,
  plus protocol / underflow / length-indicator errors, after which unread
  packets may remain). The readers mark the connection closed on any error but
  an Oracle error, and `handle_result` (now also used by `execute`,
  `fetch_more` and `fetch_cursor_with_size`) on `breaks_connection()`, so a
  caller sees `is_closed()` and reconnects instead of reading responses out of
  step. plc-db-drivers reconnects such a session on its next call.

Wire-format unit tests: `connection::ttc_message_tests` (responses cut at every
byte, ORA-01403 vs. more rows, end-of-response detection).

## 5. `FetchMessage`, `MARKER` reset framing, multi-packet requests, and bind parsing

Symptoms: running `SELECT *` without `WHERE`/`LIMIT` on a table larger than
`FETCH_BATCH` (2,000 rows), or hitting a runtime error delivered via a TNS
`MARKER` packet, failed with `Query failed - Oracle closed the connection
without providing error details` and reset the session.

- **`FetchMessage` (`fetch_more`).** `FetchMessage::build_request` had four
  wire-protocol bugs: it omitted the 2-byte data flags from `packet_len`,
  always wrote a 2-byte small-SDU length header instead of 4 bytes when
  `large_sdu` is negotiated (Oracle 12c+, protocol >= 315), hard-coded
  `sequence_number = 0`, and omitted the 23ai `token_num` (`ub8(0)` when
  `ttc_field_version >= 18`). Added `set_sequence_number` and
  `build_request_with_sdu`, wired into `Connection::fetch_more`.
- **`MARKER` reset & `send_simple_function_inner` framing.**
  `ConnectionInner::send_marker`, `Connection::send_marker`, and
  `Connection::send_simple_function_inner` wrote a 2-byte length followed by
  two zero bytes (`00 0B 00 00` = 720,896 bytes under `large_sdu`), causing
  the server to close the connection during error reset instead of sending the
  `ORA-xxxxx` error packet. Shared `build_marker_packet(marker_type, large_sdu)`
  and `large_sdu` framing now match `send_oob_check`. `handle_marker_reset`
  also preserves the underlying transport error in its error message instead of
  discarding `Err(_)`.
- **`parse_error_response`.** Now takes `ttc_field_version`, skips any leading
  `Warning` / `ServerSidePiggyback` / `Parameter` messages, and delegates to
  `parse_error_info_with_rowcount` so 20c+/23ai errors after a `MARKER` reset
  decode cleanly.
- **Multi-packet requests.** `ExecuteMessage::build_message_payload` +
  `ConnectionInner::send_data_payload` split execute/DML/PL/SQL/batch/cursor
  requests across multiple TNS DATA packets via `send_multi_packet` whenever
  the payload exceeds `sdu_size` (e.g. SQL > 8 KB on default 19c SDU).
- **Bind parsing.** `Statement::parse_bind_variables` now skips Oracle
  alternative quote literals (`q'[...]'`, `nq'{...}'`, …) and double-quoted
  identifiers (`"col:1"`), and `ExecuteMessage::write_execute_message` only
  sets `exec_option::BIND` / `num_params > 0` when bind values are actually
  present.

Wire-format unit tests: `messages::fetch::tests`, `messages::execute::tests`,
`statement::tests`, `connection::ttc_message_tests`.
