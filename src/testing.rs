use laravel::Application;
use laravel::foundation::ApplicationBuilder;

/// Create a fresh application for tests, reading `.env.testing` or `.env` with the overrides below.
pub fn create() -> Application {
    configure().create()
}

pub fn configure() -> ApplicationBuilder {
    let state = std::env::temp_dir().join("server-panel-tests");
    let _ = std::fs::create_dir_all(&state);
    crate::configure()
        .for_testing(env!("CARGO_MANIFEST_DIR"))
        .with_envs([
            ("APP_ENV", "testing"),
            ("APP_DEBUG", "true"),
            // ponytail: no refresh_database(): in laravel-rust 0.1.4 it panics on Windows for every SQLite database
            // (an absolute path becomes an unparseable URL), so each test migrates its own in-memory one
            ("DATABASE_URL", "sqlite::memory:"),
            ("BCRYPT_ROUNDS", "4"),
            ("BROADCAST_CONNECTION", "discard"),
            ("CACHE_STORE", "memory"),
            ("INERTIA_SSR", "false"),
            ("MAIL_MAILER", "log"),
            ("QUEUE_CONNECTION", "sync"),
            ("SESSION_DRIVER", "memory"),
            // never the real ssh config, notification targets or WhatsApp session
            (
                "PANEL_SSH_CONFIG",
                concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/ssh_config"),
            ),
            ("PANEL_WA_TO", ""),
            ("PANEL_NOTIFY_MAIL", ""),
            ("PANEL_NOTIFY_URL", ""),
        ])
        .with_env("PANEL_STATE_DIR", state.display().to_string())
}
