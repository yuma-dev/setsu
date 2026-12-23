/// the curve between the middle two of four samples, t from 0 to 1. a straight line takes the highs away
pub fn between([a, b, c, d]: [f32; 4], t: f32) -> f32 {
    let bend = 2.0 * a - 5.0 * b + 4.0 * c - d + t * (3.0 * (b - c) + d - a);
    b + 0.5 * t * (c - a + t * bend)
}
