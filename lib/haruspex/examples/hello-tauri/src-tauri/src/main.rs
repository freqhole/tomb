mod runtime;
mod shell;

fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn,haruspex=info")),
        )
        .with_file(true)
        .with_line_number(true)
        .init();
    shell::run();
}
