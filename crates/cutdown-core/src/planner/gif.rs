//! GIF has no bitrate. Its size follows from the frame size, the frame rate, and how
//! many colors the picture uses, so Fit to size lowers those until the file fits.
use super::*;

/// Browsers slow down GIFs with very short frame times.
pub(super) const MAX_FPS: f64 = 30.0;
const MAX_SECONDS: f64 = 15.0;
const MIN_WIDTH: u32 = 240;
/// Aim below the limit. Smaller frames have more detail per pixel.
const MARGIN: f64 = 0.92;
const LAST_MARGIN: f64 = 0.8;
const TIGHT_DITHER: &str = "bayer:bayer_scale=5";

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Palette {
    pub colors: u32,
    pub dither: &'static str,
}
impl Palette {
    pub fn new(mode: RateControl) -> Self {
        let (colors, dither) = match mode {
            RateControl::Quality(QualityStop::Low) => (128, "bayer:bayer_scale=4"),
            RateControl::Quality(
                QualityStop::High | QualityStop::NearLossless | QualityStop::MatchSource,
            ) => (256, "sierra2_4a"),
            _ => (256, "bayer:bayer_scale=3"),
        };
        Self { colors, dither }
    }
}

/// The parts of a plan that differ from every other codec.
pub(super) fn finish(plan: &mut ExportPlan) {
    plan.passes = 2;
    let e = &mut plan.estimate;
    e.overhead_bytes = 0;
    e.bits_per_pixel = None;
    let seconds = e.duration_seconds;
    if seconds > MAX_SECONDS {
        // Round up, so that this never reads as the limit itself.
        e.notes.push(format!(
            "Long GIF ({} s). Tenor and GIPHY cap at 14–15 s, and files get large. Trim it or raise the speed.",
            seconds.ceil()
        ));
    }
}

impl ExportPlan {
    /// How often to encode a GIF, or any other file, before giving up on a size limit.
    pub(crate) fn max_attempts(&self) -> u8 {
        if self.codec == VideoCodec::Gif { 4 } else { 3 }
    }

    /// Makes a GIF smaller after it came out at `size`, above the limit. Returns false
    /// when there is nothing left to lower.
    pub(crate) fn shrink_gif(&mut self, size: u64, last: bool) -> bool {
        let Some(target) = self.estimate.target_bytes else {
            return false;
        };
        let before = (self.palette, self.estimate.dimensions, self.estimate.fps);
        let needed = target as f64 / size as f64;
        let untouched = self.palette.colors > 128;
        self.palette = Palette {
            colors: if last { 64 } else { 128 },
            dither: TIGHT_DITHER,
        };
        if untouched && needed >= 1.0 / 1.45 && !last {
            return true;
        }

        let Dimensions { width, height } = self.estimate.dimensions;
        // Rounding the shape of an already rounded size would slowly change it.
        let shape = f64::from(self.full_size.height) / f64::from(self.full_size.width);
        let floor = f64::from(width.min(MIN_WIDTH));
        let fps = self.estimate.fps.as_f64();
        let margin = if last { LAST_MARGIN } else { MARGIN };
        let scaled = |rate: f64| f64::from(width) * (needed * fps / rate).sqrt().min(1.0) * margin;
        // A lower frame rate takes over part of what the width would have to give up.
        let mut rate = fps;
        let mut enough = if last {
            f64::INFINITY
        } else {
            f64::from(width) * 0.75
        };
        for step in [15.0, 12.0, 10.0, 8.0] {
            if step < rate && scaled(rate) < enough {
                rate = step;
                enough = floor;
            }
        }
        if rate < fps {
            self.estimate.fps = Rational {
                num: rate as u32,
                den: 1,
            };
        }
        let even = |value: f64| ((value / 2.0).round() as u32 * 2).max(2);
        let new_width = even(scaled(rate).max(floor)).min(width);
        self.estimate.dimensions = Dimensions {
            width: new_width,
            height: even(f64::from(new_width) * shape).min(height),
        };
        self.needs_scale = true;
        before != (self.palette, self.estimate.dimensions, self.estimate.fps)
    }

    /// What `shrink_gif` changed since `original`, for the user.
    pub(crate) fn gif_adjustment(&self, original: &Self) -> Option<String> {
        let (now, before) = (&self.estimate, &original.estimate);
        let limit = now.target_bytes? as f64 / 1e6;
        let d = now.dimensions;
        let size = (d != before.dimensions).then(|| format!("{}×{}", d.width, d.height));
        let fps = (now.fps != before.fps).then(|| format!("{:.0} fps", now.fps.as_f64()));
        let verb = if size.is_some() { "Scaled" } else { "Reduced" };
        let colors = self.palette.colors;
        // Between 256 and 128 colors, the smaller picture is what stands out.
        let colors = (colors < 128
            || (colors < original.palette.colors && size.is_none() && fps.is_none()))
        .then(|| format!("{colors} colors"));
        let changes: Vec<_> = [size, fps, colors].into_iter().flatten().collect();
        (!changes.is_empty()).then(|| format!("{verb} to {} to fit {limit} MB", changes.join(", ")))
    }
}
