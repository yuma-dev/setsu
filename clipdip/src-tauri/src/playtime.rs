//! Local playtime log for ClipLib's Playtime page: when the recorder was up (close enough to "PC
//! on", it autostarts), which game was in front and who was in the Discord call, one json line per
//! finished span, monthly files in %LOCALAPPDATA%\clipdip\data\playtime. Never uploaded.
//!
//! The open spans live in memory and in open.json (rewritten every tick), so a crash or a hard
//! power off loses at most a minute: the next start writes them out ending at their last tick.
//! A tick that comes far too late means the PC slept, both spans end at the last tick there.

use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use clipdip_discord::CallRoster;
use serde::{Deserialize, Serialize};
use tracing::{info, warn};

use crate::game_watch::GameSession;

const TICK: Duration = Duration::from_secs(60);
/// a tick this late means the machine slept in between
const GAP_MS: i64 = 3 * 60_000;
/// out of focus this long when the game ends: it stopped being played when focus left
const TRAILING_AWAY_MS: i64 = 10 * 60_000;
const CHECKPOINT: &str = "open.json";
/// written by ClipLib's "Delete history", nothing before it gets written again
const CLEARED: &str = "cleared_at";

#[derive(Clone, Serialize, Deserialize)]
struct PcSpan {
    s: i64,
    last: i64,
}

#[derive(Clone, Serialize, Deserialize)]
struct GameSpan {
    id: String,
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    s: i64,
    last: i64,
    /// out of focus so far, not counting a stretch still running
    away: i64,
    /// unix ms focus left the game, None while it's in front
    #[serde(default, skip_serializing_if = "Option::is_none")]
    away_since: Option<i64>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Person {
    id: String,
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    avatar: Option<String>,
}

/// one stretch of a voice call with the same people in it, yourself included
#[derive(Clone, Serialize, Deserialize)]
struct CallSpan {
    ch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    guild: Option<String>,
    who: Vec<Person>,
    s: i64,
    last: i64,
}

#[derive(Default, Serialize, Deserialize)]
struct Checkpoint {
    #[serde(default)]
    pc: Option<PcSpan>,
    #[serde(default)]
    game: Option<GameSpan>,
    #[serde(default)]
    call: Option<CallSpan>,
}

struct State {
    enabled: bool,
    config_mtime: Option<SystemTime>,
    /// tracking (re)started here; a game that was already running counts from now
    since: i64,
    /// newest game end written, a session never starts before it (restarts, weak-match refocus)
    last_end: i64,
    open: Checkpoint,
}

pub struct Playtime {
    dir: Option<PathBuf>,
    config_path: PathBuf,
    state: Mutex<State>,
}

#[derive(Serialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum Line<'a> {
    Pc {
        s: i64,
        e: i64,
    },
    Game {
        id: &'a str,
        name: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        icon: Option<&'a str>,
        s: i64,
        e: i64,
        away: i64,
    },
    Call {
        ch: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        guild: Option<&'a str>,
        who: &'a [Person],
        s: i64,
        e: i64,
    },
}

impl Playtime {
    pub fn new(config_path: PathBuf) -> Arc<Self> {
        let dir = directories::ProjectDirs::from("", "", "clipdip").map(|d| d.data_local_dir().join("playtime"));
        let now = now_ms();
        let me = Arc::new(Self {
            dir,
            config_path,
            state: Mutex::new(State {
                enabled: true,
                config_mtime: None,
                since: now,
                last_end: 0,
                open: Checkpoint::default(),
            }),
        });
        me
    }

    /// Spans the last run left open end at their last tick.
    fn recover(&self) {
        let Some(dir) = &self.dir else { return };
        let file = dir.join(CHECKPOINT);
        let Ok(raw) = std::fs::read(&file) else { return };
        let _ = std::fs::remove_file(&file);
        let Ok(cp) = serde_json::from_slice::<Checkpoint>(&raw) else { return };
        let mut st = self.state.lock().unwrap();
        if let Some(g) = cp.game {
            let end = g.last;
            self.close_game(&mut st, g, end);
        }
        if let Some(c) = cp.call {
            let end = c.last;
            self.close_call(c, end);
        }
        if let Some(p) = cp.pc {
            self.append(Line::Pc { s: p.s, e: p.last });
        }
        info!("playtime: wrote out the spans the last run left open");
    }

