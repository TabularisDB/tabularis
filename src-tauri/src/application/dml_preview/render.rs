//! Builds the preview `SELECT` from a parsed statement.
//!
//! Every operator is written as `OPERATOR(pg_catalog.op)` and every function
//! as `pg_catalog.fn`, so resolution cannot reach a user-defined operator or
//! function, whatever the search path or the column types are. Built-in
//! operators can still apply to a type outside `pg_catalog` through an
//! implicit cast (`citext` to `text` compares case-sensitively), so the
//! `target_facts_query` preflight rejects referenced columns of such types.

use super::statement::{BinaryOp, Expr, Rejection, Statement, Target};

/// The column that carries the count on every row of the preview result.
const COUNT_COLUMN: &str = "matching_rows";

/// Labels added to each assigned column in an `UPDATE` preview.
pub const CURRENT_SUFFIX: &str = " (current)";
pub const PROPOSED_SUFFIX: &str = " (proposed)";

/// The `SELECT` that counts the rows a statement targets and shows a sample of
/// them, plus how the sample's leading columns pair up for an `UPDATE`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewQuery {
    pub sql: String,
    /// Assigned column names, in `SET` order. Sample columns `2i` and
    /// `2i + 1` hold the current and proposed value of column `i`.
    pub assigned_columns: Vec<String>,
    /// False when the statement has no `WHERE` and targets every row.
    pub has_filter: bool,
}

/// One statement returns the exact count and at most `limit` rows, so both
/// come from the same snapshot: every `execute_read_only_query` call is its
/// own transaction, and a second one could already see other rows.
///
/// The count is the first column of every row. With no matching row the
/// `LEFT JOIN` still returns one, with the count `0` and an empty sample.
pub fn build(statement: &Statement, limit: u32) -> Result<PreviewQuery, Rejection> {
    let target = statement.target();
    let mut sample = String::from("SELECT ");
    let mut assigned_columns = Vec::new();
    let filter = match statement {
        Statement::Update {
            assignments,
            filter,
            ..
        } => {
            for assignment in assignments {
                let name = &assignment.column.0;
                sample.push_str(&quote(name));
                sample.push_str(" AS ");
                sample.push_str(&quote(&format!("{name}{CURRENT_SUFFIX}")));
                sample.push_str(", ");
                sample.push_str(&expr(&assignment.value, target)?);
                sample.push_str(" AS ");
                sample.push_str(&quote(&format!("{name}{PROPOSED_SUFFIX}")));
                sample.push_str(", ");
                assigned_columns.push(name.clone());
            }
            filter
        }
        Statement::Delete { filter, .. } => filter,
    };
    let range = target.alias.as_ref().unwrap_or(&target.table);
    sample.push_str(&quote(&range.0));

    let source = source(target, filter.as_ref())?;
    let count = quote(COUNT_COLUMN);
    Ok(PreviewQuery {
        sql: format!(
            "SELECT \"counted\".{count}, \"sample\".* \
             FROM (SELECT pg_catalog.count(*) AS {count} FROM {source}) AS \"counted\" \
             LEFT JOIN ({sample}.* FROM {source} LIMIT {limit}) AS \"sample\" ON TRUE"
        ),
        assigned_columns,
        has_filter: filter.is_some(),
    })
}

/// The target and the `WHERE` of a statement, as they follow `FROM`.
pub fn source(target: &Target, filter: Option<&Expr>) -> Result<String, Rejection> {
    let mut source = target_name(target);
    if let Some(alias) = &target.alias {
        source.push_str(" AS ");
        source.push_str(&quote(&alias.0));
    }
    if let Some(filter) = filter {
        source.push_str(" WHERE ");
        source.push_str(&expr(filter, target)?);
    }
    Ok(source)
}

pub fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn op(symbol: &str) -> String {
    format!(" OPERATOR(pg_catalog.{symbol}) ")
}

