//! The seven runtime plugins, at the desk.
//!
//! Master brief section 23. One row per plugin, on by default, and every one
//! can be switched off on its own. The ids are the same ids the engine's
//! JavaScript host uses, so `/plugins` means one thing on every surface.
//!
//! Wired into the app state: `app::ClipfarmApp` owns a `PluginHost`, and the
//! command palette's `/plugins` rows toggle it. `dsh-awake` runs through
//! [`awake_command`] on long jobs.

/// One plugin: its id, what it does, and whether it starts on.
#[derive(Debug)]
pub struct Plugin {
    /// The id `/plugins <id>` takes. It is the engine's id, not a desk-only name.
    pub id: &'static str,
    /// One line a person can read.
    pub summary: &'static str,
    /// Whether it is on when the desk starts.
    pub default_on: bool,
}

/// The seven, in the order the brief lists them.
pub const PLUGINS: [Plugin; 7] = [
    Plugin { id: "reasoning-effort-router", summary: "Scales the thinking budget by task; a manual pick wins.", default_on: true },
    Plugin { id: "rea", summary: "Keeps a bounded reasoning trace from the lane's own fields.", default_on: true },
    Plugin { id: "context-compressor", summary: "At 65% of the window, old turns become a checkpoint plus the memory deltas.", default_on: true },
    Plugin { id: "system-prompt-rewriter", summary: "Builds the prompt for one model family and one surface.", default_on: true },
    Plugin { id: "tool-call-leak-guard", summary: "Stops a raw tool call, a JSON argument blob, a CoT delimiter or a secret from reaching a screen.", default_on: true },
    Plugin { id: "degeneration-guard", summary: "Catches a token loop, a stall, a cut reply or a patch that failed twice.", default_on: true },
    Plugin { id: "dsh-awake", summary: "Holds the machine awake for a long run and releases it on exit.", default_on: true },
];

/// The host: one switch per plugin, and the one place a switch is read.
pub struct PluginHost {
    off: Vec<&'static str>,
}

impl PluginHost {
    /// Every plugin on, which is how the desk starts.
    pub fn new() -> Self {
        Self { off: Vec::new() }
    }

    /// A plugin by id, or `None`. An unknown id is never a silent no-op.
    pub fn find(&self, id: &str) -> Option<&'static Plugin> {
        PLUGINS.iter().find(|plugin| plugin.id == id)
    }

    /// Whether a plugin runs. An unknown id is off, because nothing runs it.
    pub fn enabled(&self, id: &str) -> bool {
        self.find(id).is_some() && !self.off.contains(&id_static(id))
    }

    /// Switch one, and answer its new state. An unknown id is an error.
    pub fn toggle(&mut self, id: &str) -> Result<bool, String> {
        let plugin = self
            .find(id)
            .ok_or_else(|| format!("no plugin named {id}"))?;
        if let Some(at) = self.off.iter().position(|row| *row == plugin.id) {
            self.off.remove(at);
            Ok(true)
        } else {
            self.off.push(plugin.id);
            Ok(false)
        }
    }

    /// `/plugins`: one line per plugin, with its state.
    pub fn list(&self) -> Vec<String> {
        PLUGINS
            .iter()
            .map(|plugin| {
                let state = if self.enabled(plugin.id) {
                    "on "
                } else {
                    "off"
                };
                format!("{state} {} — {}", plugin.id, plugin.summary)
            })
            .collect()
    }
}

/// A `&'static str` for an id the caller owns: only a known id can match, so
/// this is only called after `find` succeeded.
fn id_static(id: &str) -> &'static str {
    PLUGINS
        .iter()
        .find(|plugin| plugin.id == id)
        .map(|plugin| plugin.id)
        .unwrap_or("")
}

impl Default for PluginHost {
    fn default() -> Self {
        Self::new()
    }
}

/// The keep-awake command for a platform, or `None` for one with no answer.
pub fn awake_command(platform: &str, pid: Option<u32>) -> Option<String> {
    match platform {
        "macos" | "darwin" => Some(match pid {
            Some(pid) => format!("caffeinate -i -w {pid}"),
            None => "caffeinate -i".to_string(),
        }),
        "linux" => Some(
            "systemd-inhibit --what=idle:sleep --why=\"avante run\" --mode=block sleep infinity"
                .to_string(),
        ),
        "windows" => {
            Some("SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)".to_string())
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seven_plugins_with_the_engines_ids() {
        assert_eq!(PLUGINS.len(), 7);
        let ids: Vec<&str> = PLUGINS.iter().map(|plugin| plugin.id).collect();
        assert_eq!(
            ids,
            vec![
                "reasoning-effort-router",
                "rea",
                "context-compressor",
                "system-prompt-rewriter",
                "tool-call-leak-guard",
                "degeneration-guard",
                "dsh-awake",
            ]
        );
    }

    #[test]
    fn every_plugin_starts_on_and_switches_off_alone() {
        for plugin in PLUGINS.iter() {
            let mut host = PluginHost::new();
            assert!(host.enabled(plugin.id), "{} starts on", plugin.id);
            assert_eq!(
                host.toggle(plugin.id),
                Ok(false),
                "{} switches off",
                plugin.id
            );
            assert!(!host.enabled(plugin.id), "{} is off", plugin.id);
            assert_eq!(host.toggle(plugin.id), Ok(true), "{} comes back", plugin.id);
            assert!(host.enabled(plugin.id), "{} is on again", plugin.id);
        }
    }

    #[test]
    fn one_switch_does_not_stop_another() {
        let mut host = PluginHost::new();
        host.toggle("rea").expect("rea exists");
        assert!(!host.enabled("rea"));
        assert!(host.enabled("dsh-awake"));
    }

    #[test]
    fn an_unknown_id_is_an_error_and_never_runs() {
        let mut host = PluginHost::new();
        assert!(host.toggle("nope").is_err());
        assert!(!host.enabled("nope"));
    }

    #[test]
    fn the_list_is_seven_lines_with_a_state() {
        let host = PluginHost::new();
        let lines = host.list();
        assert_eq!(lines.len(), 7);
        assert!(lines
            .iter()
            .all(|line| line.starts_with("on ") || line.starts_with("off")));
    }

    #[test]
    fn keep_awake_names_the_platform_and_releases() {
        assert_eq!(
            awake_command("macos", Some(42)).unwrap(),
            "caffeinate -i -w 42"
        );
        assert!(awake_command("linux", None)
            .unwrap()
            .starts_with("systemd-inhibit"));
        assert!(awake_command("windows", None)
            .unwrap()
            .starts_with("SetThreadExecutionState"));
        assert!(awake_command("beos", None).is_none());
    }
}
