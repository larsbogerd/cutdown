//! Fit to size advice. Every fix is planned for real before it is offered, so a
//! button never promises something the export can't do.
use super::*;

const MAX_FIXES: usize = 3;
const HEIGHTS: [u32; 4] = [1080, 720, 480, 360];
/// Below 480p is a last resort for clips that don't fit otherwise.
const SMALLEST_USUAL: u32 = 480;

// Lower is better. Costs add up, so a combination ranks by its worst change.
const COST_CAP_FPS: u32 = 1;
const COST_HEVC: u32 = 1 << 1;
const COST_HEIGHTS: [u32; 4] = [1 << 2, 1 << 3, 1 << 4, 1 << 8];
const COST_HALVE_FPS: u32 = 1 << 5;
const COST_AV1: u32 = 1 << 6;
const COST_MIX_AUDIO: u32 = 1 << 7;

/// How far each setting moves from the current one. Zero keeps it.
#[derive(Clone, Copy, Default, PartialEq)]
struct Steps {
    resolution: usize,
    fps: usize,
    codec: usize,
    mix: usize,
}
impl Steps {
    /// True when `self` fixes the same problem with no larger change anywhere.
    fn beats(self, other: Self) -> bool {
        self != other
            && self.resolution <= other.resolution
            && self.fps <= other.fps
            && self.codec <= other.codec
            && self.mix <= other.mix
    }
}

struct Candidate {
    changes: Vec<FixChange>,
    settings: ExportSettings,
    steps: Steps,
    cost: u32,
    plan: ExportPlan,
}
impl Candidate {
    fn viability(&self) -> ViabilityLevel {
        self.plan.estimate.viability
    }
    fn is_tiny(&self) -> bool {
        let d = self.plan.estimate.dimensions;
        self.steps.resolution > 0 && d.width.min(d.height) < SMALLEST_USUAL
    }
    /// Share of the bitrate that would look sharp.
    fn sharpness(&self, m: &MediaInfo) -> f64 {
        let e = &self.plan.estimate;
        let moving = moving_pixels(m, e.dimensions, e.fps, e.speed);
        let (_, sharp) = bitrate_bounds(self.plan.codec, moving);
        self.plan.budget_bitrate() as f64 / sharp
    }
}

/// Adds fixes to an estimate that is soft or doesn't fit. When nothing makes it
/// fit, adds the length and the limit that would.
pub(super) fn advise(
    plan: ExportPlan,
    m: &MediaInfo,
    s: &ExportSettings,
    caps: &HardwareCapabilities,
) -> ExportEstimate {
    let level = plan.estimate.viability;
    if level == ViabilityLevel::Green || plan.estimate.target_bytes.is_none() {
        return plan.estimate;
    }
    let red = level == ViabilityLevel::Red;
    let source_seconds = plan.source_us as f64 / 1e6;
    let candidates = candidates(&plan, m, s, caps, red);
    let fixes: Vec<_> = choose(&candidates, m, red)
        .into_iter()
        .map(|c| ViabilityFix {
            changes: c.changes.clone(),
            resulting_viability: c.viability(),
            slower: !c.plan.is_hardware() && (plan.is_hardware() || c.plan.codec != plan.codec),
        })
        .collect();
    let mut estimate = plan.estimate;
    if red && fixes.is_empty() {
        let mut settings: Vec<_> = candidates.into_iter().map(|c| c.settings).collect();
        settings.push(s.clone());
        estimate.longest_fitting_seconds =
            longest_fitting_seconds(m, &settings, caps, source_seconds);
        estimate.smallest_limit_mb = smallest_limit_mb(m, &settings, caps);
        // The smallest possible limit can require several other changes.
        // A button that changes only the limit must work on its own.
        estimate.same_settings_limit_mb = smallest_limit_mb(m, std::slice::from_ref(s), caps);
    }
    estimate.fixes = fixes;
    estimate
}

