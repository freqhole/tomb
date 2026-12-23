mod runtime;
mod shell;

fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                tracing_subscriber::EnvFilter::new(
                    "warn,haruspex=debug,hello_cli=debug,hello_tauri=debug",
                )
            }),
        )
        .init();
    shell::run();
}
