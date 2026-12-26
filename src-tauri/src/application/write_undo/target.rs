//! What the table of a write looks like, and whether its rows can be put
//! back. The same rules hold when the write is captured and when it is undone.

use std::collections::BTreeMap;

use serde::Deserialize;

use super::super::dml_preview::number;
use super::super::dml_preview::render::target_facts_query;
use super::sql::{key_columns, literal, table_name};
use super::{Stop, Transaction};
use crate::ai_undo::{NoUndo, Table};

/// Settings that change how a value is written as text or read from it.
pub const SETTINGS: [&str; 7] = [
    "DateStyle",
    "IntervalStyle",
    "TimeZone",
    "bytea_output",
    "extra_float_digits",
    "lc_monetary",
    "search_path",
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Layout {
    #[serde(flatten)]
    table: Table,
    kind: String,
    temporary: bool,
    /// Tables below this one, and whether one of them is not a plain table.
    children: u64,
    foreign_parts: bool,
    /// Up to version 12, PostgreSQL marks a partition's copy of a trigger as
    /// internal, and the facts query does not count those.
    copied_triggers: bool,
    /// A foreign key deletes or changes other rows when a row here goes.
    cascade_delete: bool,
    /// The columns whose change a foreign key passes on to other rows.
    cascade_update: Vec<String>,
    /// Columns of a unique index a foreign key could use. PostgreSQL takes a
    /// stronger lock on a row when one of them changes.
    referenceable: Vec<String>,
    /// The unique indexes PostgreSQL checks with every row it writes.
    uniques: Vec<Vec<String>>,
    /// `ON CONFLICT`, which the undo of a delete uses, refuses these.
    deferrable_unique: bool,
    isolation: String,
    settings: BTreeMap<String, String>,
}

pub struct Target {
    pub table: Table,
    pub settings: BTreeMap<String, String>,
    pub uniques: Vec<Vec<String>>,
    referenceable: Vec<String>,
}

impl Target {
    /// The lock an `UPDATE` of these columns takes itself. A weaker one would
    /// have to be upgraded, which can deadlock with another transaction.
    pub fn update_lock(&self, assigned: &[String]) -> &'static str {
        if assigned.iter().any(|c| self.referenceable.contains(c)) {
            "FOR UPDATE"
        } else {
            "FOR NO KEY UPDATE"
        }
    }
}

/// Which table to look at.
pub enum Which<'a> {
    /// As the statement names it, resolved like the statement itself.
    Named(&'a str),
    Oid(u32),
}

pub enum Write<'a> {
    Update { assigned: &'a [String] },
    Delete,
}

/// Reads the table and refuses the ones whose rows cannot be put back.
/// `columns` are the ones the statement uses.
pub async fn inspect(
    transaction: &mut Transaction<'_>,
    which: Which<'_>,
    write: &Write<'_>,
    columns: &[String],
) -> Result<Target, Stop> {
    let result = transaction.run(&layout_query(&which), None).await?;
    let layout = result
        .rows
        .first()
        .and_then(|row| row.first())
        .and_then(|value| value.as_str())
        .ok_or(NoUndo::UnsupportedTable)?;
    let layout: Layout = serde_json::from_str(layout)
        .map_err(|_| "The driver returned a table layout that cannot be read".to_string())?;
    check(&layout, write)?;

    let mut columns = columns.to_vec();
    columns.extend(key_columns(&layout.table).iter().map(|c| c.name.clone()));
    let facts = transaction
        .run(
            &target_facts_query(&table_name(&layout.table), &columns),
            None,
        )
        .await?;
    let facts = facts.rows.first().ok_or(NoUndo::UnsupportedTable)?;
    let count = |at: usize| {
        facts
            .get(at)
            .and_then(number)
            .ok_or_else(|| "The driver returned table facts that cannot be read".to_string())
    };
    if count(1)? > 0 {
        return Err(NoUndo::Triggers.into());
    }
    if count(2)? > 0 {
        return Err(NoUndo::Rules.into());
    }
    if count(4)? > 0 {
        return Err(NoUndo::RowSecurity.into());
    }
    if facts.get(3).is_some_and(|odd| !odd.is_null()) {
        return Err(NoUndo::UnsupportedColumnType.into());
    }
    Ok(Target {
        table: layout.table,
        settings: layout.settings,
        uniques: layout.uniques,
        referenceable: layout.referenceable,
    })
}

