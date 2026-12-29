mod blob;
mod column_type;
mod identifiers;
mod query;
mod routines;
mod safe_int;

#[cfg(test)]
mod tests;

pub use blob::{
    decode_blob_wire_format, encode_blob, encode_blob_full, resolve_blob_file_ref,
    DEFAULT_MAX_BLOB_SIZE, MAX_BLOB_PREVIEW_SIZE,
};
pub use column_type::{
    contains_unknown_srid, full_type_has_unknown_srid, full_type_if_distinct,
    full_type_without_unknown_srid, unknown_srid_error, SRID_UNKNOWN_MARKER,
    UNKNOWN_SRID_ERROR_CODE,
};
pub use identifiers::quote_identifier;
pub use query::{
    build_count_query, build_paginated_query, build_paginated_query_for, calculate_offset,
    calculate_query_timing, calculate_query_timing_from_start, check_explainable_statement,
    check_explainable_statement_for_dialect, ends_in_unclosed_block_comment, extract_user_limit,
    extract_user_offset, has_unread_row_limit, is_explainable_query, is_explainable_query_for,
    is_select_query, is_select_query_for, returns_result_set, returns_result_set_for,
    strip_leading_sql_comments, strip_leading_sql_comments_for, strip_limit_offset,
    transaction_effect, ScanRules, TransactionEffect,
};
pub use routines::{
    generic_drop_routine_sql, generic_routine_call_sql, quote_qualified, render_sql_literal,
};
pub(crate) use safe_int::float4_to_json_f64;
pub use safe_int::{
    i64_to_json, parse_unsafe_bigint_string, u64_to_json, JS_MAX_SAFE_INTEGER, JS_MAX_SAFE_UINT,
};
