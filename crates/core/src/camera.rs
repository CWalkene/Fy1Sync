//! Streamer camera crop: tighten a rough user box to the camera's own rectangle.
//!
//! RGB contrast at two spatial scales preserves chromatic and softly compressed borders.
//! Persistent finite lines, rounded-corner support and joint rectangle closure distinguish
//! a camera from moving game edges and shorter interior objects. Comparable separate
//! rectangles are reported as ambiguous rather than silently selecting or joining them.

use serde::{Deserialize, Serialize};

use crate::RoiRect;

#[derive(Clone, Debug)]
pub struct CameraFrame {
    /// Packed RGBA pixels; alpha is ignored for opaque decoded video frames.
    pub data: Vec<u8>,
    pub width: usize,
    pub height: usize,
}

#[derive(Clone, Copy, Debug)]
pub struct CameraFrameRef<'a> {
    /// Packed RGBA pixels; alpha is ignored for opaque decoded video frames.
    pub data: &'a [u8],
    pub width: usize,
    pub height: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraTighten {
    pub roi: RoiRect,
    /// Which sides moved to a detected edge: left, top, right, bottom.
    pub found: [bool; 4],
    /// Multiple separate, similarly supported targets require a narrower user selection.
    pub ambiguous: bool,
}

/// RGBA frames of one local analysis region and a rough box in that region's 0..1 space.
pub fn tighten_camera_box(frames: &[CameraFrame], rough: &RoiRect) -> CameraTighten {
    let refs: Vec<CameraFrameRef<'_>> = frames
        .iter()
        .map(|frame| CameraFrameRef {
            data: &frame.data,
            width: frame.width,
            height: frame.height,
        })
        .collect();
    tighten_camera_box_refs(&refs, rough)
}

