#![warn(missing_docs)]

//! A small native boundary around the standalone Avante simulation crate.
//!
//! This adapter deliberately stays separate from Clipfarm's media pipeline and
//! desktop app. It keeps upstream engine types behind a Clipfarm-owned API.

use avante_engine::{Input, World};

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
    use super::{Controls, Session};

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
}
