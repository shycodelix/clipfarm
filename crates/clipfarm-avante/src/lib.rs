#![warn(missing_docs)]

//! A small native boundary around the standalone Avante simulation crate.
//!
//! This adapter deliberately stays separate from Clipfarm's media pipeline and
//! desktop app. It keeps upstream engine types behind a Clipfarm-owned API.

use avante_engine::procgen::{height_cm, HEIGHT_CM, SECTOR_M};
use avante_engine::{Input, World};

/// Cartridge format name emitted by [`Session::cartridge_json`].
///
/// `scripts/sync-avante.mjs` publishes this value in `avante.manifest.json`, so the
/// engine revision and the cartridge contract it was verified against travel together.
pub const CARTRIDGE_FORMAT: &str = "avante.cartridge";

/// Cartridge schema version this adapter reads and writes.
pub const CARTRIDGE_VERSION: u32 = 1;

/// Version of this adapter's own `Controls`/`Session`/`Snapshot` API.
///
/// Bump it when a Clipfarm-owned type or signature changes; the sync manifest
/// records the value next to the engine revision it was tested with.
pub const API_VERSION: &str = "clipfarm-avante/1";

/// Shades [`sector_ascii`] draws with, darkest to brightest.
pub const SECTOR_RAMP: [char; 8] = [' ', '.', ':', '-', '=', '+', '*', '#'];

/// Draws one sector of the engine's procedural world as ASCII art.
///
/// One character per cell, the brightest for the highest ground; `cells` is
/// clamped to `1..=64` so a caller cannot ask for a map that will not fit a
/// terminal or a log. The generator is plain Rust, so a clip that names a
/// sector can be checked here without a renderer, a browser or wasm: same seed,
/// same digest, same hillside.
pub fn sector_ascii(seed: u32, sx: i32, sy: i32, cells: u32) -> String {
    let mut map = String::new();
    sector_ascii_into(&mut map, seed, sx, sy, cells);
    map
}

/// Draws one sector into an existing buffer, so a redraw loop does not allocate.
///
/// The buffer is cleared first, so each call replaces the map rather than
/// appending to the previous one; a buffer with room is not reallocated.
pub fn sector_ascii_into(map: &mut String, seed: u32, sx: i32, sy: i32, cells: u32) {
    let cells = cells.clamp(1, 64);
    let step = f64::from(SECTOR_M) / f64::from(cells);
    let origin_x = f64::from(sx * SECTOR_M);
    let origin_z = f64::from(sy * SECTOR_M);
    map.clear();
    map.reserve((cells * (cells + 1)) as usize);
    for row in 0..cells {
        for column in 0..cells {
            let x = origin_x + (f64::from(column) + 0.5) * step;
            let z = origin_z + (f64::from(row) + 0.5) * step;
            map.push(sector_shade(height_cm(seed, x, z)));
        }
        map.push('\n');
    }
}

/// The shade for one height, in centimetres.
///
/// Shared with the example and with any caller that draws its own grid, so the
/// ramp cannot drift from the sampler.
pub fn sector_shade(height_cm: i32) -> char {
    let share = height_cm as f32 / HEIGHT_CM as f32;
    let index = (share * (SECTOR_RAMP.len() - 1) as f32).round() as usize;
    SECTOR_RAMP[index.min(SECTOR_RAMP.len() - 1)]
}

/// Controls for one simulation frame.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Controls {
    /// Forward/backward movement in the walk mode.
    pub forward: f32,
    /// Left/right movement in the walk mode.
    pub right: f32,
    /// Vehicle throttle in the range expected by Avante.
    pub throttle: f32,
    /// Vehicle brake in the range expected by Avante.
    pub brake: f32,
    /// Vehicle steering in the range expected by Avante.
    pub steer: f32,
    /// Whether the walker should jump.
    pub jump: bool,
    /// Whether the vehicle should shift automatically.
    pub auto_shift: bool,
    /// Whether the vehicle handbrake is held.
    pub handbrake: bool,
}

/// Stable Clipfarm-owned snapshot of a native Avante session.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Snapshot {
    /// Player position in world coordinates.
    pub position: [f32; 3],
    /// Player velocity in world coordinates.
    pub velocity: [f32; 3],
    /// Number of fixed simulation steps completed.
    pub ticks: u64,
    /// Number of living targets in the scene.
    pub alive_targets: usize,
    /// Distance accumulated by the simulation.
    pub distance: f32,
    /// Current vehicle speed.
    pub vehicle_speed: f32,
    /// Current vehicle gear.
    pub vehicle_gear: u8,
    /// Whether the session is in vehicle mode.
    pub driving: bool,
}

