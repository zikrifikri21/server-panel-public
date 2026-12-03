use std::process::ExitCode;

// mimalloc handles a server's many small, short-lived allocations across threads faster than the system allocator...
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

fn main() -> ExitCode {
    // ssh runs this binary as SSH_ASKPASS: answer its prompt with the stored password / passphrase and stop.
    if let Ok(secret) = std::env::var(app::services::ssh::ASKPASS_ENV) {
        println!("{secret}");
        return ExitCode::SUCCESS;
    }
    // .env, storage/ and scripts/ are relative to the project, and `mcp:serve` is started from anywhere, often inside
    // another project: its .env must never be read. A binary moved to another machine uses the working directory.
    let project = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    if project.join(".env").exists() {
        let _ = std::env::set_current_dir(project);
    }

    app::configure().run()
}
