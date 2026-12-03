use laravel::inertia::{self, Props, props};
use laravel::prelude::*;
use serde_json::json;

use crate::models::User;

const QUOTES: [(&str, &str); 4] = [
    ("Simplicity is the ultimate sophistication.", "Leonardo da Vinci"),
    ("Make it work, make it right, make it fast.", "Kent Beck"),
    ("Well begun is half done.", "Aristotle"),
    ("He who is contented is rich.", "Laozi"),
];

pub struct HandleInertiaRequests;

impl inertia::Middleware for HandleInertiaRequests {
    async fn share(&self, request: &Request) -> laravel::Result<Props> {
        let user: Option<User> = request.user().await?;
        let (message, author) = QUOTES[usize::from(laravel::str::uuid().as_bytes()[0]) % QUOTES.len()];

        Ok(props! {
            name => laravel::config().app.name.clone(),
            quote => json!({ "message": message, "author": author }),
            auth => json!({ "user": user }),
        })
    }
}
