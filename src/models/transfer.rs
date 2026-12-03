use laravel::model::model;
use laravel::time::Timestamp;

/// A server-to-server copy running in tmux on the source host (see http/handlers/transfers.rs).
#[model]
pub struct Transfer {
    pub id: i64,
    pub source_host: String,
    pub source_path: String,
    pub dest_host: String,
    pub dest_path: String,
    pub session: String,
    #[default]
    pub status: String,
    #[default]
    pub progress: i32,
    #[default]
    pub detail: Option<String>,
    #[default]
    pub exit_code: Option<i32>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
