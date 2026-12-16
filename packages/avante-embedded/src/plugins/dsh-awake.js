/* dsh-awake — keeps a long run awake and releases on exit, error or
   completion. `caffeinate -i -w` on macOS, `systemd-inhibit` on Linux,
   `SetThreadExecutionState` on Windows, `navigator.wakeLock` in a Desktop OS
   tab. Upstream `dsh`, MIT. `/awake on|off|status`. */

/** The command that holds a machine awake for a process, per platform. */
export function awakeCommand(platform, pid = null) {
  const name = String(platform || "").toLowerCase();
  const watching = Number.isInteger(pid) ? ` -w ${pid}` : "";
  if (name === "darwin" || name === "macos" || name === "mac") return `caffeinate -i${watching}`;
  if (name === "linux") return `systemd-inhibit --what=idle:sleep --why="avante run" --mode=block sleep infinity`;
  if (name === "win32" || name === "windows") return "SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)";
  if (name === "browser" || name === "tab") return "navigator.wakeLock.request('screen')";
  return null;
}

export const dshAwake = {
  id: "dsh-awake",
  summary: "Holds the machine awake for a long run and releases it on exit, error or completion.",
  licence: "MIT",
  create({ platform = null, pid = null } = {}) {
    let on = false;
    return {
      awake({ action = "status", platform: asked = null } = {}) {
        if (action === "on") {
          const command = awakeCommand(asked || platform, pid);
          if (!command) return { ok: false, on, reason: `no keep-awake command for ${asked || platform}` };
          on = true;
          return { ok: true, on, command };
        }
        if (action === "off") {
          on = false;
          return { ok: true, on };
        }
        return { ok: true, on, command: awakeCommand(asked || platform, pid) };
      },
      release(reason = "completion") {
        on = false;
        return { on, reason };
      },
      get on() {
        return on;
      },
    };
  },
};
