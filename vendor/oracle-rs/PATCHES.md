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

Note (not changed): `query` / `fetch_more` read a single TNS packet per
response (`receive()`, not `receive_response()`); the larger prefetch has the
same exposure as the existing 2000-row `fetch_more` batches.