/// Every combination this computer can export without changing the file type or
/// switching between HDR and SDR.
fn candidates(
    current: &ExportPlan,
    m: &MediaInfo,
    s: &ExportSettings,
    caps: &HardwareCapabilities,
    red: bool,
) -> Vec<Candidate> {
    let e = &current.estimate;
    // Step, cost and the change itself. The first entry keeps the setting.
    let mut resolutions = vec![(0, 0, None)];
    let short = e.dimensions.width.min(e.dimensions.height);
    for (i, height) in HEIGHTS.into_iter().enumerate() {
        if height < short && (red || height >= SMALLEST_USUAL) {
            let change = FixChange::Resolution(scaled(e.dimensions, height));
            resolutions.push((i + 1, COST_HEIGHTS[i], Some(change)));
        }
    }
    let mut rates = vec![(0, 0, None)];
    let capped = capped_fps(e.fps);
    if let Some(fps) = capped {
        rates.push((1, COST_CAP_FPS, Some(FixChange::Fps(fps))));
    }
    if let Some(fps) = halved_fps(capped.unwrap_or(e.fps)) {
        rates.push((2, COST_HALVE_FPS, Some(FixChange::Fps(fps))));
    }
    let mut codecs = vec![(0, 0, None)];
    let allowed = current.container.codecs();
    if allowed.contains(&VideoCodec::Hevc) && matches!(s.codec, VideoCodec::H264 | VideoCodec::Vp9)
    {
        codecs.push((1, COST_HEVC, Some(FixChange::Codec(VideoCodec::Hevc))));
    }
    if allowed.contains(&VideoCodec::Av1) && s.codec != VideoCodec::Av1 {
        codecs.push((2, COST_AV1, Some(FixChange::Codec(VideoCodec::Av1))));
    }
    let mut mixes = vec![(0, 0, None)];
    if red && current.audio.len() > 1 {
        mixes.push((1, COST_MIX_AUDIO, Some(FixChange::MixAudio)));
    }

    let mut found = Vec::new();
    for codec in &codecs {
        for resolution in &resolutions {
            for fps in &rates {
                for mix in &mixes {
                    let parts = [codec, resolution, fps, mix];
                    let changes: Vec<_> = parts.iter().filter_map(|part| part.2).collect();
                    if changes.is_empty() {
                        continue;
                    }
                    let mut settings = s.clone();
                    for change in &changes {
                        change.apply(&mut settings);
                    }
                    let Ok(plan) = resolve(m, &settings, caps) else {
                        continue;
                    };
                    if plan.container != current.container
                        || plan.preserve_hdr != current.preserve_hdr
                    {
                        continue;
                    }
                    found.push(Candidate {
                        changes,
                        settings,
                        steps: Steps {
                            resolution: resolution.0,
                            fps: fps.0,
                            codec: codec.0,
                            mix: mix.0,
                        },
                        cost: parts.iter().map(|part| part.1).sum(),
                        plan,
                    });
                }
            }
        }
    }
    found
}

/// Up to three different trade-offs, best first.
fn choose<'a>(candidates: &'a [Candidate], m: &MediaInfo, red: bool) -> Vec<&'a Candidate> {
    let tier = |level, tiny| -> Vec<&Candidate> {
        candidates
            .iter()
            .filter(|c| c.viability() == level && c.is_tiny() == tiny)
            .collect()
    };
    let mut chosen = smallest_changes(tier(ViabilityLevel::Green, false));
    if red && chosen.is_empty() {
        chosen = smallest_changes(tier(ViabilityLevel::Green, true));
    }
    for tiny in [false, true] {
        if red && chosen.is_empty() {
            chosen = best_looking(tier(ViabilityLevel::Amber, tiny), m);
        }
    }
    chosen.sort_by_key(|c| c.cost);
    chosen.truncate(MAX_FIXES);
    chosen
}

/// Drops every fix that changes more than another one that also works.
fn smallest_changes(fixes: Vec<&Candidate>) -> Vec<&Candidate> {
    fixes
        .iter()
        .filter(|c| !fixes.iter().any(|other| other.steps.beats(c.steps)))
        .copied()
        .collect()
}

