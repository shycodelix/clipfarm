//! Draw one sector of the engine's procedural world in a terminal.
//!
//! The engine's generator is plain Rust, so the same square a browser streams
//! can be drawn here with no renderer, no browser and no wasm. A clip that
//! names a sector can be checked against it: same seed, same digest, same
//! hillside.
//!
//!     cargo run -p clipfarm-avante --example sector_tiles -- 7 0 0 12
//!
//! Arguments are `seed sx sy cells`; all optional, defaulting to `7 0 0 12`.

use avante_engine::procgen::{height_cm, sector_plan, HEIGHT_CM, SECTOR_M};

/// One character per cell, brightest for the highest ground.
const RAMP: [char; 8] = [' ', '.', ':', '-', '=', '+', '*', '#'];

fn main() {
    let mut args = std::env::args().skip(1);
    let seed: u32 = args
        .next()
        .and_then(|value| value.parse().ok())
        .unwrap_or(7);
    let sx: i32 = args
        .next()
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    let sy: i32 = args
        .next()
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    let cells: u32 = args
        .next()
        .and_then(|value| value.parse().ok())
        .unwrap_or(12)
        .clamp(1, 64);

    let plan = sector_plan(seed, sx, sy, 0);
    println!(
        "sector ({sx},{sy}) of seed {seed}: digest {}, biome {}, {} props",
        plan.digest,
        plan.biome,
        plan.props.len(),
    );

    let step = f64::from(SECTOR_M) / f64::from(cells);
    let origin_x = f64::from(sx * SECTOR_M);
    let origin_z = f64::from(sy * SECTOR_M);
    let mut map = String::with_capacity((cells * (cells + 1)) as usize);
    for row in 0..cells {
        for column in 0..cells {
            let x = origin_x + (f64::from(column) + 0.5) * step;
            let z = origin_z + (f64::from(row) + 0.5) * step;
            let share = height_cm(seed, x, z) as f32 / HEIGHT_CM as f32;
            let index = (share * (RAMP.len() - 1) as f32).round() as usize;
            map.push(RAMP[index.min(RAMP.len() - 1)]);
        }
        map.push('\n');
    }
    print!("{map}");
}
