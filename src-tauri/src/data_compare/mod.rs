//! Row comparison of two tables, and the script that makes the target match
//! the source. Pure logic: no database and no transport.
//!
//! - [`rules`] decides, from the declared types of a pair of columns, how
//!   their values are compared.
//! - [`value`] holds one value read from a table and its canonical form. Two
//!   values are equal exactly when their canonical forms are.
//! - [`engine`] matches the rows of both sides by key as they arrive.
//! - [`select`] builds the `SELECT` each side is read with.
//! - [`literal`] writes a value in an SQL dialect.
//! - [`lookup`] finds rows of a table again by their keys.
//! - [`script`] writes the `DELETE`, `UPDATE` and `INSERT` statements.
//!
//! Reading the tables and serving the results is in
//! [`crate::application::data_compare`].

pub mod engine;
pub mod literal;
pub mod lookup;
pub mod model;
pub mod rules;
pub mod script;
pub mod select;
pub mod value;

#[cfg(test)]
mod tests;