/// One deterministic native Avante session.
pub struct Session {
    world: World,
}

impl Session {
    /// Creates a session with a deterministic random seed.
    pub fn new(seed: u64) -> Self {
        Self {
            world: World::new(seed),
        }
    }

    /// Adds a target and returns its stable entity index.
    pub fn spawn_target(&mut self, position: [f32; 3], radius: f32) -> u32 {
        self.world
            .spawn_target(position[0], position[1], position[2], radius)
            .index
    }

    /// Adds an axis-aligned box and returns its stable entity index.
    pub fn spawn_box(&mut self, min: [f32; 3], max: [f32; 3]) -> u32 {
        self.world.spawn_box(min, max).index
    }

    /// Selects walker or vehicle simulation mode.
    pub fn set_driving(&mut self, driving: bool) {
        self.world.driving = driving;
        self.world.player[1] = if driving { 0.7 } else { 1.65 };
    }

    /// Advances the fixed-step simulation and returns the number of steps run.
    pub fn advance(&mut self, elapsed_seconds: f32, controls: Controls) -> u32 {
        self.world.advance(
            elapsed_seconds,
            &Input {
                forward: controls.forward,
                right: controls.right,
                throttle: controls.throttle,
                brake: controls.brake,
                steer: controls.steer,
                jump: controls.jump,
                auto_shift: controls.auto_shift,
                handbrake: controls.handbrake,
                ..Input::default()
            },
        )
    }

    /// Returns the stable adapter snapshot without exposing Avante's world type.
    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            position: self.world.player,
            velocity: self.world.velocity,
            ticks: self.world.ticks,
            alive_targets: self.world.alive_targets(),
            distance: self.world.distance,
            vehicle_speed: self.world.car.speed,
            vehicle_gear: self.world.car.gear,
            driving: self.world.driving,
        }
    }

    /// Serializes the scene using Avante's versioned cartridge representation.
    pub fn cartridge_json(&self) -> String {
        self.world.to_json()
    }
}

#[cfg(test)]
mod tests {
    use super::{
        sector_ascii, sector_ascii_into, sector_shade, Controls, Session, API_VERSION,
        CARTRIDGE_FORMAT, CARTRIDGE_VERSION, SECTOR_RAMP,
    };

    #[test]
    fn a_sector_map_is_square_and_only_uses_the_ramp() {
        let map = sector_ascii(7, 0, 0, 8);
        let lines: Vec<&str> = map.lines().collect();
        assert_eq!(lines.len(), 8, "one line per cell row");
        for line in &lines {
            assert_eq!(line.chars().count(), 8, "one character per cell column");
            assert!(line.chars().all(|shade| SECTOR_RAMP.contains(&shade)));
        }
        assert!(map.ends_with('\n'), "the map ends with a line break");
        assert!(
            lines
                .iter()
                .collect::<std::collections::BTreeSet<_>>()
                .len()
                > 1,
            "a sector is not flat"
        );
    }

    #[test]
    fn a_sector_map_is_deterministic_and_clamped() {
        assert_eq!(sector_ascii(7, 0, 0, 12), sector_ascii(7, 0, 0, 12));
        assert_ne!(sector_ascii(7, 0, 0, 12), sector_ascii(7, 1, 0, 12));
        // A request outside the range is clamped, not rejected and not a panic.
        assert_eq!(sector_ascii(7, 0, 0, 0).lines().count(), 1);
        assert_eq!(sector_ascii(7, 0, 0, 1_000).lines().count(), 64);
    }

    #[test]
    fn an_existing_buffer_redraws_without_growing() {
        let mut map = String::with_capacity(4096);
        let pointer = map.as_ptr();
        sector_ascii_into(&mut map, 7, 0, 0, 12);
        assert_eq!(map, sector_ascii(7, 0, 0, 12), "reuse draws the same map");
        assert_eq!(
            map.as_ptr(),
            pointer,
            "a buffer with room is not reallocated"
        );
        sector_ascii_into(&mut map, 7, 0, 0, 6);
        assert_eq!(
            map.lines().count(),
            6,
            "the next draw replaces the map, not appends"
        );
    }

