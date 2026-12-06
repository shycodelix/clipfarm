#![warn(missing_docs)]

//! A small native boundary around the standalone Avante simulation crate.
//!
//! This adapter deliberately stays separate from Clipfarm's media pipeline and
//! desktop app. It keeps upstream engine types behind a Clipfarm-owned API.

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
    use super::{Controls, Session, API_VERSION, CARTRIDGE_FORMAT, CARTRIDGE_VERSION};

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
