//! Storage for local foreign key relationships (see [`crate::local_relationships`]).
//!
//! One sidecar file per saved connection under `local_relationships/` in the
//! config directory. Every change rereads the file and replaces it atomically;
//! a file that cannot be read or parsed is reported and never overwritten.

use super::productivity::{atomic_write, validate_storage_key};
use crate::local_relationships::{
    self, LocalRelationshipInput, StoredLocalRelationships,
};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const LOCAL_RELATIONSHIPS_DIR: &str = "local_relationships";

/// Serializes read-change-write cycles so concurrent saves cannot drop each
/// other's changes.
static UPDATE_LOCK: Mutex<()> = Mutex::new(());

pub fn relationships_path(config_dir: &Path, connection_id: &str) -> Result<PathBuf, String> {
    validate_storage_key(connection_id)?;
    Ok(config_dir
        .join(LOCAL_RELATIONSHIPS_DIR)
        .join(format!("{connection_id}.json")))
}

pub fn load(config_dir: &Path, connection_id: &str) -> Result<StoredLocalRelationships, String> {
    let path = relationships_path(config_dir, connection_id)?;
    let contents = match fs::read_to_string(&path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Ok(StoredLocalRelationships::default())
        }
        Err(error) => return Err(unreadable(&path, &error.to_string())),
    };
    local_relationships::parse_document(&contents).map_err(|error| unreadable(&path, &error))
}

fn unreadable(path: &Path, error: &str) -> String {
    format!(
        "The local relationships file {} could not be read and was left unchanged: {error}",
        path.display()
    )
}

fn update(
    config_dir: &Path,
    connection_id: &str,
    change: impl FnOnce(&mut StoredLocalRelationships) -> Result<(), String>,
) -> Result<StoredLocalRelationships, String> {
    let _guard = UPDATE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut stored = load(config_dir, connection_id)?;
    change(&mut stored)?;
    let path = relationships_path(config_dir, connection_id)?;
    let contents = local_relationships::serialize_stored(&stored)?;
    atomic_write(&path, contents.as_bytes()).map_err(|error| {
        format!(
            "Could not save local relationships to {}: {error}",
            path.display()
        )
    })?;
    Ok(stored)
}

pub fn create(
    config_dir: &Path,
    connection_id: &str,
    relationship: LocalRelationshipInput,
) -> Result<StoredLocalRelationships, String> {
    update(config_dir, connection_id, |stored| {
        local_relationships::create_relationship(stored, relationship).map(|_| ())
    })
}

pub fn update_item(
    config_dir: &Path,
    connection_id: &str,
    id: &str,
    relationship: LocalRelationshipInput,
) -> Result<StoredLocalRelationships, String> {
    update(config_dir, connection_id, |stored| {
        local_relationships::update_relationship(stored, id, relationship).map(|_| ())
    })
}

pub fn delete(
    config_dir: &Path,
    connection_id: &str,
    id: &str,
) -> Result<StoredLocalRelationships, String> {
    update(config_dir, connection_id, |stored| {
        local_relationships::delete_relationship(stored, id)
    })
}

/// Delete the local relationships file of a connection that was deleted.
pub fn remove_for_connection(config_dir: &Path, connection_id: &str) -> Result<(), String> {
    let _guard = UPDATE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = relationships_path(config_dir, connection_id)?;
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!(
            "Could not remove local relationships {}: {error}",
            path.display()
        )),
    }
}

#[cfg(test)]
#[path = "local_relationships_tests.rs"]
mod tests;