fn expr(e: &Expr, target: &Target) -> Result<String, Rejection> {
    Ok(match e {
        Expr::Column { qualifier, name } => match qualifier {
            None => quote(&name.0),
            Some(q) => {
                let own = target.alias.as_ref().unwrap_or(&target.table);
                if q != own {
                    return Err(Rejection::ForeignQualifier(format!("{}.{}", q.0, name.0)));
                }
                format!("{}.{}", quote(&q.0), quote(&name.0))
            }
        },
        Expr::Number(n) => n.clone(),
        Expr::String(s) => format!("'{}'", s.replace('\'', "''")),
        Expr::Bool(true) => "TRUE".into(),
        Expr::Bool(false) => "FALSE".into(),
        Expr::Null => "NULL".into(),
        Expr::Negate(inner) => format!("(OPERATOR(pg_catalog.-) {})", expr(inner, target)?),
        Expr::Not(inner) => format!("(NOT {})", expr(inner, target)?),
        Expr::Binary { op: o, left, right } => {
            let l = expr(left, target)?;
            let r = expr(right, target)?;
            let joiner = match o {
                BinaryOp::Or => " OR ".to_string(),
                BinaryOp::And => " AND ".to_string(),
                BinaryOp::Eq => op("="),
                BinaryOp::NotEq => op("<>"),
                BinaryOp::Lt => op("<"),
                BinaryOp::LtEq => op("<="),
                BinaryOp::Gt => op(">"),
                BinaryOp::GtEq => op(">="),
                BinaryOp::Plus => op("+"),
                BinaryOp::Minus => op("-"),
                BinaryOp::Multiply => op("*"),
                BinaryOp::Divide => op("/"),
                BinaryOp::Modulo => op("%"),
                BinaryOp::Concat => op("||"),
            };
            format!("({l}{joiner}{r})")
        }
        Expr::IsNull {
            expr: inner,
            negated,
        } => format!(
            "({} IS {}NULL)",
            expr(inner, target)?,
            if *negated { "NOT " } else { "" }
        ),
        Expr::IsBool {
            expr: inner,
            value,
            negated,
        } => format!(
            "({} IS {}{})",
            expr(inner, target)?,
            if *negated { "NOT " } else { "" },
            if *value { "TRUE" } else { "FALSE" }
        ),
        // `x IN (a, b)` is defined as `x = a OR x = b`, NULL handling included.
        Expr::InList {
            expr: inner,
            list,
            negated,
        } => {
            let left = expr(inner, target)?;
            let mut parts = Vec::with_capacity(list.len());
            for item in list {
                parts.push(format!("({left}{}{})", op("="), expr(item, target)?));
            }
            let any = format!("({})", parts.join(" OR "));
            if *negated {
                format!("(NOT {any})")
            } else {
                any
            }
        }
        // `x BETWEEN a AND b` is defined as `x >= a AND x <= b`.
        Expr::Between {
            expr: inner,
            low,
            high,
            negated,
        } => {
            let x = expr(inner, target)?;
            let range = format!(
                "(({x}{}{}) AND ({x}{}{}))",
                op(">="),
                expr(low, target)?,
                op("<="),
                expr(high, target)?
            );
            if *negated {
                format!("(NOT {range})")
            } else {
                range
            }
        }
        Expr::Like {
            expr: inner,
            pattern,
            negated,
            case_insensitive,
        } => {
            let symbol = match (negated, case_insensitive) {
                (false, false) => "~~",
                (true, false) => "!~~",
                (false, true) => "~~*",
                (true, true) => "!~~*",
            };
            format!(
                "({}{}{})",
                expr(inner, target)?,
                op(symbol),
                expr(pattern, target)?
            )
        }
        Expr::Cast { expr: inner, to } => {
            let modifiers = if to.modifiers.is_empty() {
                String::new()
            } else {
                let list: Vec<String> = to.modifiers.iter().map(u32::to_string).collect();
                format!("({})", list.join(", "))
            };
            format!(
                "CAST({} AS pg_catalog.{}{modifiers})",
                expr(inner, target)?,
                to.catalog_name
            )
        }
        Expr::Call { function, args } => format!(
            "pg_catalog.{}({})",
            function.catalog_name(),
            list(args, target)?
        ),
        Expr::Coalesce(args) => format!("COALESCE({})", list(args, target)?),
    })
}

fn list(args: &[Expr], target: &Target) -> Result<String, Rejection> {
    let mut parts = Vec::with_capacity(args.len());
    for arg in args {
        parts.push(expr(arg, target)?);
    }
    Ok(parts.join(", "))
}

/// The statement's target, quoted as written.
pub fn target_name(target: &Target) -> String {
    match &target.schema {
        Some(schema) => format!("{}.{}", quote(&schema.0), quote(&target.table.0)),
        None => quote(&target.table.0),
    }
}