fn check(layout: &Layout, write: &Write<'_>) -> Result<(), NoUndo> {
    let partitioned = layout.kind == "p";
    if !(partitioned || layout.kind == "r")
        || layout.temporary
        || layout.foreign_parts
        // A row of an inheriting table would come back in the wrong one.
        || (!partitioned && layout.children > 0)
    {
        return Err(NoUndo::UnsupportedTable);
    }
    let keys = key_columns(&layout.table);
    if keys.is_empty() {
        return Err(NoUndo::NoPrimaryKey);
    }
    if layout.copied_triggers {
        return Err(NoUndo::Triggers);
    }
    match write {
        Write::Update { assigned } => {
            // The parser lowercases every letter of a name without quotes,
            // PostgreSQL only the ASCII ones.
            let known = |name: &String| layout.table.columns.iter().any(|c| c.name == *name);
            if !assigned.iter().all(known) {
                return Err(NoUndo::UnknownColumn);
            }
            if keys.iter().any(|key| assigned.contains(&key.name)) {
                return Err(NoUndo::KeyChanged);
            }
            if assigned.iter().any(|c| layout.cascade_update.contains(c))
                // An update can move a row to another partition, which older
                // servers do with a delete.
                || (partitioned && layout.cascade_delete)
            {
                return Err(NoUndo::Cascade);
            }
        }
        Write::Delete if layout.cascade_delete => return Err(NoUndo::Cascade),
        Write::Delete if layout.deferrable_unique => return Err(NoUndo::DeferrableUnique),
        Write::Delete => {}
    }
    let setting = |name: &str| layout.settings.get(name).map(String::as_str);
    let lossless = setting("DateStyle").is_some_and(|style| style.starts_with("ISO"))
        && setting("IntervalStyle").is_some_and(|style| style != "sql_standard")
        && setting("extra_float_digits")
            .and_then(|digits| digits.parse::<i32>().ok())
            .is_some_and(|digits| digits >= 1);
    // In the stricter isolation levels the read before the write fixes the
    // snapshot, so the write could fail where it would not have on its own.
    if !lossless || layout.isolation != "read committed" {
        return Err(NoUndo::SessionSettings);
    }
    Ok(())
}

