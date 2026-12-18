//! Local foreign key relationships defined by the user in workspace metadata.
//!
//! Relationships live in a versioned sidecar document per connection next to
//! the app's other local data. They never create or modify physical database
//! constraints and never execute DDL.

use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use uuid::Uuid;

/// Identifies the sidecar format inside the JSON document.
pub const LOCAL_RELATIONSHIPS_FORMAT: &str = "tabularis-local-relationships";
/// The only format version this build reads and writes.
pub const LOCAL_RELATIONSHIPS_VERSION: u32 = 1;
/// Longest identifier or label accepted, in characters.
pub const MAX_NAME_CHARS: usize = 512;
/// Most local relationships one connection document may hold.
pub const MAX_RELATIONSHIPS: usize = 10_000;

/// User-supplied payload for creating or updating a local relationship.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalRelationshipInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_schema: Option<String>,
    pub source_table: String,
    pub source_column: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_schema: Option<String>,
    pub target_table: String,
    pub target_column: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// Persisted local relationship record.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalRelationship {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_schema: Option<String>,
    pub source_table: String,
    pub source_column: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_schema: Option<String>,
    pub target_table: String,
    pub target_column: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// What is stored locally and returned to the frontend for one connection.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredLocalRelationships {
    pub relationships: Vec<LocalRelationship>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawDocument {
    format: String,
    version: u32,
    #[serde(default)]
    relationships: Vec<LocalRelationship>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DocumentOut<'a> {
    format: &'a str,
    version: u32,
    relationships: &'a [LocalRelationship],
}

fn check_length(field: &str, value: &str, max: usize) -> Result<(), String> {
    if value.chars().count() > max {
        return Err(format!("{field} is longer than {max} characters"));
    }
    Ok(())
}

fn normalize_optional(value: Option<String>, field: &str) -> Result<Option<String>, String> {
    let Some(raw) = value else {
        return Ok(None);
    };
    let trimmed = raw.trim().to_string();
    if trimmed.is_empty() {
        return Ok(None);
    }
    check_length(field, &trimmed, MAX_NAME_CHARS)?;
    Ok(Some(trimmed))
}

fn normalize_required(value: String, field: &str) -> Result<String, String> {
    let trimmed = value.trim().to_string();
    if trimmed.is_empty() {
        return Err(format!("{field} cannot be empty"));
    }
    check_length(field, &trimmed, MAX_NAME_CHARS)?;
    Ok(trimmed)
}

pub fn normalize_input(input: LocalRelationshipInput) -> Result<LocalRelationshipInput, String> {
    let normalized = LocalRelationshipInput {
        database: normalize_optional(input.database, "database")?,
        source_schema: normalize_optional(input.source_schema, "sourceSchema")?,
        source_table: normalize_required(input.source_table, "sourceTable")?,
        source_column: normalize_required(input.source_column, "sourceColumn")?,
        target_schema: normalize_optional(input.target_schema, "targetSchema")?,
        target_table: normalize_required(input.target_table, "targetTable")?,
        target_column: normalize_required(input.target_column, "targetColumn")?,
        name: normalize_optional(input.name, "name")?,
    };

    if normalized.source_schema == normalized.target_schema
        && normalized.source_table == normalized.target_table
        && normalized.source_column == normalized.target_column
    {
        return Err("Source and target column cannot be identical".to_string());
    }

    Ok(normalized)
}

fn relationship_key(
    database: &Option<String>,
    source_schema: &Option<String>,
    source_table: &str,
    source_column: &str,
    target_schema: &Option<String>,
    target_table: &str,
    target_column: &str,
) -> (
    Option<String>,
    Option<String>,
    String,
    String,
    Option<String>,
    String,
    String,
) {
    (
        database.clone(),
        source_schema.clone(),
        source_table.to_string(),
        source_column.to_string(),
        target_schema.clone(),
        target_table.to_string(),
        target_column.to_string(),
    )
}

fn input_key(
    input: &LocalRelationshipInput,
) -> (
    Option<String>,
    Option<String>,
    String,
    String,
    Option<String>,
    String,
    String,
) {
    relationship_key(
        &input.database,
        &input.source_schema,
        &input.source_table,
        &input.source_column,
        &input.target_schema,
        &input.target_table,
        &input.target_column,
    )
}

fn record_key(
    record: &LocalRelationship,
) -> (
    Option<String>,
    Option<String>,
    String,
    String,
    Option<String>,
    String,
    String,
) {
    relationship_key(
        &record.database,
        &record.source_schema,
        &record.source_table,
        &record.source_column,
        &record.target_schema,
        &record.target_table,
        &record.target_column,
    )
}

fn sort_relationships(relationships: &mut [LocalRelationship]) {
    relationships.sort_by(|left, right| {
        left.database
            .cmp(&right.database)
            .then_with(|| left.source_schema.cmp(&right.source_schema))
            .then_with(|| left.source_table.cmp(&right.source_table))
            .then_with(|| left.source_column.cmp(&right.source_column))
            .then_with(|| left.target_schema.cmp(&right.target_schema))
            .then_with(|| left.target_table.cmp(&right.target_table))
            .then_with(|| left.target_column.cmp(&right.target_column))
            .then_with(|| left.id.cmp(&right.id))
    });
}

