use crossterm::event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use crossterm::execute;
use crossterm::terminal::{
    EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode,
};
use ratatui::backend::CrosstermBackend;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Paragraph, Tabs, Wrap};
use ratatui::{Frame, Terminal};
use std::env;
use std::fs;
use std::io;
use std::path::Path;
use std::process::Command;

use crate::{SemVer, parse_semver};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VersionChoice {
    Current,
    Patch,
    Minor,
    Major,
    Custom,
}

impl VersionChoice {
    const ALL: [Self; 5] = [Self::Current, Self::Patch, Self::Minor, Self::Major, Self::Custom];

    fn next(self) -> Self {
        let idx = Self::ALL.iter().position(|&c| c == self).unwrap_or(0);
        Self::ALL[(idx + 1) % Self::ALL.len()]
    }

    fn prev(self) -> Self {
        let idx = Self::ALL.iter().position(|&c| c == self).unwrap_or(0);
        Self::ALL[(idx + Self::ALL.len() - 1) % Self::ALL.len()]
    }
}

#[derive(Debug, Clone)]
pub struct RepoContext {
    pub current_version: SemVer,
    pub branch: String,
    pub is_clean: bool,
    pub last_tag: Option<String>,
    pub has_origin: bool,
    pub commits: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct TuiResult {
    pub target_version: SemVer,
    pub notes_markdown: String,
    pub run_checks: bool,
    pub push_remote: bool,
    pub remote: String,
    pub dry_run: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Tab {
    Options,
    Notes,
    Review,
}

impl Tab {
    fn index(self) -> usize {
        match self {
            Self::Options => 0,
            Self::Notes => 1,
            Self::Review => 2,
        }
    }

    fn next(self) -> Self {
        match self {
            Self::Options => Self::Notes,
            Self::Notes => Self::Review,
            Self::Review => Self::Options,
        }
    }

    fn prev(self) -> Self {
        match self {
            Self::Options => Self::Review,
            Self::Notes => Self::Options,
            Self::Review => Self::Notes,
        }
    }
}

pub struct App {
    ctx: RepoContext,
    tab: Tab,
    opt_focus: usize,
    version_choice: VersionChoice,
    custom_version: String,
    run_checks: bool,
    push_remote: bool,
    remote: String,
    dry_run: bool,
    lines: Vec<String>,
    cursor_row: usize,
    cursor_col: usize,
    scroll_row: usize,
    show_preview: bool,
    status_msg: Option<String>,
    confirmed: bool,
    cancelled: bool,
}

impl App {
    pub fn new(
        ctx: RepoContext,
        initial_dry_run: bool,
        initial_no_push: bool,
        remote: String,
    ) -> Self {
        let version_choice = if ctx.last_tag.as_deref()
            == Some(&format!(
                "v{}.{}.{}",
                ctx.current_version.0, ctx.current_version.1, ctx.current_version.2
            )) {
            VersionChoice::Patch
        } else {
            VersionChoice::Current
        };
        let custom_version = format!(
            "{}.{}.{}",
            ctx.current_version.0,
            ctx.current_version.1,
            ctx.current_version.2 + 1
        );
        let mut app = Self {
            push_remote: !initial_no_push && ctx.has_origin,
            ctx,
            tab: Tab::Options,
            opt_focus: 0,
            version_choice,
            custom_version,
            run_checks: true,
            remote,
            dry_run: initial_dry_run,
            lines: Vec::new(),
            cursor_row: 0,
            cursor_col: 0,
            scroll_row: 0,
            show_preview: true,
            status_msg: None,
            confirmed: false,
            cancelled: false,
        };
        app.regenerate_notes();
        app
    }

    pub fn resolved_version(&self) -> Result<SemVer, String> {
        let (maj, min, pat) = self.ctx.current_version;
        match self.version_choice {
            VersionChoice::Current => Ok((maj, min, pat)),
            VersionChoice::Patch => Ok((maj, min, pat + 1)),
            VersionChoice::Minor => Ok((maj, min + 1, 0)),
            VersionChoice::Major => Ok((maj + 1, 0, 0)),
            VersionChoice::Custom => parse_semver(&self.custom_version),
        }
    }

    fn version_label(&self) -> String {
        match self.resolved_version() {
            Ok((maj, min, pat)) => format!("{maj}.{min}.{pat}"),
            Err(_) => format!("{} (invalid)", self.custom_version),
        }
    }

    fn regenerate_notes(&mut self) {
        let ver = self.version_label();
        let mut md = Vec::new();
        md.push("## What's New".to_owned());
        if self.ctx.commits.is_empty() {
            md.push("- Describe the key highlight of this release".to_owned());
        } else {
            for commit in self.ctx.commits.iter().take(4) {
                md.push(format!("- {commit}"));
            }
        }
        md.push(String::new());
        if self.ctx.commits.len() > 4 {
            md.push("## Additional Changes".to_owned());
            for commit in self.ctx.commits.iter().skip(4) {
                md.push(format!("- {commit}"));
            }
            md.push(String::new());
        }
        md.push("## Installation".to_owned());
        md.push(format!(
            "- **Windows Installer (recommended):** Run `OpenWave-{ver}-win-x64.msi` (supports passive in-app auto-updates)."
        ));
        md.push(format!(
            "- **Portable:** Extract `OpenWave-{ver}-win-x64-portable.zip` and launch `openwave.exe`."
        ));
        md.push(
            "- **Stream Deck:** Double-click `OpenWave.streamDeckPlugin` or install from Settings."
                .to_owned(),
        );
        self.lines = md;
        self.cursor_row = 1.min(self.lines.len().saturating_sub(1));
        self.cursor_col = self.lines[self.cursor_row].chars().count();
        self.scroll_row = 0;
    }

    pub fn notes_markdown(&self) -> String {
        self.lines.join("\n").trim().to_owned()
    }

    pub fn updater_preview_bullets(&self) -> Vec<String> {
        self.lines
            .iter()
            .map(|l| l.trim().trim_start_matches(['-', '*', '•']).trim())
            .filter(|l| !l.is_empty() && !l.starts_with('#'))
            .take(4)
            .map(str::to_owned)
            .collect()
    }

    fn handle_key(
        &mut self,
        key: KeyEvent,
        root: &Path,
        terminal: &mut Terminal<CrosstermBackend<io::Stdout>>,
    ) -> Result<(), String> {
        if key.kind != KeyEventKind::Press {
            return Ok(());
        }
        self.status_msg = None;

        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
            self.cancelled = true;
            return Ok(());
        }
        match key.code {
            KeyCode::F(1) => {
                self.tab = Tab::Options;
                return Ok(());
            }
            KeyCode::F(2) => {
                self.tab = Tab::Notes;
                return Ok(());
            }
            KeyCode::F(3) => {
                self.tab = Tab::Review;
                return Ok(());
            }
            KeyCode::BackTab => {
                self.tab = self.tab.prev();
                return Ok(());
            }
            _ => {}
        }

        match self.tab {
            Tab::Options => self.handle_options_key(key),
            Tab::Notes => self.handle_notes_key(key, root, terminal)?,
            Tab::Review => self.handle_review_key(key),
        }
        Ok(())
    }

    fn handle_options_key(&mut self, key: KeyEvent) {
        const FIELD_COUNT: usize = 5;
        match key.code {
            KeyCode::Esc | KeyCode::Char('q')
                if self.opt_focus != 3
                    && !(self.opt_focus == 0 && self.version_choice == VersionChoice::Custom) =>
            {
                self.cancelled = true;
            }
            KeyCode::Esc => self.cancelled = true,
            KeyCode::Tab => self.tab = self.tab.next(),
            KeyCode::Up => self.opt_focus = (self.opt_focus + FIELD_COUNT - 1) % FIELD_COUNT,
            KeyCode::Down => self.opt_focus = (self.opt_focus + 1) % FIELD_COUNT,
            KeyCode::Enter => {
                if self.opt_focus + 1 < FIELD_COUNT {
                    self.opt_focus += 1;
                } else {
                    self.tab = Tab::Notes;
                }
            }
            KeyCode::Left if self.opt_focus == 0 => {
                self.version_choice = self.version_choice.prev();
            }
            KeyCode::Right if self.opt_focus == 0 => {
                self.version_choice = self.version_choice.next();
            }
            KeyCode::Char(' ') => match self.opt_focus {
                0 => self.version_choice = self.version_choice.next(),
                1 => self.run_checks = !self.run_checks,
                2 => self.push_remote = !self.push_remote,
                4 => self.dry_run = !self.dry_run,
                _ => {}
            },
            KeyCode::Backspace => {
                if self.opt_focus == 0 && self.version_choice == VersionChoice::Custom {
                    self.custom_version.pop();
                } else if self.opt_focus == 3 {
                    self.remote.pop();
                }
            }
            KeyCode::Char(c) => {
                if self.opt_focus == 0 && self.version_choice == VersionChoice::Custom {
                    if c.is_ascii_digit() || c == '.' {
                        self.custom_version.push(c);
                    }
                } else if self.opt_focus == 3 {
                    if !c.is_whitespace() {
                        self.remote.push(c);
                    }
                } else if self.opt_focus == 0 {
                    match c {
                        '1' => self.version_choice = VersionChoice::Current,
                        '2' => self.version_choice = VersionChoice::Patch,
                        '3' => self.version_choice = VersionChoice::Minor,
                        '4' => self.version_choice = VersionChoice::Major,
                        '5' => self.version_choice = VersionChoice::Custom,
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }

    fn handle_notes_key(
        &mut self,
        key: KeyEvent,
        root: &Path,
        terminal: &mut Terminal<CrosstermBackend<io::Stdout>>,
    ) -> Result<(), String> {
        if key.modifiers.contains(KeyModifiers::CONTROL) {
            match key.code {
                KeyCode::Char('p') => {
                    self.show_preview = !self.show_preview;
                    return Ok(());
                }
                KeyCode::Char('r') => {
                    self.regenerate_notes();
                    self.status_msg = Some("Regenerated release notes from git log.".to_owned());
                    return Ok(());
                }
                KeyCode::Char('e') => {
                    self.open_external_editor(root, terminal)?;
                    return Ok(());
                }
                _ => {}
            }
        }

        match key.code {
            KeyCode::Tab => self.tab = Tab::Review,
            KeyCode::Esc => self.tab = Tab::Options,
            KeyCode::Up => {
                if self.cursor_row > 0 {
                    self.cursor_row -= 1;
                    self.clamp_col();
                }
            }
            KeyCode::Down => {
                if self.cursor_row + 1 < self.lines.len() {
                    self.cursor_row += 1;
                    self.clamp_col();
                }
            }
            KeyCode::Left => {
                if self.cursor_col > 0 {
                    self.cursor_col -= 1;
                } else if self.cursor_row > 0 {
                    self.cursor_row -= 1;
                    self.cursor_col = self.lines[self.cursor_row].chars().count();
                }
            }
            KeyCode::Right => {
                let len = self.lines[self.cursor_row].chars().count();
                if self.cursor_col < len {
                    self.cursor_col += 1;
                } else if self.cursor_row + 1 < self.lines.len() {
                    self.cursor_row += 1;
                    self.cursor_col = 0;
                }
            }
            KeyCode::Home => self.cursor_col = 0,
            KeyCode::End => self.cursor_col = self.lines[self.cursor_row].chars().count(),
            KeyCode::Enter => {
                let byte_idx = char_to_byte(&self.lines[self.cursor_row], self.cursor_col);
                let tail = self.lines[self.cursor_row].split_off(byte_idx);
                self.cursor_row += 1;
                self.lines.insert(self.cursor_row, tail);
                self.cursor_col = 0;
            }
            KeyCode::Backspace => {
                if self.cursor_col > 0 {
                    let start = char_to_byte(&self.lines[self.cursor_row], self.cursor_col - 1);
                    let end = char_to_byte(&self.lines[self.cursor_row], self.cursor_col);
                    self.lines[self.cursor_row].replace_range(start..end, "");
                    self.cursor_col -= 1;
                } else if self.cursor_row > 0 {
                    let removed = self.lines.remove(self.cursor_row);
                    self.cursor_row -= 1;
                    self.cursor_col = self.lines[self.cursor_row].chars().count();
                    self.lines[self.cursor_row].push_str(&removed);
                }
            }
            KeyCode::Delete => {
                let len = self.lines[self.cursor_row].chars().count();
                if self.cursor_col < len {
                    let start = char_to_byte(&self.lines[self.cursor_row], self.cursor_col);
                    let end = char_to_byte(&self.lines[self.cursor_row], self.cursor_col + 1);
                    self.lines[self.cursor_row].replace_range(start..end, "");
                } else if self.cursor_row + 1 < self.lines.len() {
                    let next = self.lines.remove(self.cursor_row + 1);
                    self.lines[self.cursor_row].push_str(&next);
                }
            }
            KeyCode::Char(c) => {
                let byte_idx = char_to_byte(&self.lines[self.cursor_row], self.cursor_col);
                self.lines[self.cursor_row].insert(byte_idx, c);
                self.cursor_col += 1;
            }
            _ => {}
        }
        Ok(())
    }

    fn handle_review_key(&mut self, key: KeyEvent) {
        match key.code {
            KeyCode::Esc | KeyCode::Char('q') => self.cancelled = true,
            KeyCode::Tab => self.tab = Tab::Options,
            KeyCode::Backspace => self.tab = Tab::Notes,
            KeyCode::Enter | KeyCode::Char('y') => {
                if let Err(err) = self.resolved_version() {
                    self.status_msg = Some(err);
                } else if self.notes_markdown().is_empty() {
                    self.status_msg = Some("Release notes cannot be empty.".to_owned());
                } else {
                    self.confirmed = true;
                }
            }
            _ => {}
        }
    }

    fn clamp_col(&mut self) {
        let len = self.lines[self.cursor_row].chars().count();
        if self.cursor_col > len {
            self.cursor_col = len;
        }
    }

    fn open_external_editor(
        &mut self,
        root: &Path,
        terminal: &mut Terminal<CrosstermBackend<io::Stdout>>,
    ) -> Result<(), String> {
        let temp_file = env::temp_dir().join("openwave-release-notes.md");
        fs::write(&temp_file, self.lines.join("\n"))
            .map_err(|e| format!("failed to write temp notes file: {e}"))?;

        disable_raw_mode().map_err(|e| e.to_string())?;
        execute!(terminal.backend_mut(), LeaveAlternateScreen).map_err(|e| e.to_string())?;

        let editor = env::var("VISUAL").or_else(|_| env::var("EDITOR")).unwrap_or_else(|_| {
            if cfg!(windows) { "notepad.exe".to_owned() } else { "vi".to_owned() }
        });

        let status = Command::new(&editor).arg(&temp_file).current_dir(root).status();

        enable_raw_mode().map_err(|e| e.to_string())?;
        execute!(terminal.backend_mut(), EnterAlternateScreen).map_err(|e| e.to_string())?;
        terminal.clear().map_err(|e| e.to_string())?;

        match status {
            Ok(s) if s.success() => {
                if let Ok(content) = fs::read_to_string(&temp_file) {
                    let loaded: Vec<String> =
                        content.replace("\r\n", "\n").lines().map(str::to_owned).collect();
                    self.lines = if loaded.is_empty() { vec![String::new()] } else { loaded };
                    self.cursor_row = self.cursor_row.min(self.lines.len() - 1);
                    self.clamp_col();
                    self.status_msg = Some(format!("Reloaded notes from {editor}."));
                }
            }
            Ok(s) => {
                self.status_msg = Some(format!("{editor} exited with {s}; kept previous notes."));
            }
            Err(e) => {
                self.status_msg = Some(format!("Could not launch {editor}: {e}"));
            }
        }
        let _ = fs::remove_file(&temp_file);
        Ok(())
    }

    pub fn draw(&mut self, f: &mut Frame) {
        let area = f.area();
        let chunks = Layout::default()
            .direction(Direction::Vertical)
            .constraints([
                Constraint::Length(3),
                Constraint::Length(1),
                Constraint::Min(10),
                Constraint::Length(2),
            ])
            .split(area);

        let titles = ["1. Version & Options", "2. Release Notes (Markdown)", "3. Review & Release"];
        let tabs = Tabs::new(titles)
            .block(
                Block::default()
                    .borders(Borders::ALL)
                    .title(" OpenWave Release Assistant (cargo x release) ")
                    .border_style(Style::default().fg(Color::Cyan)),
            )
            .select(self.tab.index())
            .style(Style::default().fg(Color::DarkGray))
            .highlight_style(Style::default().fg(Color::Yellow).add_modifier(Modifier::BOLD));
        f.render_widget(tabs, chunks[0]);

        let clean_span = if self.ctx.is_clean {
            Span::styled("clean", Style::default().fg(Color::Green))
        } else {
            Span::styled(
                "UNCOMMITTED CHANGES",
                Style::default().fg(Color::Red).add_modifier(Modifier::BOLD),
            )
        };
        let last_tag = self.ctx.last_tag.as_deref().unwrap_or("none");
        let status_line = Line::from(vec![
            Span::raw(" Branch: "),
            Span::styled(
                &self.ctx.branch,
                Style::default().fg(Color::Cyan).add_modifier(Modifier::BOLD),
            ),
            Span::raw("  |  Tree: "),
            clean_span,
            Span::raw("  |  Last tag: "),
            Span::styled(last_tag, Style::default().fg(Color::Magenta)),
            Span::raw("  |  Target: "),
            Span::styled(
                format!("v{}", self.version_label()),
                Style::default().fg(Color::Yellow).add_modifier(Modifier::BOLD),
            ),
        ]);
        f.render_widget(Paragraph::new(status_line), chunks[1]);

        match self.tab {
            Tab::Options => self.draw_options(f, chunks[2]),
            Tab::Notes => self.draw_notes(f, chunks[2]),
            Tab::Review => self.draw_review(f, chunks[2]),
        }

        let help = match self.tab {
            Tab::Options => {
                "Up/Down: move  Left/Right/Space: toggle  Tab: Release Notes  F1-F3: tabs  Esc: quit"
            }
            Tab::Notes => {
                "Type to edit  Ctrl+P: preview  Ctrl+R: regen from git  Ctrl+E: external editor  Tab: Review"
            }
            Tab::Review => {
                "Enter / y: Execute Release  Backspace: Edit Notes  Tab: Options  Esc / q: cancel"
            }
        };
        let mut footer_lines = vec![Line::from(Span::styled(
            format!(" {help}"),
            Style::default().fg(Color::DarkGray),
        ))];
        if let Some(msg) = &self.status_msg {
            footer_lines.push(Line::from(Span::styled(
                format!(" {msg}"),
                Style::default().fg(Color::Yellow),
            )));
        }
        f.render_widget(Paragraph::new(footer_lines), chunks[3]);
    }

    fn draw_options(&self, f: &mut Frame, area: Rect) {
        let (maj, min, pat) = self.ctx.current_version;
        let ver_options = [
            (VersionChoice::Current, format!("Current ({maj}.{min}.{pat})")),
            (VersionChoice::Patch, format!("Patch ({maj}.{min}.{})", pat + 1)),
            (VersionChoice::Minor, format!("Minor ({maj}.{}.0)", min + 1)),
            (VersionChoice::Major, format!("Major ({}.0.0)", maj + 1)),
            (VersionChoice::Custom, format!("Custom [{}]", self.custom_version)),
        ];

        let mut ver_spans = vec![Span::raw("  Version:        ")];
        for (choice, label) in ver_options {
            let selected = self.version_choice == choice;
            let style = if selected {
                Style::default().fg(Color::Black).bg(Color::Yellow).add_modifier(Modifier::BOLD)
            } else {
                Style::default().fg(Color::Gray)
            };
            ver_spans.push(Span::styled(format!(" {label} "), style));
            ver_spans.push(Span::raw(" "));
        }

        let row_style = |idx: usize| {
            if self.opt_focus == idx {
                Style::default().fg(Color::Cyan).add_modifier(Modifier::BOLD)
            } else {
                Style::default()
            }
        };
        let marker = |idx: usize| if self.opt_focus == idx { ">" } else { " " };
        let check = |v: bool| if v { "[x]" } else { "[ ]" };

        let lines = vec![
            Line::from(""),
            Line::from(vec![Span::styled(marker(0), row_style(0))]).patch_style(row_style(0)),
            Line::from(ver_spans),
            Line::from(""),
            Line::from(Span::styled(
                format!(
                    "{} Run checks:     {} cargo fmt, clippy (-D warnings), cargo test, Stream Deck pack",
                    marker(1),
                    check(self.run_checks)
                ),
                row_style(1),
            )),
            Line::from(""),
            Line::from(Span::styled(
                format!(
                    "{} Push to git:    {} push branch + annotated tag to trigger GitHub Actions release",
                    marker(2),
                    check(self.push_remote)
                ),
                row_style(2),
            )),
            Line::from(""),
            Line::from(Span::styled(
                format!(
                    "{} Git remote:     {} {}",
                    marker(3),
                    self.remote,
                    if self.ctx.has_origin || self.remote != "origin" {
                        ""
                    } else {
                        "(not configured yet)"
                    }
                ),
                row_style(3),
            )),
            Line::from(""),
            Line::from(Span::styled(
                format!(
                    "{} Dry run:        {} preview steps without modifying files, tagging, or pushing",
                    marker(4),
                    check(self.dry_run)
                ),
                row_style(4),
            )),
            Line::from(""),
            Line::from(Span::styled(
                "  Tip: Press Tab to craft your Markdown release notes (auto-populated from git log).",
                Style::default().fg(Color::DarkGray),
            )),
        ];

        let block = Block::default().borders(Borders::ALL).title(" Release Configuration ");
        f.render_widget(Paragraph::new(lines).block(block).wrap(Wrap { trim: false }), area);
    }

    fn draw_notes(&mut self, f: &mut Frame, area: Rect) {
        let panes = if self.show_preview && area.width >= 80 {
            Layout::default()
                .direction(Direction::Horizontal)
                .constraints([Constraint::Percentage(55), Constraint::Percentage(45)])
                .split(area)
        } else {
            Layout::default()
                .direction(Direction::Horizontal)
                .constraints([Constraint::Percentage(100)])
                .split(area)
        };

        let visible_height = panes[0].height.saturating_sub(2) as usize;
        if visible_height > 0 {
            if self.cursor_row < self.scroll_row {
                self.scroll_row = self.cursor_row;
            } else if self.cursor_row >= self.scroll_row + visible_height {
                self.scroll_row = self.cursor_row + 1 - visible_height;
            }
        }

        let editor_lines: Vec<Line> = self
            .lines
            .iter()
            .skip(self.scroll_row)
            .take(visible_height.max(1))
            .enumerate()
            .map(|(offset, line)| {
                let line_num = self.scroll_row + offset + 1;
                Line::from(vec![
                    Span::styled(format!("{line_num:>3} "), Style::default().fg(Color::DarkGray)),
                    Span::raw(line.as_str()),
                ])
            })
            .collect();

        let editor = Paragraph::new(editor_lines).block(
            Block::default()
                .borders(Borders::ALL)
                .title(format!(
                    " Markdown Editor (Ln {}, Col {}) ",
                    self.cursor_row + 1,
                    self.cursor_col + 1
                ))
                .border_style(Style::default().fg(Color::Cyan)),
        );
        f.render_widget(editor, panes[0]);

        let cursor_x = panes[0].x + 1 + 4 + self.cursor_col as u16;
        let cursor_y = panes[0].y + 1 + (self.cursor_row.saturating_sub(self.scroll_row)) as u16;
        if cursor_x < panes[0].x + panes[0].width.saturating_sub(1)
            && cursor_y < panes[0].y + panes[0].height.saturating_sub(1)
        {
            f.set_cursor_position((cursor_x, cursor_y));
        }

        if panes.len() > 1 {
            let right_chunks = Layout::default()
                .direction(Direction::Vertical)
                .constraints([Constraint::Min(8), Constraint::Length(7)])
                .split(panes[1]);

            let preview_lines: Vec<Line> =
                self.lines.iter().map(|raw| render_markdown_line(raw)).collect();
            let preview = Paragraph::new(preview_lines)
                .block(Block::default().borders(Borders::ALL).title(" GitHub Release Preview "))
                .wrap(Wrap { trim: false });
            f.render_widget(preview, right_chunks[0]);

            let bullets = self.updater_preview_bullets();
            let mut updater_lines = vec![Line::from(Span::styled(
                format!("OpenWave v{} available:", self.version_label()),
                Style::default().fg(Color::Cyan).add_modifier(Modifier::BOLD),
            ))];
            for b in bullets {
                updater_lines.push(Line::from(format!(" • {b}")));
            }
            let updater_box = Paragraph::new(updater_lines)
                .block(
                    Block::default()
                        .borders(Borders::ALL)
                        .title(" OpenWave In-App Updater (first 4 bullets) ")
                        .border_style(Style::default().fg(Color::Green)),
                )
                .wrap(Wrap { trim: true });
            f.render_widget(updater_box, right_chunks[1]);
        }
    }

    fn draw_review(&self, f: &mut Frame, area: Rect) {
        let chunks = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Length(11), Constraint::Min(6)])
            .split(area);

        let ver = self.version_label();
        let cur = format!(
            "{}.{}.{}",
            self.ctx.current_version.0, self.ctx.current_version.1, self.ctx.current_version.2
        );
        let mut summary = vec![
            Line::from(vec![
                Span::raw("  Version:      "),
                Span::styled(
                    format!("{cur} -> {ver}  (tag v{ver})"),
                    Style::default().fg(Color::Yellow).add_modifier(Modifier::BOLD),
                ),
            ]),
            Line::from(format!("  Branch:       {}", self.ctx.branch)),
            Line::from(format!(
                "  Checks:       {}",
                if self.run_checks { "fmt, clippy, test, Stream Deck pack" } else { "SKIPPED" }
            )),
            Line::from(format!(
                "  Git push:     {}",
                if self.push_remote {
                    format!("push {} + v{ver} to '{}'", self.ctx.branch, self.remote)
                } else {
                    "local tag only (--no-push)".to_owned()
                }
            )),
            Line::from(format!(
                "  Mode:         {}",
                if self.dry_run { "DRY RUN (no changes)" } else { "LIVE RELEASE" }
            )),
            Line::from(""),
        ];

        if !self.ctx.is_clean {
            summary.push(Line::from(Span::styled(
                "  WARNING: Working tree has uncommitted changes to tracked files!",
                Style::default().fg(Color::Red).add_modifier(Modifier::BOLD),
            )));
        } else {
            summary.push(Line::from(Span::styled(
                "  Press Enter (or 'y') to run the release. Release notes will be stored in the annotated tag.",
                Style::default().fg(Color::Green),
            )));
        }

        f.render_widget(
            Paragraph::new(summary)
                .block(Block::default().borders(Borders::ALL).title(" Ready to Release "))
                .wrap(Wrap { trim: false }),
            chunks[0],
        );

        let notes_preview: Vec<Line> = self.lines.iter().map(|l| render_markdown_line(l)).collect();
        f.render_widget(
            Paragraph::new(notes_preview)
                .block(Block::default().borders(Borders::ALL).title(" Release Notes Preview "))
                .wrap(Wrap { trim: false }),
            chunks[1],
        );
    }
}

fn render_markdown_line(raw: &str) -> Line<'static> {
    let trimmed = raw.trim_start();
    if let Some(h) = trimmed.strip_prefix("### ") {
        Line::from(Span::styled(
            h.to_owned(),
            Style::default().fg(Color::Cyan).add_modifier(Modifier::BOLD),
        ))
    } else if let Some(h) = trimmed.strip_prefix("## ") {
        Line::from(Span::styled(
            h.to_owned(),
            Style::default().fg(Color::Yellow).add_modifier(Modifier::BOLD),
        ))
    } else if let Some(h) = trimmed.strip_prefix("# ") {
        Line::from(Span::styled(
            h.to_owned(),
            Style::default().fg(Color::Magenta).add_modifier(Modifier::BOLD | Modifier::UNDERLINED),
        ))
    } else if let Some(item) = trimmed.strip_prefix("- ").or_else(|| trimmed.strip_prefix("* ")) {
        let mut spans = vec![Span::styled(" • ", Style::default().fg(Color::Green))];
        spans.extend(style_inline(item));
        Line::from(spans)
    } else {
        Line::from(style_inline(raw))
    }
}

fn style_inline(text: &str) -> Vec<Span<'static>> {
    let mut spans = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix("**")
            && let Some(end) = after.find("**")
        {
            spans.push(Span::styled(
                after[..end].to_owned(),
                Style::default().add_modifier(Modifier::BOLD),
            ));
            rest = &after[end + 2..];
            continue;
        }
        if let Some(after) = rest.strip_prefix('`')
            && let Some(end) = after.find('`')
        {
            spans.push(Span::styled(after[..end].to_owned(), Style::default().fg(Color::Cyan)));
            rest = &after[end + 1..];
            continue;
        }
        let next_special = rest[1..].find(['*', '`']).map(|i| i + 1).unwrap_or(rest.len());
        spans.push(Span::raw(rest[..next_special].to_owned()));
        rest = &rest[next_special..];
    }
    spans
}

