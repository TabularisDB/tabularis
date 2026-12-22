//! Turns a driver's estimated plan into a short, flat list of operations for
//! readers that pay per character, such as MCP clients.
//!
//! Building the full plan tree stays the job of `@tabularis/explain`. This only
//! picks out operators, relations, indexes and estimates. Runtime numbers are
//! left out: the callers never ask a driver to run the query.

use crate::models::ExplainQueryOutput;
use serde_json::{json, Map, Value};
use std::collections::HashMap;

/// Size of the encoded operations, or of the text of an unknown format.
pub const MAX_PLAN_BYTES: usize = 32_000;
const MAX_TEXT_CHARS: usize = 300;

/// `operations` in plan order, each with its `depth`; a value the engine does
/// not report is left out. A format without a reader here comes back as text.
/// `truncated` tells whether anything was cut.
pub fn summarize(output: &ExplainQueryOutput) -> Value {
    let mut summary = Summary::default();
    let (format, payload) = match output {
        ExplainQueryOutput::Plan { plan } => {
            summary.tree(&plan["root"], 0);
            ("parsed-plan", plan.to_string())
        }
        ExplainQueryOutput::Raw { raw } => {
            let document: Value = serde_json::from_str(&raw.payload).unwrap_or_default();
            match raw.format.as_str() {
                "postgres-json" => summary.tree(&document.get(0).unwrap_or(&document)["Plan"], 0),
                "mysql-json" => summary.mysql(&document, 0),
                "mysql-tabular-rows" => summary.mysql_rows(&document),
                "sqlite-eqp-rows" => summary.sqlite(&document),
                _ => {}
            }
            (raw.format.as_str(), raw.payload.clone())
        }
    };
    if summary.operations.is_empty() {
        let (text, truncated) = cut(&payload, MAX_PLAN_BYTES);
        return json!({ "format": format, "plan_text": text, "truncated": truncated });
    }
    json!({
        "format": format,
        "operations": summary.operations,
        "truncated": summary.truncated,
    })
}

/// The start of `text`, at most `max` bytes and never half a character.
fn cut(text: &str, max: usize) -> (&str, bool) {
    let mut end = max.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    (&text[..end], end < text.len())
}

#[derive(Default)]
struct Summary {
    operations: Vec<Value>,
    bytes: usize,
    full: bool,
    truncated: bool,
}

impl Summary {
    fn push(&mut self, depth: usize, fields: &[(&str, &Value)]) {
        let mut operation = Map::from_iter([("depth".to_string(), json!(depth))]);
        for (name, value) in fields {
            let value = match value {
                Value::Number(_) => (*value).clone(),
                Value::String(text) if !text.is_empty() => {
                    match text.char_indices().nth(MAX_TEXT_CHARS) {
                        Some((end, _)) => {
                            self.truncated = true;
                            json!(format!("{}…", &text[..end]))
                        }
                        None => json!(text),
                    }
                }
                Value::Array(items) if !items.is_empty() => (*value).clone(),
                _ => continue,
            };
            operation.insert(name.to_string(), value);
        }
        let operation = Value::Object(operation);
        // One more byte each for the comma, and one for the list's brackets.
        self.bytes += operation.to_string().len() + 1;
        // Stop at the first operation that does not fit, so the list is always
        // the start of the plan and never a plan with holes.
        self.full |= self.bytes >= MAX_PLAN_BYTES;
        if self.full {
            self.truncated = true;
        } else {
            self.operations.push(operation);
        }
    }

    /// A PostgreSQL plan node, or a node of the parsed plan plugins may return.
    fn tree(&mut self, node: &Value, depth: usize) {
        if !node.is_object() {
            return;
        }
        let field = |parsed: &str, postgres: &str| node.get(parsed).unwrap_or(&node[postgres]);
        self.push(
            depth,
            &[
                ("operation", field("node_type", "Node Type")),
                ("relation", field("relation", "Relation Name")),
                (
                    "index",
                    node["extra"]
                        .get("Index Name")
                        .unwrap_or(&node["Index Name"]),
                ),
                ("join_type", field("join_type", "Join Type")),
                ("index_condition", field("index_condition", "Index Cond")),
                ("join_condition", field("hash_condition", "Hash Cond")),
                ("filter", field("filter", "Filter")),
                ("estimated_rows", field("plan_rows", "Plan Rows")),
                ("startup_cost", field("startup_cost", "Startup Cost")),
                ("total_cost", field("total_cost", "Total Cost")),
            ],
        );
        for child in field("children", "Plans").as_array().into_iter().flatten() {
            self.tree(child, depth + 1);
        }
    }

