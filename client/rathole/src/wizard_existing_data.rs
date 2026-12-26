use super::*;
use grimoire::setup::{inspect_data_dir, DataDirReport, SetupService};

#[derive(Clone, Copy)]
pub(super) enum Continue {
    Form(usize),
    Run,
}

pub(super) struct Screen {
    report: DataDirReport,
    input: String,
    next: Continue,
    scroll: u16,
    mismatch: bool,
}

impl Screen {
    fn new(report: DataDirReport, next: Continue) -> Self {
        Self {
            report,
            input: String::new(),
            next,
            scroll: 0,
            mismatch: false,
        }
    }
}

pub(super) async fn inspect(app: &mut WizardApp, next: Continue) -> bool {
    let path = app.data_dir.trim();
    if path.is_empty() {
        app.status = Status::Failed("data dir is required".into());
        return false;
    }
    match inspect_data_dir(&app.config_path, Path::new(&expand_tilde(path))).await {
        Ok(report) => {
            if report.is_empty() {
                app.existing_data_confirmation = None;
                true
            } else if report.canonical_data_dir.to_str()
                == app.existing_data_confirmation.as_deref()
                && app.existing_data_confirmation.is_some()
            {
                true
            } else {
                app.existing_data_confirmation = None;
                app.status = Status::Editing;
                app.path_cycle = None;
                app.phase = Phase::ExistingData(Screen::new(report, next));
                false
            }
        }
        Err(error) => {
            app.status = Status::Failed(format!("could not inspect data dir: {error}"));
            false
        }
    }
}

pub(super) async fn handle_key(app: &mut WizardApp, code: KeyCode) {
    let Phase::ExistingData(screen) = &mut app.phase else {
        return;
    };
    match code {
        KeyCode::Esc => {
            app.existing_data_confirmation = None;
            app.selected = 0;
            app.status = Status::Editing;
            app.phase = Phase::Form;
        }
        KeyCode::Up => screen.scroll = screen.scroll.saturating_sub(1),
        KeyCode::Down => screen.scroll = screen.scroll.saturating_add(1),
        KeyCode::Backspace => {
            screen.input.pop();
            screen.mismatch = false;
        }
        KeyCode::Char(c) => {
            screen.input.push(c);
            screen.mismatch = false;
        }
        KeyCode::Enter => {
            if screen.report.canonical_data_dir.to_str() != Some(screen.input.as_str()) {
                screen.mismatch = true;
                return;
            }
            app.existing_data_confirmation = Some(screen.input.clone());
            let next = screen.next;
            app.phase = Phase::Form;
            match next {
                Continue::Form(selected) => app.selected = selected,
                Continue::Run => start_setup(app).await,
            }
        }
        _ => {}
    }
}

pub(super) async fn start_setup(app: &mut WizardApp) {
    let cfg = match app.build_setup_config() {
        Ok(cfg) => cfg,
        Err(error) => {
            app.status = Status::Failed(error);
            return;
        }
    };
    app.status = Status::Running;
    let result = SetupService::new().run_setup(cfg).await;
    apply_setup_result(app, result);
}

fn apply_setup_result(app: &mut WizardApp, result: SetupResult) {
    if result.success {
        app.setup_result = Some(result);
        app.phase = Phase::Scan(ScanState {
            music_dir: String::new(),
            tags_csv: String::new(),
            selected_path: true,
            handle: None,
            progress: None,
            completion: None,
            finished: None,
            error: None,
            path_cycle: None,
        });
        app.status = Status::Editing;
    } else if let Some(error) = &result.error {
        if error.error_type == "existing_data_found" {
            app.existing_data_confirmation = None;
            if let Some(report) = &error.details {
                app.phase = Phase::ExistingData(Screen::new(report.clone(), Continue::Run));
                app.status = Status::Editing;
            } else {
                app.status =
                    Status::Failed(format!("{}: missing data directory report", error.detail));
            }
        } else if error.error_type == "setup_pending_storage_move" || result.errors.is_empty() {
            app.status = Status::Failed(error.detail.clone());
        } else {
            app.status = Status::Failed(result.errors.join("; "));
        }
    } else {
        app.status = Status::Failed(if result.errors.is_empty() {
            "unknown failure".to_string()
        } else {
            result.errors.join("; ")
        });
    }
}