    /// Only the primary instance calls this; a --reload launch that forwards its argv must not
    /// touch the running instance's checkpoint.
    /// `roster` is the call the user is in right now, read once a tick
    pub fn spawn_ticker<F>(self: &Arc<Self>, roster: F)
    where
        F: Fn() -> Option<CallRoster> + Send + 'static,
    {
        self.recover();
        let me = Arc::clone(self);
        let _ = std::thread::Builder::new().name("clipdip-playtime".into()).spawn(move || loop {
            me.tick(roster());
            std::thread::sleep(TICK);
        });
    }

    fn tick(&self, roster: Option<CallRoster>) {
        let now = now_ms();
        let mut st = self.state.lock().unwrap();
        self.reload_enabled(&mut st, now);
        if !st.enabled {
            return;
        }
        let last = st.open.pc.as_ref().map(|p| p.last);
        if let Some(last) = last.filter(|l| now - l > GAP_MS) {
            // slept or hibernated: both spans end where the ticks stopped, the game goes on after
            let pc = st.open.pc.take().unwrap();
            self.append(Line::Pc { s: pc.s, e: last });
            if let Some(g) = st.open.game.take() {
                let reopened = GameSpan {
                    s: now,
                    last: now,
                    away: 0,
                    away_since: g.away_since.map(|_| now),
                    ..g.clone()
                };
                self.close_game(&mut st, g, last);
                st.open.game = Some(reopened);
            }
            if let Some(c) = st.open.call.take() {
                self.close_call(c, last);
            }
        }
        match st.open.pc.as_mut() {
            Some(p) => p.last = now,
            None => st.open.pc = Some(PcSpan { s: now, last: now }),
        }
        if let Some(g) = st.open.game.as_mut() {
            g.last = now;
        }
        self.track_call(&mut st, roster, now);
        self.save_checkpoint(&st);
    }

    /// a new span whenever the channel or the people in it change, so each line has one roster.
    /// alone in a channel isn't playing with anyone, that isn't kept
    fn track_call(&self, st: &mut State, roster: Option<CallRoster>, now: i64) {
        let next = roster.and_then(|r| {
            let mut who: Vec<Person> = r
                .participants
                .iter()
                .filter(|p| !p.bot)
                .map(|p| Person {
                    id: p.id.clone(),
                    name: p.display_name().to_string(),
                    avatar: p.avatar_url.clone(),
                })
                .collect();
            who.sort_by(|a, b| a.id.cmp(&b.id));
            (who.len() >= 2).then_some((r.channel_id, r.channel_name, r.guild_id, who))
        });
        let same = match (&st.open.call, &next) {
            (Some(c), Some((ch, _, _, who))) => {
                c.ch == *ch && c.who.len() == who.len() && c.who.iter().zip(who).all(|(a, b)| a.id == b.id)
            }
            _ => false,
        };
        if same {
            let c = st.open.call.as_mut().unwrap();
            c.last = now;
            if let Some((_, name, _, who)) = next {
                // a rename or new avatar mid call, newest wins
                c.name = name;
                c.who = who;
            }
            return;
        }
        if let Some(c) = st.open.call.take() {
            self.close_call(c, now);
        }
        if let Some((ch, name, guild, who)) = next {
            st.open.call = Some(CallSpan { ch, name, guild, who, s: now, last: now });
        }
    }

    fn close_call(&self, c: CallSpan, end: i64) {
        if end - c.s < 30_000 {
            return;
        }
        self.append(Line::Call {
            ch: &c.ch,
            name: c.name.as_deref(),
            guild: c.guild.as_deref(),
            who: &c.who,
            s: c.s,
            e: end,
        });
    }

    /// config.toml is re-read only when its mtime moved, ClipLib's toggle writes it
    fn reload_enabled(&self, st: &mut State, now: i64) {
        let mtime = std::fs::metadata(&self.config_path).and_then(|m| m.modified()).ok();
        if mtime.is_some() && mtime == st.config_mtime {
            return;
        }
        st.config_mtime = mtime;
        let enabled = clipdip_core::config::Config::load_or_default(&self.config_path)
            .map(|c| c.playtime.enabled)
            .unwrap_or(true);
        if enabled == st.enabled {
            return;
        }
        st.enabled = enabled;
        info!(enabled, "playtime: tracking toggled");
        if enabled {
            st.since = now;
        } else {
            self.close_all(st, now);
            if let Some(dir) = &self.dir {
                let _ = std::fs::remove_file(dir.join(CHECKPOINT));
            }
        }
    }