    /// MySQL and MariaDB nest operations as named objects (`nested_loop`,
    /// `ordering_operation`, `filesort`, …) around `table` objects. Every such
    /// name is an operation, which also covers the ones only one server has.
    fn mysql(&mut self, value: &Value, depth: usize) {
        if let Value::Array(items) = value {
            for item in items {
                self.mysql(item, depth);
            }
        }
        for (name, child) in value.as_object().into_iter().flatten() {
            let nested = child.is_object()
                || child
                    .as_array()
                    .is_some_and(|items| items.iter().any(Value::is_object));
            if !nested || name == "cost_info" {
                continue;
            }
            let access = child["access_type"].as_str().map(mysql_access);
            let flags: Vec<&String> = child
                .as_object()
                .into_iter()
                .flatten()
                .filter(|(_, value)| **value == Value::Bool(true))
                .map(|(flag, _)| flag)
                .collect();
            let first = |names: &[&str]| {
                let known = names.iter().map(|name| match *name {
                    "rows" | "cost" | "rows_examined_per_scan" => &child[*name],
                    _ => &child["cost_info"][*name],
                });
                number(known.into_iter().find(|value| !value.is_null()))
            };
            self.push(
                depth,
                &[
                    ("operation", &json!(access.unwrap_or(name))),
                    ("relation", &child["table_name"]),
                    ("index", &child["key"]),
                    ("filter", &child["attached_condition"]),
                    ("detail", &child["message"]),
                    ("flags", &json!(flags)),
                    (
                        "estimated_rows",
                        &first(&["rows_examined_per_scan", "rows"]),
                    ),
                    ("filtered_percent", &number(child.get("filtered"))),
                    (
                        "total_cost",
                        &first(&["query_cost", "sort_cost", "prefix_cost", "cost"]),
                    ),
                ],
            );
            self.mysql(child, depth + 1);
        }
    }

    /// Plain `EXPLAIN` rows, which carry no tree.
    fn mysql_rows(&mut self, rows: &Value) {
        for row in rows.as_array().into_iter().flatten() {
            let access = row["access_type"].as_str().map(mysql_access);
            self.push(
                0,
                &[
                    ("operation", &json!(access.unwrap_or("Unknown"))),
                    ("relation", &row["table"]),
                    ("index", &row["key"]),
                    ("detail", &row["extra"]),
                    ("estimated_rows", &row["rows"]),
                    ("filtered_percent", &row["filtered"]),
                ],
            );
        }
    }

    /// SQLite describes each step in words and reports no estimates.
    fn sqlite(&mut self, rows: &Value) {
        let mut depths = HashMap::new();
        for row in rows.as_array().into_iter().flatten() {
            let depth = depths
                .get(&row["parent"].as_i64())
                .map_or(0, |parent: &usize| parent + 1);
            depths.insert(row["id"].as_i64(), depth);
            self.push(depth, &[("operation", &row["detail"])]);
        }
    }
}

/// MySQL writes costs as text (`"12.34"`), MariaDB as numbers.
fn number(value: Option<&Value>) -> Value {
    match value {
        Some(Value::String(text)) => text.parse::<f64>().map_or(Value::Null, |n| json!(n)),
        Some(value) => value.clone(),
        None => Value::Null,
    }
}

/// The names Visual Explain shows, so a user and an assistant can compare notes.
fn mysql_access(access: &str) -> &str {
    match access {
        "ALL" => "Full Table Scan",
        "index" => "Index Scan",
        "range" => "Range Scan",
        "ref" => "Index Lookup",
        "eq_ref" => "Unique Index Lookup",
        "const" | "system" => "Const Lookup",
        "fulltext" => "Fulltext Search",
        other => other,
    }
}

#[cfg(test)]
mod tests;
