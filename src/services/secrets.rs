//! Server passwords / key passphrases of a panel user, encrypted with APP_KEY, kept until forgotten. A passphrase is
//! stored per key file, so every host using that key unlocks at once.

use laravel::prelude::*;
use laravel::{cache, crypt};
use sha1::{Digest, Sha1};

use crate::services::ssh_config::Host;

fn key(user: Option<i64>, host: &Host) -> String {
    let of = host.identity.clone().unwrap_or_else(|| format!("host:{}", host.alias));
    let user = user.map(|id| id.to_string()).unwrap_or_default();
    format!("ssh-secret:{user}:{:x}", Sha1::digest(of.as_bytes()))
}

pub async fn get(user: Option<i64>, host: &Host) -> laravel::Result<Option<String>> {
    let value: Option<String> = cache::get(&key(user, host)).await?;
    value.map(|v| crypt::decrypt_string(&v)).transpose()
}

pub async fn has(user: Option<i64>, host: &Host) -> laravel::Result<bool> {
    cache::has(&key(user, host)).await
}

pub async fn put(user: Option<i64>, host: &Host, secret: &str) -> laravel::Result<()> {
    // the cache has no "forever": ten years
    cache::put(&key(user, host), crypt::encrypt_string(secret)?, 3650.days()).await?;
    Ok(())
}

pub async fn forget(user: Option<i64>, host: &Host) -> laravel::Result<()> {
    cache::forget(&key(user, host)).await?;
    Ok(())
}