    #[test]
    fn the_shade_is_the_sampled_height() {
        use avante_engine::procgen::{height_cm, SECTOR_M};
        let cells = 8u32;
        let step = f64::from(SECTOR_M) / f64::from(cells);
        let map = sector_ascii(4242, 2, -1, cells);
        for (row, line) in map.lines().enumerate() {
            for (column, shade) in line.chars().enumerate() {
                let x = f64::from(2 * SECTOR_M) + (f64::from(column as u32) + 0.5) * step;
                let z = f64::from(-SECTOR_M) + (f64::from(row as u32) + 0.5) * step;
                assert_eq!(
                    shade,
                    sector_shade(height_cm(4242, x, z)),
                    "cell ({row},{column}) does not shade its own sample"
                );
            }
        }
    }

    #[test]
    fn seeded_sessions_replay_identical_native_frames() {
        let mut left = Session::new(0x4a17);
        let mut right = Session::new(0x4a17);
        assert_eq!(
            left.spawn_target([0.0, 1.5, -20.0], 0.45),
            right.spawn_target([0.0, 1.5, -20.0], 0.45)
        );
        let controls = Controls {
            forward: 1.0,
            right: 0.25,
            ..Controls::default()
        };

        for _ in 0..120 {
            left.advance(1.0 / 60.0, controls);
            right.advance(1.0 / 60.0, controls);
        }

        assert_eq!(left.snapshot(), right.snapshot());
        assert!(left.snapshot().ticks > 0);
        assert!(left.snapshot().distance > 0.0);
        assert!(left
            .cartridge_json()
            .contains("\"format\":\"avante.cartridge\""));
    }

    #[test]
    fn the_cartridge_still_uses_the_declared_contract() {
        let mut session = Session::new(7);
        session.spawn_target([1.0, 1.5, -4.0], 0.4);
        session.spawn_box([-2.0, 0.0, -8.0], [2.0, 3.0, -6.0]);
        let cartridge = session.cartridge_json();

        // The two constants are the contract the sync manifest publishes; if
        // upstream renames the format or bumps the version, this fails before a
        // consumer reads a cartridge it does not understand.
        assert_eq!(CARTRIDGE_FORMAT, "avante.cartridge");
        assert_eq!(CARTRIDGE_VERSION, 1);
        assert!(cartridge.starts_with(&format!(
            "{{\"format\":\"{CARTRIDGE_FORMAT}\",\"version\":{CARTRIDGE_VERSION}"
        )));
        assert!(cartridge.ends_with('}'));
        assert!(API_VERSION.starts_with("clipfarm-avante/"));
    }

    #[test]
    fn one_thousand_steps_stay_within_a_fixed_step_budget() {
        // A reproducible throughput baseline, not a hard timing budget: the
        // assertion is that every requested step runs, so a future engine bump
        // that silently drops steps fails here instead of in a consumer.
        let mut session = Session::new(0x5eed);
        for index in 0..8 {
            session.spawn_target([index as f32 - 4.0, 1.5, -12.0], 0.45);
            session.spawn_box(
                [index as f32 - 4.0, 0.0, -30.0],
                [index as f32 - 3.0, 2.0, -29.0],
            );
        }
        let controls = Controls {
            forward: 1.0,
            right: 0.5,
            ..Controls::default()
        };

        let started = std::time::Instant::now();
        let mut steps = 0u32;
        for _ in 0..1_000 {
            steps += session.advance(1.0 / 60.0, controls);
        }
        let elapsed = started.elapsed();
        let achieved = session.snapshot().ticks;
        let seconds = elapsed.as_secs_f64().max(f64::EPSILON);

        // The engine runs a fixed timestep, so one 60 Hz frame may take more than
        // one step. A thousand frames must never take fewer than a thousand.
        assert!(
            steps >= 1_000,
            "1,000 frames advanced the world only {steps} steps"
        );
        assert_eq!(
            u64::from(steps),
            achieved,
            "the tick counter must track the steps that ran"
        );
        println!(
            "clipfarm-avante: {steps} steps over 1,000 frames in {elapsed:?} ({:.0} steps/s, {:.1} us/step)",
            f64::from(steps) / seconds,
            seconds * 1e6 / f64::from(steps)
        );
    }
}