pub(super) fn draw(f: &mut Frame, area: Rect, screen: &Screen) {
    let chunks = Layout::vertical([Constraint::Min(1), Constraint::Length(3)]).split(area);
    let report = &screen.report;
    let mut text = String::from(
        "a freqhole library or related data already exists here.\n\
         continuing will open and upgrade it. to start a separate library, \
         identity and access, go back and pick a different folder.\n\n",
    );
    if report.config_file {
        text.push_str("config file present\n");
    }
    if let Some(db) = &report.grimoire_db {
        text.push_str(&format!(
            "grimoire.db present: {} users, {} songs, highest migration {}\n",
            db.users.map_or_else(|| "unknown".into(), |n| n.to_string()),
            db.songs.map_or_else(|| "unknown".into(), |n| n.to_string()),
            db.highest_migration
                .map_or_else(|| "unknown".into(), |n| n.to_string())
        ));
        if db.counts_unavailable {
            text.push_str("counts unavailable while database has uncheckpointed changes\n");
        }
    }
    if report.haruspex_db {
        text.push_str("haruspex.db present\n");
    }
    if report.reliquary_db {
        text.push_str("reliquary.db present\n");
    }
    if report.identity_key {
        text.push_str("node identity key present\n");
    }
    if report.blob_storage {
        text.push_str("freqhole-blobz/ present\n");
    }
    for backup in &report.backups {
        text.push_str(&format!("backup: {}\n", backup.display()));
    }
    text.push_str(&format!(
        "\n{}\n\ntype this folder path exactly to use existing data:\n{}",
        report.backup_exclusion,
        report.canonical_data_dir.display()
    ));
    if report.canonical_data_dir.to_str().is_none() {
        text.push_str("\nthis folder path cannot be typed as UTF-8; choose another folder");
    }
    f.render_widget(
        Paragraph::new(text)
            .style(Style::new().fg(Color::Yellow))
            .wrap(Wrap { trim: false })
            .scroll((screen.scroll, 0))
            .block(
                Block::default()
                    .borders(Borders::ALL)
                    .title(" existing data "),
            ),
        chunks[0],
    );
    let title = if screen.mismatch {
        " path does not match "
    } else {
        " folder path "
    };
    let input_width = chunks[1].width.saturating_sub(2) as usize;
    let scroll = Line::from(screen.input.as_str())
        .width()
        .saturating_sub(input_width.saturating_sub(1));
    f.render_widget(
        Paragraph::new(screen.input.as_str())
            .scroll((0, scroll.min(u16::MAX as usize) as u16))
            .block(Block::default().borders(Borders::ALL).title(title)),
        chunks[1],
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use grimoire::setup::DatabaseReport;
    use ratatui::{backend::TestBackend, Terminal};

    fn report() -> DataDirReport {
        DataDirReport {
            canonical_data_dir: PathBuf::from("/tmp/existing-library"),
            config_file: true,
            grimoire_db: Some(DatabaseReport {
                users: Some(3),
                songs: Some(42),
                highest_migration: Some(101),
                counts_unavailable: false,
            }),
            haruspex_db: true,
            reliquary_db: true,
            identity_key: true,
            blob_storage: true,
            backups: vec![PathBuf::from("/tmp/backups")],
            backup_exclusion: "backups do not include media files or blob storage",
        }
    }

    fn app_with_screen(next: Continue) -> WizardApp {
        let mut app = WizardApp::new(PathBuf::from("freqhole-config.toml"));
        app.phase = Phase::ExistingData(Screen::new(report(), next));
        app
    }

    async fn type_text(app: &mut WizardApp, text: &str) {
        for ch in text.chars() {
            handle_key(app, KeyCode::Char(ch)).await;
        }
    }

    #[tokio::test]
    async fn wrong_path_blocks_and_exact_path_continues() {
        let mut app = app_with_screen(Continue::Form(1));
        type_text(&mut app, "/tmp/existing-library ").await;
        handle_key(&mut app, KeyCode::Enter).await;
        assert!(matches!(&app.phase, Phase::ExistingData(screen) if screen.mismatch));
        assert!(app.existing_data_confirmation.is_none());

        handle_key(&mut app, KeyCode::Backspace).await;
        handle_key(&mut app, KeyCode::Enter).await;
        assert!(matches!(app.phase, Phase::Form));
        assert_eq!(app.selected, 1);
        assert_eq!(
            app.build_setup_config().unwrap().existing_data_confirmation,
            Some("/tmp/existing-library".into())
        );
    }

    #[tokio::test]
    async fn escape_returns_to_data_dir_without_confirmation() {
        let mut app = app_with_screen(Continue::Run);
        type_text(&mut app, "/tmp/existing-library").await;
        handle_key(&mut app, KeyCode::Esc).await;
        assert!(matches!(app.phase, Phase::Form));
        assert_eq!(app.selected, 0);
        assert!(app.existing_data_confirmation.is_none());
    }

    #[tokio::test]
    async fn inspecting_empty_and_existing_paths_controls_navigation() {
        let missing = std::env::temp_dir().join(format!("rathole-w1c-{}", std::process::id()));
        let mut app = WizardApp::new(missing.join("config.toml"));
        app.data_dir = missing.join("data").display().to_string();
        assert!(inspect(&mut app, Continue::Form(1)).await);
        assert!(matches!(app.phase, Phase::Form));

        app.config_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        assert!(!inspect(&mut app, Continue::Form(1)).await);
        assert!(matches!(app.phase, Phase::ExistingData(_)));
    }

    #[tokio::test]
    async fn editing_or_completing_data_dir_clears_confirmation() {
        let mut app = WizardApp::new(PathBuf::from("freqhole-config.toml"));
        app.data_dir = "/tmp/example".into();
        app.existing_data_confirmation = Some("/tmp/example".into());
        handle_key_form(&mut app, KeyCode::Char('x')).await;
        assert!(app.existing_data_confirmation.is_none());

        app.data_dir = format!("{}/Cargo.tom", env!("CARGO_MANIFEST_DIR"));
        app.existing_data_confirmation = Some("old".into());
        handle_key_form(&mut app, KeyCode::Tab).await;
        assert!(app.data_dir.ends_with("Cargo.toml"));
        assert!(app.existing_data_confirmation.is_none());
    }

    #[tokio::test]
    async fn leaving_data_dir_or_running_opens_guard() {
        let config_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        let mut app = WizardApp::new(config_path);
        app.data_dir = std::env::temp_dir()
            .join(format!("rathole-w1c-{}", std::process::id()))
            .display()
            .to_string();

        handle_key_form(&mut app, KeyCode::Down).await;
        assert!(matches!(app.phase, Phase::ExistingData(_)));
        assert_eq!(app.selected, 0);
        handle_key(&mut app, KeyCode::Esc).await;

        app.selected = 1;
        handle_key_form(&mut app, KeyCode::Enter).await;
        assert!(matches!(app.phase, Phase::ExistingData(_)));
    }

    fn setup_failure(error_type: &str, details: Option<DataDirReport>) -> SetupResult {
        SetupResult {
            success: false,
            config_path: String::new(),
            data_dir: String::new(),
            root_user_id: None,
            root_username: None,
            admin_user_id: None,
            admin_username: None,
            api_key: None,
            invite_code: None,
            scan_jobs_created: 0,
            errors: vec!["failure".into()],
            error: Some(grimoire::setup::SetupError {
                error_type: error_type.into(),
                detail: "specific failure".into(),
                details,
            }),
            backup: None,
        }
    }

    #[test]
    fn setup_errors_show_report_or_specific_failure() {
        let mut app = WizardApp::new(PathBuf::from("freqhole-config.toml"));
        app.existing_data_confirmation = Some("old".into());
        apply_setup_result(
            &mut app,
            setup_failure("existing_data_found", Some(report())),
        );
        assert!(matches!(app.phase, Phase::ExistingData(_)));
        assert!(app.existing_data_confirmation.is_none());

        app.phase = Phase::Form;
        apply_setup_result(&mut app, setup_failure("setup_pending_storage_move", None));
        assert!(matches!(&app.status, Status::Failed(message) if message == "specific failure"));
        assert!(matches!(app.phase, Phase::Form));
    }

    #[test]
    fn short_terminal_keeps_input_visible_and_report_scrollable() {
        let mut screen = Screen::new(report(), Continue::Run);
        screen.input = "/tmp/existing-library".into();
        let mut terminal = Terminal::new(TestBackend::new(80, 14)).unwrap();
        terminal
            .draw(|frame| draw(frame, frame.area(), &screen))
            .unwrap();
        let rendered = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(rendered.contains("continuing will open and upgrade it"));
        assert!(rendered.contains("3 users, 42 songs"));
        assert!(rendered.contains("/tmp/existing-library"));

        screen.scroll = 8;
        terminal
            .draw(|frame| draw(frame, frame.area(), &screen))
            .unwrap();
        let rendered = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(rendered.contains("node identity key present"));
        assert!(rendered.contains("backup: /tmp/backups"));
        assert!(rendered.contains("backups do not include media files or blob storage"));
        assert!(rendered.contains("/tmp/existing-library"));
    }
}