fn layout_query(which: &Which<'_>) -> String {
    let table = match which {
        Which::Named(name) => format!("pg_catalog.to_regclass({})", literal(name)),
        Which::Oid(oid) => format!("{oid}::pg_catalog.oid"),
    };
    let settings: Vec<String> = SETTINGS
        .iter()
        .map(|name| format!("'{name}', pg_catalog.current_setting('{name}')"))
        .collect();
    let settings = settings.join(", ");
    format!(
        "WITH RECURSIVE tree(oid) AS ( \
           SELECT c.oid FROM pg_catalog.pg_class c WHERE c.oid OPERATOR(pg_catalog.=) {table} \
           UNION \
           SELECT i.inhrelid FROM pg_catalog.pg_inherits i \
           JOIN tree ON i.inhparent OPERATOR(pg_catalog.=) tree.oid) \
         SELECT pg_catalog.json_build_object( \
           'oid', c.oid::pg_catalog.int8, \
           'database', pg_catalog.current_database(), \
           'schema', n.nspname, \
           'name', c.relname, \
           'kind', c.relkind::pg_catalog.text, \
           'temporary', c.relpersistence OPERATOR(pg_catalog.=) 't', \
           'children', (SELECT pg_catalog.count(*) FROM tree) OPERATOR(pg_catalog.-) 1, \
           'foreignParts', EXISTS (SELECT 1 FROM tree \
             JOIN pg_catalog.pg_class p ON p.oid OPERATOR(pg_catalog.=) tree.oid \
             WHERE p.relkind::pg_catalog.text NOT IN ('r', 'p')), \
           'copiedTriggers', EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t \
             JOIN tree ON t.tgrelid OPERATOR(pg_catalog.=) tree.oid \
             WHERE t.tgisinternal AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k \
               WHERE k.oid OPERATOR(pg_catalog.=) t.tgconstraint \
               AND k.contype::pg_catalog.text IN ('f', 'p', 'u', 'x'))), \
           'cascadeDelete', EXISTS (SELECT 1 FROM pg_catalog.pg_constraint f \
             JOIN tree ON f.confrelid OPERATOR(pg_catalog.=) tree.oid \
             WHERE f.contype::pg_catalog.text IN ('f') \
             AND f.confdeltype::pg_catalog.text NOT IN ('a', 'r')), \
           'cascadeUpdate', (SELECT COALESCE(pg_catalog.json_agg(DISTINCT \
             a.attname::pg_catalog.text), '[]') FROM pg_catalog.pg_constraint f \
             JOIN tree ON f.confrelid OPERATOR(pg_catalog.=) tree.oid \
             JOIN pg_catalog.pg_attribute a ON a.attrelid OPERATOR(pg_catalog.=) f.confrelid \
             AND a.attnum OPERATOR(pg_catalog.=) ANY (f.confkey) \
             WHERE f.contype::pg_catalog.text IN ('f') \
             AND f.confupdtype::pg_catalog.text NOT IN ('a', 'r')), \
           'referenceable', (SELECT COALESCE(pg_catalog.json_agg(DISTINCT \
             a.attname::pg_catalog.text), '[]') FROM pg_catalog.pg_index i \
             JOIN tree ON i.indrelid OPERATOR(pg_catalog.=) tree.oid \
             CROSS JOIN LATERAL pg_catalog.generate_series(0, \
               i.indnkeyatts OPERATOR(pg_catalog.-) 1) AS k(at) \
             JOIN pg_catalog.pg_attribute a ON a.attrelid OPERATOR(pg_catalog.=) i.indrelid \
             AND a.attnum OPERATOR(pg_catalog.=) i.indkey[k.at] \
             WHERE i.indisunique AND i.indexprs IS NULL AND i.indpred IS NULL), \
           'uniques', (SELECT COALESCE(pg_catalog.json_agg(u.names), '[]') FROM ( \
             SELECT (SELECT pg_catalog.json_agg(a.attname ORDER BY k.at) \
               FROM pg_catalog.generate_series(0, \
                 i.indnkeyatts OPERATOR(pg_catalog.-) 1) AS k(at) \
               JOIN pg_catalog.pg_attribute a ON a.attrelid OPERATOR(pg_catalog.=) i.indrelid \
               AND a.attnum OPERATOR(pg_catalog.=) i.indkey[k.at]) AS names \
             FROM pg_catalog.pg_index i WHERE i.indrelid OPERATOR(pg_catalog.=) c.oid \
             AND i.indisunique AND i.indimmediate \
             AND i.indexprs IS NULL AND i.indpred IS NULL) u), \
           'deferrableUnique', EXISTS (SELECT 1 FROM pg_catalog.pg_index i \
             JOIN tree ON i.indrelid OPERATOR(pg_catalog.=) tree.oid \
             WHERE (i.indisunique OR i.indisexclusion) AND NOT i.indimmediate), \
           'columns', (SELECT pg_catalog.json_agg(pg_catalog.json_build_object( \
             'name', a.attname, \
             'typeSchema', tn.nspname, \
             'typeName', ty.typname, \
             'typeModifier', a.atttypmod, \
             'generated', a.attgenerated::pg_catalog.text OPERATOR(pg_catalog.<>) '', \
             'key', (SELECT pg_catalog.array_position(k.conkey, a.attnum) \
               FROM pg_catalog.pg_constraint k \
               WHERE k.conrelid OPERATOR(pg_catalog.=) c.oid \
               AND k.contype::pg_catalog.text IN ('p') AND NOT k.condeferrable)) \
             ORDER BY a.attnum) \
             FROM pg_catalog.pg_attribute a \
             JOIN pg_catalog.pg_type ty ON ty.oid OPERATOR(pg_catalog.=) a.atttypid \
             JOIN pg_catalog.pg_namespace tn ON tn.oid OPERATOR(pg_catalog.=) ty.typnamespace \
             WHERE a.attrelid OPERATOR(pg_catalog.=) c.oid \
             AND a.attnum OPERATOR(pg_catalog.>) 0 AND NOT a.attisdropped), \
           'isolation', pg_catalog.current_setting('transaction_isolation'), \
           'settings', pg_catalog.json_build_object({settings}))::pg_catalog.text \
         FROM pg_catalog.pg_class c \
         JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace \
         WHERE c.oid OPERATOR(pg_catalog.=) {table}"
    )
}