/// None of these look sharp, and the smallest change is often close to
/// unwatchable. Keep the sharpest few, with one fix per size and frame rate.
fn best_looking<'a>(mut fixes: Vec<&'a Candidate>, m: &MediaInfo) -> Vec<&'a Candidate> {
    // Only merge audio tracks when nothing fits without that.
    if fixes.iter().any(|c| c.steps.mix == 0) {
        fixes.retain(|c| c.steps.mix == 0);
    }
    // AV1 plays on fewer devices, so only use it when no other codec fits.
    let rank = |c: &Candidate| (c.steps.codec != 2, c.sharpness(m));
    let mut best: Vec<&Candidate> = Vec::new();
    for c in fixes {
        let same_picture = best
            .iter_mut()
            .find(|b| (b.steps.resolution, b.steps.fps) == (c.steps.resolution, c.steps.fps));
        match same_picture {
            Some(b) if rank(c) > rank(b) => *b = c,
            Some(_) => {}
            None => best.push(c),
        }
    }
    best.sort_by(|a, b| b.sharpness(m).total_cmp(&a.sharpness(m)));
    if let Some(sharpest) = best.first().map(|c| c.sharpness(m)) {
        best.retain(|c| c.sharpness(m) >= sharpest * 0.4);
    }
    best.truncate(MAX_FIXES);
    best
}

/// Longest trim in whole seconds that fits with at least one of `settings`.
fn longest_fitting_seconds(
    m: &MediaInfo,
    settings: &[ExportSettings],
    caps: &HardwareCapabilities,
    duration: f64,
) -> Option<f64> {
    let fits = |seconds: u64| {
        any_fits(m, settings, caps, |s| {
            s.trim_out = Some(s.trim_in + seconds as f64)
        })
    };
    let (mut low, mut high) = (0, duration as u64 + 1);
    while high - low > 1 {
        let middle = low + (high - low) / 2;
        if fits(middle) {
            low = middle;
        } else {
            high = middle;
        }
    }
    (low > 0).then_some(low as f64)
}

/// Smallest whole limit that fits with at least one of `settings`.
fn smallest_limit_mb(
    m: &MediaInfo,
    settings: &[ExportSettings],
    caps: &HardwareCapabilities,
) -> Option<u64> {
    let fits = |mb: u64| {
        any_fits(m, settings, caps, |s| {
            if let RateControl::FitToSize { target_mb, .. } = &mut s.rate_control {
                *target_mb = mb as f64;
            }
        })
    };
    let RateControl::FitToSize { target_mb, .. } = settings.first()?.rate_control else {
        return None;
    };
    let mut low = target_mb as u64;
    let mut high = low.checked_add(1)?;
    while !fits(high) {
        low = high;
        high = high.checked_mul(2)?;
    }
    while high - low > 1 {
        let middle = low + (high - low) / 2;
        if fits(middle) {
            high = middle;
        } else {
            low = middle;
        }
    }
    Some(high)
}

fn any_fits(
    m: &MediaInfo,
    settings: &[ExportSettings],
    caps: &HardwareCapabilities,
    edit: impl Fn(&mut ExportSettings),
) -> bool {
    settings.iter().any(|s| {
        let mut s = s.clone();
        edit(&mut s);
        resolve(m, &s, caps).is_ok_and(|p| p.estimate.viability != ViabilityLevel::Red)
    })
}

/// Same shape, with `short` pixels on the short side.
fn scaled(d: Dimensions, short: u32) -> Dimensions {
    let ratio = f64::from(short) / f64::from(d.width.min(d.height));
    let even = |n: u32| ((f64::from(n) * ratio / 2.0).round() as u32 * 2).max(2);
    Dimensions {
        width: even(d.width),
        height: even(d.height),
    }
}

/// 60 fps, or 59.94 for NTSC rates. None when the rate is already no higher.
fn capped_fps(fps: Rational) -> Option<Rational> {
    let ntsc = fps.den.is_multiple_of(1001);
    (fps.as_f64() > 60.5).then_some(if ntsc {
        Rational {
            num: 60000,
            den: 1001,
        }
    } else {
        Rational { num: 60, den: 1 }
    })
}

/// Half the frame rate keeps motion even. None at 30 fps or below.
fn halved_fps(fps: Rational) -> Option<Rational> {
    let rate = fps.as_f64();
    if rate <= 30.5 {
        return None;
    }
    if rate / 2.0 < 23.9 {
        return Some(Rational { num: 30, den: 1 });
    }
    // Above 30 fps doubling the denominator always fits in u32.
    let (mut a, mut b) = (fps.num, fps.den * 2);
    while b != 0 {
        (a, b) = (b, a % b);
    }
    Some(Rational {
        num: fps.num / a,
        den: fps.den * 2 / a,
    })
}