/// Zero-copy variant operating on borrowed RGBA frame slices.
pub fn tighten_camera_box_refs(frames: &[CameraFrameRef<'_>], rough: &RoiRect) -> CameraTighten {
    let unchanged = CameraTighten {
        roi: rough.clone(),
        found: [false; 4],
        ambiguous: false,
    };
    let Some(first) = frames.first() else {
        return unchanged;
    };
    let (w, h) = (first.width, first.height);
    let Some(bytes) = w.checked_mul(h).and_then(|n| n.checked_mul(4)) else {
        return unchanged;
    };
    if w < 8
        || h < 8
        || w > 960
        || h > 960
        || !(3..=8).contains(&frames.len())
        || ![rough.x, rough.y, rough.w, rough.h]
            .iter()
            .all(|v| v.is_finite())
        || rough.x < 0.0
        || rough.y < 0.0
        || rough.w <= 0.0
        || rough.h <= 0.0
        || rough.x + rough.w > 1.0 + 1e-9
        || rough.y + rough.h > 1.0 + 1e-9
        || frames
            .iter()
            .any(|f| f.width != w || f.height != h || f.data.len() != bytes)
    {
        return unchanged;
    }
    let [l, t, r, b] = [
        clamp_px(rough.x * w as f64, w),
        clamp_px(rough.y * h as f64, h),
        clamp_px((rough.x + rough.w) * w as f64, w),
        clamp_px((rough.y + rough.h) * h as f64, h),
    ];
    if r <= l + 8 || b <= t + 8 {
        return unchanged;
    }
    let sharp = locate_camera(frames, rough, [l, t, r, b], 1);
    if sharp.ambiguous {
        return sharp;
    }
    let broad = locate_camera(frames, rough, [l, t, r, b], 4);
    if !sharp.found.iter().any(|&side| side) {
        return broad;
    }
    // Fine contrast on a monitor or furniture inside a softly compressed camera must
    // not prevent the enclosing, independently supported camera from being considered.
    // Near-identical detections retain sharp localization rather than the wider filter.
    let encloses = (sharp.roi.x - broad.roi.x) * w as f64 >= 3.0
        && (sharp.roi.y - broad.roi.y) * h as f64 >= 3.0
        && (broad.roi.x + broad.roi.w - sharp.roi.x - sharp.roi.w) * w as f64 >= 3.0
        && (broad.roi.y + broad.roi.h - sharp.roi.y - sharp.roi.h) * h as f64 >= 3.0;
    let edge_limit = FRAME_EDGE_SLACK as f64 + 0.5;
    let complete = (0..4)
        .filter(|&i| {
            broad.found[i]
                || [
                    broad.roi.x * w as f64 <= edge_limit,
                    broad.roi.y * h as f64 <= edge_limit,
                    (1.0 - broad.roi.x - broad.roi.w) * w as f64 <= edge_limit,
                    (1.0 - broad.roi.y - broad.roi.h) * h as f64 <= edge_limit,
                ][i]
        })
        .count()
        == 4;
    if !broad.ambiguous
        && complete
        && encloses
        && broad.roi.w * broad.roi.h > sharp.roi.w * sharp.roi.h * 1.2
    {
        broad
    } else {
        sharp
    }
}

fn locate_camera(
    frames: &[CameraFrameRef<'_>],
    rough: &RoiRect,
    [l, t, r, b]: [usize; 4],
    radius: usize,
) -> CameraTighten {
    let (w, h) = (frames[0].width, frames[0].height);
    let unchanged = CameraTighten {
        roi: rough.clone(),
        found: [false; 4],
        ambiguous: false,
    };
    let vertical = Lines::new(frames, [l, t, r, b], true, radius);
    let horizontal = Lines::new(frames, [l, t, r, b], false, radius);
    let mut lefts = vertical.candidates(-1);
    lefts.push(l);
    lefts.sort_unstable();
    lefts.dedup();
    let mut rights = vertical.candidates(1);
    rights.push(r);
    rights.sort_unstable();
    rights.dedup();
    let mut tops = horizontal.candidates(-1);
    tops.push(t);
    tops.sort_unstable();
    tops.dedup();
    let mut bottoms = horizontal.candidates(1);
    bottoms.push(b);
    bottoms.sort_unstable();
    bottoms.dedup();
    let max_span_h = tops
        .first()
        .zip(bottoms.last())
        .map_or(0, |(&min_t, &max_b)| max_b.saturating_sub(min_t));
    let max_bottom = bottoms.last().copied().unwrap_or(0);
    let mut ranked: Vec<Hypothesis> = Vec::new();
    for &nl in &lefts {
        for &nr in &rights {
            if nr <= nl + 12 {
                continue;
            }
            let width_px = nr - nl;
            let min_h = ((width_px as f64 / 3.2).floor() as usize).max(13);
            let max_h = (width_px as f64 / 0.45).ceil() as usize;
            if max_span_h < min_h || min_h > max_h {
                continue;
            }
            for &nt in &tops {
                let min_nb = nt + min_h;
                if max_bottom < min_nb {
                    break;
                }
                let max_nb = nt + max_h;
                for &nb in &bottoms {
                    if nb < min_nb {
                        continue;
                    }
                    if nb > max_nb {
                        break;
                    }
                    let aspect = width_px as f64 / (nb - nt) as f64;
                    if !(0.45..=3.2).contains(&aspect) {
                        continue;
                    }
                    let mut sides = [
                        vertical.evidence(nl, nt, nb),
                        horizontal.evidence(nt, nl, nr),
                        vertical.evidence(nr, nt, nb),
                        horizontal.evidence(nb, nl, nr),
                    ];
                    // Whether the two sides a side joins both end on it. That places a side
                    // whose own ends blend into the scene, and tells a side of the rectangle
                    // from a line inside it, which the neighbouring sides run straight past.
                    let ends = [
                        Lines::end_on(&horizontal, [nt, nb], nl, false),
                        Lines::end_on(&vertical, [nl, nr], nt, false),
                        Lines::end_on(&horizontal, [nt, nb], nr, true),
                        Lines::end_on(&vertical, [nl, nr], nb, true),
                    ];
                    if sides[0].is_none() && ends[0] {
                        sides[0] = vertical.blended(nl, nt, nb);
                    }
                    if sides[1].is_none() && ends[1] {
                        sides[1] = horizontal.blended(nt, nl, nr);
                    }
                    if sides[2].is_none() && ends[2] {
                        sides[2] = vertical.blended(nr, nt, nb);
                    }
                    if sides[3].is_none() && ends[3] {
                        sides[3] = horizontal.blended(nb, nl, nr);
                    }
                    let moved = [nl != l, nt != t, nr != r, nb != b];
                    let count = moved.iter().filter(|&&m| m).count();
                    if count == 0 || sides.iter().zip(moved).any(|(e, m)| m && e.is_none()) {
                        continue;
                    }
                    // Include rough sides drawn 1..=6 px from the picture boundary, where sample
                    // padding clipped against the real frame edge with no outer gradient available.
                    let frame_sides = [
                        nl == 0 || (nl == l && nl <= FRAME_EDGE_SLACK),
                        nt == 0 || (nt == t && nt <= FRAME_EDGE_SLACK),
                        nr == w || (nr == r && w - nr <= FRAME_EDGE_SLACK),
                        nb == h || (nb == b && h - nb <= FRAME_EDGE_SLACK),
                    ];
                    let passed = [
                        Lines::run_past(&horizontal, [nt, nb], nl, false),
                        Lines::run_past(&vertical, [nl, nr], nt, false),
                        Lines::run_past(&horizontal, [nt, nb], nr, true),
                        Lines::run_past(&vertical, [nl, nr], nb, true),
                    ];
                    // A broken line counts as a side only where its neighbours end on it, and
                    // an incomplete one does not when they run past it: that is a partition
                    // inside the camera. Leaving such a side where the viewer drew it is the
                    // safer reading, and the larger rectangle then wins on area.
                    let supported = (0..4)
                        .filter(|&side| {
                            sides[side].is_some_and(|e| {
                                ends[side] || e.continuous && !(passed[side] && e.coverage < 0.9)
                            })
                        })
                        .count()
                        + frame_sides.iter().filter(|&&f| f).count();
                    if supported < 3 {
                        continue;
                    }
                    // One obscured side is recoverable from three continuous peers. Two
                    // long broken sides often span separate HUD/camera rectangles.
                    let continuous = sides.iter().flatten().filter(|e| e.continuous).count()
                        + frame_sides.iter().filter(|&&f| f).count();
                    if continuous < 3 {
                        continue;
                    }
                    let quality = sides.iter().flatten().map(|e| e.score);
                    let weakest = quality.clone().fold(f64::INFINITY, f64::min);
                    let mean = quality.sum::<f64>() / sides.iter().flatten().count() as f64;
                    // A modest border-closure tie-break, without imposing a webcam aspect ratio.
                    let corners = [(nl, nt), (nr - 1, nt), (nl, nb - 1), (nr - 1, nb - 1)];
                    let spread = (0..3)
                        .map(|channel| {
                            let levels = corners.iter().map(|&(x, y)| {
                                frames
                                    .iter()
                                    .map(|f| f.data[(y * w + x) * 4 + channel] as f64)
                                    .sum::<f64>()
                                    / frames.len() as f64
                            });
                            levels.clone().fold(0.0, f64::max) - levels.fold(255.0, f64::min)
                        })
                        .fold(0.0, f64::max);
                    // Prefer the outer supported rectangle to a closed piece of furniture inside
                    // it. This only ranks rectangles whose individual sides already passed.
                    let retained_area = ((nr - nl) * (nb - nt)) as f64 / ((r - l) * (b - t)) as f64;
                    // A supported fourth side is worth giving up rough-box area for, down to
                    // about half of it. It is not worth everything: a small closed object
                    // inside the camera must not outrank the camera with one unverified side.
                    let score = weakest
                        + mean * 0.15
                        + 0.6 * (-spread / 20.0).exp()
                        + retained_area.ln() * 1.8
                        + supported as f64 * SIDE_WORTH;
                    keep_hypothesis(&mut ranked, (score, [nl, nt, nr, nb]));
                }
            }
        }
    }
    ranked.sort_by(|a, b| b.0.total_cmp(&a.0));
    let Some(&(score, [nl, nt, nr, nb])) = ranked.first() else {
        return unchanged;
    };
    for &(other_score, [ol, ot, or, ob]) in ranked.iter().skip(1) {
        if score - other_score > 0.3 {
            break;
        }
        if overlap([nl, nt, nr, nb], [ol, ot, or, ob]) < 0.45 {
            return CameraTighten {
                ambiguous: true,
                ..unchanged
            };
        }
    }
    // Keep undetected sides in the user's original normalized coordinates. Rounding to
    // analysis pixels must not move a fractional rough side or appear to expand it.
    let nx = if nl == l {
        rough.x
    } else {
        nl as f64 / w as f64
    };
    let ny = if nt == t {
        rough.y
    } else {
        nt as f64 / h as f64
    };
    let right = if nr == r {
        rough.x + rough.w
    } else {
        nr as f64 / w as f64
    };
    let bottom = if nb == b {
        rough.y + rough.h
    } else {
        nb as f64 / h as f64
    };
    CameraTighten {
        roi: RoiRect {
            x: nx,
            y: ny,
            w: right - nx,
            h: bottom - ny,
        },
        found: [nl != l, nt != t, nr != r, nb != b],
        ambiguous: false,
    }
}

type Hypothesis = (f64, [usize; 4]);
/// What one more supported side adds to a rectangle's score, next to `ln(area) * 1.8`.
const SIDE_WORTH: f64 = 1.5;
/// How far past the rough box a line is followed, in sample pixels.
const REACH: usize = 8;
/// Maximum distance in sample pixels for an unmoved rough side to count as touching the soft frame edge.
const FRAME_EDGE_SLACK: usize = 6;
fn overlap([l, t, r, b]: [usize; 4], [ol, ot, or, ob]: [usize; 4]) -> f64 {
    let intersection = r.min(or).saturating_sub(l.max(ol)) * b.min(ob).saturating_sub(t.max(ot));
    let union = (r - l) * (b - t) + (or - ol) * (ob - ot) - intersection;
    intersection as f64 / union as f64
}

fn keep_hypothesis(hypotheses: &mut Vec<Hypothesis>, next: Hypothesis) {
    // A thick/compressed border creates many nearly identical rectangles. Coalesce them
    // so they cannot evict a genuinely separate runner-up from the bounded ambiguity set.
    if let Some(previous) = hypotheses.iter_mut().find(|p| overlap(p.1, next.1) >= 0.85) {
        if next.0 > previous.0 {
            *previous = next;
        }
    } else if hypotheses.len() < 32 {
        hypotheses.push(next);
    } else {
        let weakest = hypotheses
            .iter()
            .enumerate()
            .min_by(|a, b| a.1 .0.total_cmp(&b.1 .0))
            .map(|(i, _)| i)
            .unwrap();
        if next.0 > hypotheses[weakest].0 {
            hypotheses[weakest] = next;
        }
    }
}

/// Prefix sums along finite lines. A lower temporal quartile rejects moving game edges.
/// Each side is tested over the candidate rectangle, never over the whole rough box.
struct Lines {
    origin: usize,
    start: usize,
    length: usize,
    count: usize,
    sums: Vec<f64>,
    hits: Vec<u32>,
    threshold: f64,
}
impl Lines {
    fn stride(&self) -> usize {
        self.length + 1
    }
    fn sums_row(&self, i: usize) -> &[f64] {
        let stride = self.stride();
        &self.sums[i * stride..(i + 1) * stride]
    }
    fn hits_row(&self, i: usize) -> &[u32] {
        let stride = self.stride();
        &self.hits[i * stride..(i + 1) * stride]
    }
    /// Whether line `k` runs beside at least half of line `i`: a blurred edge is one
    /// step spread over neighbouring lines, pixel for pixel.
    fn beside(&self, i: usize, k: usize) -> bool {
        let (a, b) = (self.hits_row(i), self.hits_row(k));
        let shared = (0..self.length)
            .filter(|&j| a[j + 1] > a[j] && b[j + 1] > b[j])
            .count();
        shared * 2 >= (a[self.length] as usize).max(1)
    }
}
#[derive(Clone, Copy)]
struct Evidence {
    score: f64,
    coverage: f64,
    continuous: bool,
}
impl Lines {
    fn new(
        frames: &[CameraFrameRef<'_>],
        [l, t, r, b]: [usize; 4],
        vertical: bool,
        scale: usize,
    ) -> Self {
        // Include the rough sides themselves: an already aligned side can provide real
        // support even though it does not move. Frame-edge sides are known separately.
        // Lines run a little past the rough box, into the margin the sample carries, so a
        // side drawn tight against the camera can still be seen to end at its corners.
        let (origin, end, start, stop) = if vertical {
            (
                l.saturating_sub(1),
                (r + 1).min(frames[0].width),
                t.saturating_sub(REACH),
                (b + REACH).min(frames[0].height),
            )
        } else {
            (
                t.saturating_sub(1),
                (b + 1).min(frames[0].height),
                l.saturating_sub(REACH),
                (r + REACH).min(frames[0].width),
            )
        };
        let length = stop - start;
        let count = end - origin - 1;
        let total = count * length;
        let mut gradients = vec![0.0; total];
        let mut typical = Vec::with_capacity(total);
        for i in 0..count {
            let edge = origin + i + 1;
            let row = &mut gradients[i * length..(i + 1) * length];
            for (j, value) in row.iter_mut().enumerate() {
                let point = start + j;
                let mut samples = [0.0; 8];
                for (index, f) in frames.iter().enumerate() {
                    let axis = if vertical { f.width } else { f.height };
                    let radius = scale.min(edge).min(axis - edge);
                    let mut broad: f64 = 0.0;
                    for channel in 0..3 {
                        let at = |position| {
                            f.data[(if vertical {
                                point * f.width + position
                            } else {
                                position * f.width + point
                            }) * 4
                                + channel] as f64
                        };
                        let mut left = 0.0;
                        let mut right = 0.0;
                        for offset in 0..radius {
                            left += at(edge - 1 - offset);
                            right += at(edge + offset);
                        }
                        broad = broad.max((left - right).abs() / radius as f64);
                    }
                    samples[index] = broad;
                }
                samples[..frames.len()].sort_by(f64::total_cmp);
                *value = samples[(frames.len() - 1) / 4];
                typical.push(*value);
            }
        }
        let threshold = if typical.is_empty() {
            8.0
        } else {
            let mid = typical.len() / 2;
            let (_, median, _) = typical.select_nth_unstable_by(mid, f64::total_cmp);
            (*median * 2.5).max(8.0)
        };
        let stride = length + 1;
        let mut sums = vec![0.0; count * stride];
        let mut hits = vec![0u32; count * stride];
        for i in 0..count {
            let line = &gradients[i * length..(i + 1) * length];
            let sum = &mut sums[i * stride..(i + 1) * stride];
            let hit = &mut hits[i * stride..(i + 1) * stride];
            for (j, &g) in line.iter().enumerate() {
                // Bound the influence of bright HUD pixels on a weak camera edge.
                sum[j + 1] = sum[j]
                    + if g >= threshold {
                        g.min(threshold * 4.0)
                    } else {
                        0.0
                    };
                hit[j + 1] = hit[j] + u32::from(g >= threshold);
            }
        }
        Self {
            origin,
            start,
            length,
            count,
            sums,
            hits,
            threshold,
        }
    }
    fn evidence(&self, edge: usize, from: usize, to: usize) -> Option<Evidence> {
        if edge <= self.origin
            || edge > self.origin + self.count
            || from < self.start
            || to > self.start + self.length
            || to <= from
        {
            return None;
        }
        let i = edge - self.origin - 1;
        let hits = self.hits_row(i);
        let sums = self.sums_row(i);
        let a = from - self.start;
        let b = to - self.start;
        let span = (b - a) as f64;
        let coverage = (hits[b] - hits[a]) as f64 / span;
        let mean = (sums[b] - sums[a]) / span;
        let corner = ((b - a) / 8).max(3).min((b - a) / 3);
        let mut leading = (hits[a + corner] - hits[a]) as f64 / corner as f64;
        let mut trailing = (hits[b] - hits[b - corner]) as f64 / corner as f64;
        if coverage >= 0.7 {
            // Rounded corners lose short endpoint segments, not the straight central side.
            leading = leading.max(
                (hits[a + corner * 3] - hits[a + corner * 2]) as f64 / corner as f64,
            );
            trailing = trailing.max(
                (hits[b - corner * 2] - hits[b - corner * 3]) as f64 / corner as f64,
            );
        }
        // Borderless black camera content can blend into a black game scene in the middle
        // of a side. Both endpoints must still meet the other sides, rather than treating
        // one short furniture line as a complete edge.
        if coverage < 0.35 || leading < 0.6 || trailing < 0.6 || mean < self.threshold {
            None
        } else {
            let bins = 12;
            let mut missing = 0;
            let mut longest_gap = 0;
            for bin in 1..bins - 1 {
                let x = a + (b - a) * bin / bins;
                let y = a + (b - a) * (bin + 1) / bins;
                if ((hits[y] - hits[x]) as usize) * 2 < y - x {
                    missing += 1;
                } else {
                    missing = 0;
                }
                longest_gap = longest_gap.max(missing);
            }
            Some(Evidence {
                score: (mean / self.threshold).ln_1p() * coverage,
                coverage,
                continuous: longest_gap <= 2,
            })
        }
    }
    /// A side whose ends are lost in the scene. Only its neighbours ending on it make it a side.
    fn blended(&self, edge: usize, from: usize, to: usize) -> Option<Evidence> {
        if edge <= self.origin
            || edge > self.origin + self.count
            || from < self.start
            || to > self.start + self.length
            || to <= from
        {
            return None;
        }
        let i = edge - self.origin - 1;
        let hits = self.hits_row(i);
        let sums = self.sums_row(i);
        let (a, b) = (from - self.start, to - self.start);
        let span = (b - a) as f64;
        let coverage = (hits[b] - hits[a]) as f64 / span;
        let mean = (sums[b] - sums[a]) / span;
        (coverage >= 0.35 && mean >= self.threshold).then(|| Evidence {
            score: (mean / self.threshold).ln_1p() * coverage,
            coverage,
            continuous: false,
        })
    }
    /// How much of line `edge` is present just before `at` and just past it. `None` when the
    /// line is the frame's edge or the rough box ends too soon to tell.
    fn around(&self, edge: usize, at: usize, forward: bool) -> Option<(f64, f64)> {
        if edge <= self.origin || edge > self.origin + self.count || at < self.start {
            return None;
        }
        let hits = self.hits_row(edge - self.origin - 1);
        let p = at - self.start;
        let window = 8;
        // Two pixels of slack for a rounded or softened corner, then a short look beyond:
        // something else a few pixels away (a caption bar under the camera) is not this line.
        let beyond = 4;
        let (inside, outside) = if forward {
            if p < window || p > self.length {
                return None;
            }
            (
                (p - window, p),
                ((p + 2).min(self.length), (p + 2 + beyond).min(self.length)),
            )
        } else {
            if p + window > self.length {
                return None;
            }
            (
                (p, p + window),
                (p.saturating_sub(2 + beyond), p.saturating_sub(2)),
            )
        };
        if outside.1 < outside.0 + 3 {
            return None;
        }
        let rate = |(a, b): (usize, usize)| (hits[b] - hits[a]) as f64 / (b - a) as f64;
        Some((rate(inside), rate(outside)))
    }
    /// Both lines stop at `at`; one alone is enough when the other cannot be read.
    fn end_on(lines: &Lines, edges: [usize; 2], at: usize, forward: bool) -> bool {
        let stops = edges.map(|edge| {
            lines
                .around(edge, at, forward)
                .map(|(inside, outside)| inside >= 0.6 && outside <= 0.25)
        });
        stops.iter().all(|s| *s != Some(false)) && stops.iter().any(|s| *s == Some(true))
    }
    /// Both lines carry straight on through `at`.
    fn run_past(lines: &Lines, edges: [usize; 2], at: usize, forward: bool) -> bool {
        edges.iter().all(|&edge| {
            lines
                .around(edge, at, forward)
                .is_some_and(|(inside, outside)| inside >= 0.6 && outside >= 0.6)
        })
    }
    fn candidates(&self, outward: i32) -> Vec<usize> {
        // Candidate discovery must see a short visible segment even when the rest of a
        // borderless side blends into the background. Full-side and endpoint tests above
        // still decide whether this line can belong to a rectangle.
        let window = 12.min(self.length);
        let mut strengths = vec![0.0; self.count];
        let mut scores: Vec<(usize, f64)> = (0..self.count)
            .filter_map(|i| {
                let sums = self.sums_row(i);
                let hits = self.hits_row(i);
                let mut score: f64 = 0.0;
                for a in 0..=self.length - window {
                    let b = a + window;
                    if (hits[b] - hits[a]) as f64 >= window as f64 * 0.7 {
                        score = score.max((sums[b] - sums[a]) / window as f64);
                    }
                }
                // A tiny bright HUD fragment must not evict an extended weaker camera side.
                strengths[i] = score;
                let support = hits[self.length] as f64;
                (score >= self.threshold)
                    .then_some((i, score.min(self.threshold * 2.0) * support.sqrt()))
            })
            .collect();
        scores.sort_by(|a, b| b.1.total_cmp(&a.1));
        let mut kept: Vec<(usize, usize, f64, bool)> = Vec::new();
        // The line that carried a blurred step before its band was centred. The centre of
        // a band can itself be a broken line; the rectangle test then needs the whole one.
        let mut carriers: Vec<usize> = Vec::new();
        for (mut i, score) in scores {
            let carrier = i;
            let level = strengths[i] * 0.8;
            let mut lo = i;
            let mut hi = i;
            // A neighbour belongs to the same blurred step only where it runs beside this
            // line. A short strong fragment elsewhere on the next line is something else and
            // must not pull the boundary off the line that carries it.
            while lo > 0 && i - lo < 6 && strengths[lo - 1] >= level && self.beside(i, lo - 1) {
                lo -= 1;
            }
            while hi + 1 < strengths.len()
                && hi - i < 6
                && strengths[hi + 1] >= level
                && self.beside(i, hi + 1)
            {
                hi += 1;
            }
            let soft = (3..=9).contains(&(hi - lo + 1));
            if soft {
                // A soft step has a band of equal gradients, not a hard outer edge. Its
                // center is the crop boundary; choosing the band's outside includes a halo.
                i = ((lo..=hi).map(|x| x as f64 * strengths[x]).sum::<f64>()
                    / strengths[lo..=hi].iter().sum::<f64>())
                .round() as usize;
                // In an evenly blurred step every line of the band is as long as the next,
                // and the centre stands for all of them.
                let whole = |x: usize| self.hits_row(x)[self.length] as usize;
                if i != carrier
                    && whole(i) * 20 < whole(carrier) * 17
                    && carriers.len() < 8
                    && !carriers.contains(&carrier)
                {
                    carriers.push(carrier);
                }
            }
            if let Some((_, chosen, strongest, centered)) =
                kept.iter_mut().find(|(a, _, _, _)| a.abs_diff(i) <= 3)
            {
                if !soft
                    && !*centered
                    && score >= *strongest * 0.5
                    && ((outward < 0 && i < *chosen) || (outward > 0 && i > *chosen))
                {
                    *chosen = i;
                }
            } else if kept.len() < 16 {
                kept.push((i, i, score, soft));
            }
        }
        // Keep the strongest boundary as well as the outward one. Compression may put a
        // short bright fragment one pixel farther out; rectangle support decides which
        // actually spans the full side instead of discarding the correct boundary here.
        kept.into_iter()
            .flat_map(|(anchor, chosen, _, _)| {
                if anchor == chosen {
                    vec![self.origin + chosen + 1]
                } else {
                    vec![self.origin + chosen + 1, self.origin + anchor + 1]
                }
            })
            .chain(carriers.into_iter().map(|i| self.origin + i + 1))
            .collect()
    }
}

fn clamp_px(value: f64, limit: usize) -> usize {
    if !value.is_finite() {
        return 0;
    }
    (value.round().max(0.0) as usize).min(limit)
}

#[cfg(test)]
#[path = "camera_tests.rs"]
mod tests;