    pub fn game_started(&self, session: &GameSession) {
        let now = now_ms();
        let mut st = self.state.lock().unwrap();
        if let Some(prev) = st.open.game.take() {
            self.close_game(&mut st, prev, now);
        }
        if !st.enabled {
            return;
        }
        let s = session.started_at_ms.max(st.last_end).max(st.since).min(now);
        st.open.game = Some(GameSpan {
            id: session.game.id.clone(),
            name: session.game.name.clone(),
            icon: session.game.icon_url.clone(),
            s,
            last: now,
            away: 0,
            away_since: None,
        });
        self.save_checkpoint(&st);
    }

    pub fn game_ended(&self) {
        let now = now_ms();
        let mut st = self.state.lock().unwrap();
        if let Some(g) = st.open.game.take() {
            self.close_game(&mut st, g, now);
            self.save_checkpoint(&st);
        }
    }

    /// focus left the game (`away`) or came back to it
    pub fn focus(&self, away: bool) {
        let now = now_ms();
        let mut st = self.state.lock().unwrap();
        let Some(g) = st.open.game.as_mut() else { return };
        match (away, g.away_since) {
            (true, None) => g.away_since = Some(now),
            (false, Some(t)) => {
                g.away += now - t;
                g.away_since = None;
            }
            _ => {}
        }
    }

    /// Recorder is quitting: everything open ends now.
    pub fn shutdown(&self) {
        let now = now_ms();
        let mut st = self.state.lock().unwrap();
        self.close_all(&mut st, now);
        if let Some(dir) = &self.dir {
            let _ = std::fs::remove_file(dir.join(CHECKPOINT));
        }
    }

    fn close_all(&self, st: &mut State, now: i64) {
        if let Some(g) = st.open.game.take() {
            self.close_game(st, g, now);
        }
        if let Some(c) = st.open.call.take() {
            let end = now.max(c.last);
            self.close_call(c, end);
        }
        if let Some(p) = st.open.pc.take() {
            self.append(Line::Pc { s: p.s, e: now.max(p.last) });
        }
    }

    fn close_game(&self, st: &mut State, g: GameSpan, end: i64) {
        let mut e = end;
        let mut away = g.away;
        if let Some(t) = g.away_since {
            if end - t >= TRAILING_AWAY_MS {
                e = t;
            } else {
                away += (end - t).max(0);
            }
        }
        if e - g.s < 60_000 {
            // under a minute is a launcher blip or a crash on start, not play
            return;
        }
        st.last_end = st.last_end.max(e);
        self.append(Line::Game {
            id: &g.id,
            name: &g.name,
            icon: g.icon.as_deref(),
            s: g.s,
            e,
            away: away.min(e - g.s),
        });
    }

    fn append(&self, mut line: Line) {
        let Some(dir) = &self.dir else { return };
        let cleared = cleared_at(dir);
        let (s, e) = match &mut line {
            Line::Pc { s, e } | Line::Game { s, e, .. } | Line::Call { s, e, .. } => {
                *s = (*s).max(cleared);
                (*s, *e)
            }
        };
        if e <= s {
            return;
        }
        let Ok(mut body) = serde_json::to_vec(&line) else { return };
        body.push(b'\n');
        if std::fs::create_dir_all(dir).is_err() {
            return;
        }
        let file = dir.join(format!("{}.jsonl", month_of(s)));
        let res = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&file)
            .and_then(|mut f| f.write_all(&body));
        if let Err(e) = res {
            warn!("playtime: append failed: {e}");
        }
    }

    fn save_checkpoint(&self, st: &State) {
        let Some(dir) = &self.dir else { return };
        if !st.enabled || std::fs::create_dir_all(dir).is_err() {
            return;
        }
        let Ok(body) = serde_json::to_vec(&st.open) else { return };
        let file = dir.join(CHECKPOINT);
        let tmp = dir.join("open.json.tmp");
        if std::fs::write(&tmp, body).is_ok() {
            let _ = std::fs::rename(&tmp, &file);
        }
    }
}

fn cleared_at(dir: &Path) -> i64 {
    std::fs::read_to_string(dir.join(CLEARED))
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(0)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// "2026-12" for a unix ms timestamp, UTC; readers load every file so the zone doesn't matter
fn month_of(ms: i64) -> String {
    // days to civil date, Howard Hinnant's algorithm
    let z = ms.div_euclid(86_400_000) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}")
}

#[cfg(test)]
mod tests {
    use super::month_of;

    #[test]
    fn months() {
        assert_eq!(month_of(0), "1970-01");
        // 2026-12-05T14:40:00Z
        assert_eq!(month_of(1_796_481_600_000), "2026-12");
        // 2024-02-29T23:59:59Z, leap day
        assert_eq!(month_of(1_709_251_199_000), "2024-02");
        assert_eq!(month_of(1_709_251_200_000), "2024-03");
    }
}
