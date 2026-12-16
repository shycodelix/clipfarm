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

use avante_engine::procgen::sector_plan;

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

    // The map itself lives in the adapter, where it has tests; this example is
    // only the argument parsing and the header.
    print!("{}", clipfarm_avante::sector_ascii(seed, sx, sy, cells));
}
