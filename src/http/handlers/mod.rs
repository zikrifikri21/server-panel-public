pub mod auth;
pub mod files;
pub mod hooks;
pub mod pages;
pub mod servers;
pub mod settings;
pub mod transfers;
pub mod tty;

use crate::models::User;
use crate::services::ssh::Ssh;

/// SSH with the secrets this user saved.
pub fn ssh(user: &User) -> Ssh {
    Ssh { user: Some(user.id) }
}