fn char_to_byte(s: &str, char_idx: usize) -> usize {
    s.char_indices().nth(char_idx).map(|(b, _)| b).unwrap_or(s.len())
}

pub fn run_tui(
    root: &Path,
    ctx: RepoContext,
    initial_dry_run: bool,
    initial_no_push: bool,
    remote: String,
) -> Result<Option<TuiResult>, String> {
    enable_raw_mode().map_err(|e| format!("failed to enable raw mode: {e}"))?;
    let mut stdout = io::stdout();
    execute!(stdout, EnterAlternateScreen)
        .map_err(|e| format!("failed to enter alternate screen: {e}"))?;
    let backend = CrosstermBackend::new(stdout);
    let mut terminal =
        Terminal::new(backend).map_err(|e| format!("failed to create terminal: {e}"))?;

    let mut app = App::new(ctx, initial_dry_run, initial_no_push, remote);
    let res = (|| -> Result<Option<TuiResult>, String> {
        loop {
            terminal
                .draw(|f| {
                    f.render_widget(Clear, f.area());
                    app.draw(f);
                })
                .map_err(|e| format!("TUI draw error: {e}"))?;

            if let Event::Key(key) = event::read().map_err(|e| format!("input error: {e}"))? {
                app.handle_key(key, root, &mut terminal)?;
            }

            if app.cancelled {
                return Ok(None);
            }
            if app.confirmed {
                let target_version = app.resolved_version()?;
                return Ok(Some(TuiResult {
                    target_version,
                    notes_markdown: app.notes_markdown(),
                    run_checks: app.run_checks,
                    push_remote: app.push_remote,
                    remote: app.remote,
                    dry_run: app.dry_run,
                }));
            }
        }
    })();

    let _ = disable_raw_mode();
    let _ = execute!(terminal.backend_mut(), LeaveAlternateScreen);
    let _ = terminal.show_cursor();
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::backend::TestBackend;

    #[test]
    fn renders_all_three_tui_tabs_cleanly() {
        let ctx = RepoContext {
            current_version: (0, 1, 0),
            branch: "master".to_owned(),
            is_clean: true,
            last_tag: None,
            has_origin: true,
            commits: vec![
                "Add Matrix Routing and 5 independent mixes".to_owned(),
                "Add 15 UI languages and localization tests".to_owned(),
                "Add passive MSI auto-updater".to_owned(),
            ],
        };
        let mut app = App::new(ctx, true, false, "origin".to_owned());
        let backend = TestBackend::new(110, 30);
        let mut terminal = Terminal::new(backend).unwrap();

        for tab in [Tab::Options, Tab::Notes, Tab::Review] {
            app.tab = tab;
            terminal.draw(|f| app.draw(f)).unwrap();
        }
        assert_eq!(app.updater_preview_bullets().len(), 4);
    }
}