/// Relation kind, user trigger and rule counts, the referenced columns whose
/// type (through domains and arrays) is neither a `pg_catalog` type outside an
/// extension nor an enum, and whether row-level security applies to this
/// session, for `target`, resolved with the session's search path like the
/// statement itself.
///
/// A statement on a parent table also fires the row triggers of its children
/// and partitions, so those count too. PostgreSQL copies a partitioned table's
/// triggers to each partition under the same name and function: a copy is not
/// another trigger. Rules of a child do not apply to a statement on its parent.
pub fn target_facts_query(target: &str, columns: &[String]) -> String {
    let names: Vec<String> = columns.iter().map(|c| literal(c)).collect();
    format!(
        "SELECT c.relkind::text, \
         (WITH RECURSIVE tree(oid) AS ( \
            SELECT c.oid \
            UNION \
            SELECT i.inhrelid FROM pg_catalog.pg_inherits i \
            JOIN tree ON i.inhparent OPERATOR(pg_catalog.=) tree.oid) \
          SELECT pg_catalog.count(DISTINCT (t.tgname, t.tgfoid)) FROM pg_catalog.pg_trigger t \
          JOIN tree ON t.tgrelid OPERATOR(pg_catalog.=) tree.oid \
          WHERE NOT t.tgisinternal AND (t.tgrelid OPERATOR(pg_catalog.=) c.oid \
            OR (t.tgtype OPERATOR(pg_catalog.&) 1) OPERATOR(pg_catalog.=) 1))::int8, \
         (SELECT pg_catalog.count(*) FROM pg_catalog.pg_rewrite r \
          WHERE r.ev_class OPERATOR(pg_catalog.=) c.oid)::int8, \
         (SELECT pg_catalog.string_agg(pg_catalog.quote_ident(a.attname::text) \
            OPERATOR(pg_catalog.||) ' (' OPERATOR(pg_catalog.||) \
            pg_catalog.format_type(a.atttypid, a.atttypmod) OPERATOR(pg_catalog.||) ')', \
            ', ' ORDER BY a.attnum) \
          FROM pg_catalog.pg_attribute a \
          WHERE a.attrelid OPERATOR(pg_catalog.=) c.oid AND NOT a.attisdropped \
          AND a.attname OPERATOR(pg_catalog.=) ANY (ARRAY[{}]::pg_catalog.name[]) \
          AND EXISTS ( \
            WITH RECURSIVE ty(oid) AS ( \
              SELECT a.atttypid \
              UNION \
              SELECT CASE WHEN t.typtype OPERATOR(pg_catalog.=) 'd' THEN t.typbasetype ELSE t.typelem END \
              FROM pg_catalog.pg_type t JOIN ty ON t.oid OPERATOR(pg_catalog.=) ty.oid \
              WHERE t.typtype OPERATOR(pg_catalog.=) 'd' \
              OR (t.typcategory OPERATOR(pg_catalog.=) 'A' AND t.typelem OPERATOR(pg_catalog.<>) 0)) \
            SELECT 1 FROM ty JOIN pg_catalog.pg_type t ON t.oid OPERATOR(pg_catalog.=) ty.oid \
            WHERE t.typtype OPERATOR(pg_catalog.<>) 'd' AND t.typcategory OPERATOR(pg_catalog.<>) 'A' \
            AND t.typtype OPERATOR(pg_catalog.<>) 'e' \
            AND (t.typnamespace OPERATOR(pg_catalog.<>) 'pg_catalog'::pg_catalog.regnamespace \
              OR EXISTS (SELECT 1 FROM pg_catalog.pg_depend d \
                WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_type'::pg_catalog.regclass \
                AND d.objid OPERATOR(pg_catalog.=) t.oid AND d.deptype OPERATOR(pg_catalog.=) 'e')))), \
         pg_catalog.row_security_active(c.oid)::int4 \
         FROM pg_catalog.pg_class c \
         WHERE c.oid OPERATOR(pg_catalog.=) pg_catalog.to_regclass({})",
        names.join(", "),
        literal(target)
    )
}

/// Safe with `standard_conforming_strings` on or off.
pub fn literal(value: &str) -> String {
    let quoted = value.replace('\'', "''");
    if quoted.contains('\\') {
        format!("E'{}'", quoted.replace('\\', "\\\\"))
    } else {
        format!("'{quoted}'")
    }
}