/// Parse a stored document. Unknown fields, another format or a newer version
/// are rejected rather than guessed at.
pub fn parse_document(contents: &str) -> Result<StoredLocalRelationships, String> {
    let raw: RawDocument = serde_json::from_str(contents)
        .map_err(|error| format!("Invalid local relationships document: {error}"))?;
    if raw.format != LOCAL_RELATIONSHIPS_FORMAT {
        return Err(format!(
            "Invalid local relationships document: expected format \"{LOCAL_RELATIONSHIPS_FORMAT}\", found \"{}\"",
            raw.format
        ));
    }
    if raw.version != LOCAL_RELATIONSHIPS_VERSION {
        return Err(format!(
            "Unsupported local relationships version {}; this version of Tabularis supports version {LOCAL_RELATIONSHIPS_VERSION}",
            raw.version
        ));
    }
    if raw.relationships.len() > MAX_RELATIONSHIPS {
        return Err(format!(
            "Local relationships document has {} entries, exceeding the limit of {MAX_RELATIONSHIPS}",
            raw.relationships.len()
        ));
    }

    let mut seen_ids = HashSet::new();
    let mut seen_keys = HashSet::new();
    let mut relationships = Vec::with_capacity(raw.relationships.len());

    for entry in raw.relationships {
        let id = normalize_required(entry.id, "id")?;
        if !seen_ids.insert(id.clone()) {
            return Err(format!("Duplicate local relationship id \"{id}\""));
        }
        let normalized = normalize_input(LocalRelationshipInput {
            database: entry.database,
            source_schema: entry.source_schema,
            source_table: entry.source_table,
            source_column: entry.source_column,
            target_schema: entry.target_schema,
            target_table: entry.target_table,
            target_column: entry.target_column,
            name: entry.name,
        })?;
        let key = input_key(&normalized);
        if !seen_keys.insert(key) {
            return Err("Duplicate local relationship mapping in document".to_string());
        }
        let created_at = normalize_required(entry.created_at, "createdAt")?;
        let updated_at = normalize_required(entry.updated_at, "updatedAt")?;
        relationships.push(LocalRelationship {
            id,
            database: normalized.database,
            source_schema: normalized.source_schema,
            source_table: normalized.source_table,
            source_column: normalized.source_column,
            target_schema: normalized.target_schema,
            target_table: normalized.target_table,
            target_column: normalized.target_column,
            name: normalized.name,
            created_at,
            updated_at,
        });
    }

    sort_relationships(&mut relationships);
    Ok(StoredLocalRelationships { relationships })
}

pub fn serialize_stored(stored: &StoredLocalRelationships) -> Result<String, String> {
    let mut relationships = stored.relationships.clone();
    sort_relationships(&mut relationships);
    serde_json::to_string_pretty(&DocumentOut {
        format: LOCAL_RELATIONSHIPS_FORMAT,
        version: LOCAL_RELATIONSHIPS_VERSION,
        relationships: &relationships,
    })
    .map_err(|error| format!("Could not serialize local relationships: {error}"))
}

pub fn create_relationship(
    stored: &mut StoredLocalRelationships,
    input: LocalRelationshipInput,
) -> Result<LocalRelationship, String> {
    if stored.relationships.len() >= MAX_RELATIONSHIPS {
        return Err(format!(
            "A connection can hold at most {MAX_RELATIONSHIPS} local relationships"
        ));
    }
    let normalized = normalize_input(input)?;
    let key = input_key(&normalized);
    if stored
        .relationships
        .iter()
        .any(|existing| record_key(existing) == key)
    {
        return Err("A local relationship with the same source and target already exists".to_string());
    }

    let now = Utc::now().to_rfc3339();
    let created = LocalRelationship {
        id: Uuid::new_v4().to_string(),
        database: normalized.database,
        source_schema: normalized.source_schema,
        source_table: normalized.source_table,
        source_column: normalized.source_column,
        target_schema: normalized.target_schema,
        target_table: normalized.target_table,
        target_column: normalized.target_column,
        name: normalized.name,
        created_at: now.clone(),
        updated_at: now,
    };
    stored.relationships.push(created.clone());
    sort_relationships(&mut stored.relationships);
    Ok(created)
}

pub fn update_relationship(
    stored: &mut StoredLocalRelationships,
    id: &str,
    input: LocalRelationshipInput,
) -> Result<LocalRelationship, String> {
    let id = id.trim();
    if id.is_empty() {
        return Err("Local relationship id cannot be empty".to_string());
    }
    let normalized = normalize_input(input)?;
    let key = input_key(&normalized);

    if stored
        .relationships
        .iter()
        .any(|existing| existing.id != id && record_key(existing) == key)
    {
        return Err("A local relationship with the same source and target already exists".to_string());
    }

    let index = stored
        .relationships
        .iter()
        .position(|existing| existing.id == id)
        .ok_or_else(|| format!("Local relationship \"{id}\" was not found"))?;

    let now = Utc::now().to_rfc3339();
    let updated = LocalRelationship {
        id: stored.relationships[index].id.clone(),
        database: normalized.database,
        source_schema: normalized.source_schema,
        source_table: normalized.source_table,
        source_column: normalized.source_column,
        target_schema: normalized.target_schema,
        target_table: normalized.target_table,
        target_column: normalized.target_column,
        name: normalized.name,
        created_at: stored.relationships[index].created_at.clone(),
        updated_at: now,
    };
    stored.relationships[index] = updated.clone();
    sort_relationships(&mut stored.relationships);
    Ok(updated)
}

pub fn delete_relationship(stored: &mut StoredLocalRelationships, id: &str) -> Result<(), String> {
    let id = id.trim();
    if id.is_empty() {
        return Err("Local relationship id cannot be empty".to_string());
    }
    let before = stored.relationships.len();
    stored.relationships.retain(|existing| existing.id != id);
    if stored.relationships.len() == before {
        return Err(format!("Local relationship \"{id}\" was not found"));
    }
    Ok(())
}

