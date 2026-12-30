mod engine;
mod lookup;
mod rules;
mod script;
mod select;
mod value;

use crate::drivers::driver_trait::{DatabaseDriver, DriverCapabilities, SqlDialect};
use crate::dump_utils::DumpDialect;

fn capabilities(driver: &str) -> DriverCapabilities {
    let mysql = crate::drivers::mysql::MysqlDriver::new();
    let sqlite = crate::drivers::sqlite::SqliteDriver::new();
    match driver {
        "mysql" => mysql.manifest().capabilities.clone(),
        "sqlite" => sqlite.manifest().capabilities.clone(),
        // The PostgreSQL plugin, as far as SQL is concerned.
        _ => DriverCapabilities {
            sql_dialect: Some(SqlDialect::Postgres),
            identifier_quote: "\"".to_string(),
            schemas: true,
            ..sqlite.manifest().capabilities.clone()
        },
    }
}

fn dialect(driver: &str) -> DumpDialect {
    DumpDialect::from_capabilities(driver, &capabilities(driver))
}
