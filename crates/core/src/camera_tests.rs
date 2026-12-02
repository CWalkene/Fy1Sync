use super::*;
use crate::Image;

// Preserve the pre-existing monochrome scene fixtures while exercising RGBA input.
fn tighten_camera_box(frames: &[Image], rough: &RoiRect) -> CameraTighten {
    let frames: Vec<_> = frames
        .iter()
        .map(|frame| CameraFrame {
            width: frame.width,
            height: frame.height,
            data: frame.data.iter().flat_map(|&v| [v, v, v, 255]).collect(),
        })
        .collect();
    super::tighten_camera_box(&frames, rough)
}

/// A 320x180 frame: textured "game" everywhere, a camera rectangle at
/// (100..220, 60..150) with a 2 px light border and moving content inside.
fn frame(seed: u32, camera: bool) -> Image {
    let (w, h) = (320usize, 180usize);
    let mut data = vec![0u8; w * h];
    let mut state = seed.wrapping_mul(2654435761).wrapping_add(1);
    for (i, px) in data.iter_mut().enumerate() {
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        let (x, y) = (i % w, i / w);
        // Game: shifting diagonal stripes plus noise, so no edge is persistent.
        let stripe = (((x + y + seed as usize * 7) / 9) % 2) as u32 * 60;
        *px = (60 + stripe + (state % 40)) as u8;
    }
    if camera {
        for y in 60..150 {
            for x in 100..220 {
                let border = x < 102 || x >= 218 || y < 62 || y >= 148;
                data[y * w + x] = if border {
                    235
                } else {
                    (20 + ((x * 3 + y + seed as usize * 11) % 50)) as u8
                };
            }
        }
    }
    Image {
        data,
        width: w,
        height: h,
    }
}

fn same(a: &RoiRect, b: &RoiRect) -> bool {
    a.x == b.x && a.y == b.y && a.w == b.w && a.h == b.h
}

fn px(roi: &RoiRect) -> (i64, i64, i64, i64) {
    let r = |v: f64| v.round() as i64;
    (
        r(roi.x * 320.0),
        r(roi.y * 180.0),
        r((roi.x + roi.w) * 320.0),
        r((roi.y + roi.h) * 180.0),
    )
}

#[test]
fn tightens_a_loose_box_to_the_camera_rectangle() {
    let frames: Vec<_> = (0..6).map(|s| frame(s, true)).collect();
    let rough = RoiRect {
        x: 80.0 / 320.0,
        y: 45.0 / 180.0,
        w: 165.0 / 320.0,
        h: 120.0 / 180.0,
    };
    let result = tighten_camera_box(&frames, &rough);
    assert_eq!(result.found, [true; 4]);
    let (x0, y0, x1, y1) = px(&result.roi);
    assert!(
        (x0 - 100).abs() <= 1 && (y0 - 60).abs() <= 1,
        "{:?}",
        px(&result.roi)
    );
    assert!(
        (x1 - 220).abs() <= 1 && (y1 - 150).abs() <= 1,
        "{:?}",
        px(&result.roi)
    );
}

#[test]
fn keeps_the_rough_box_when_there_is_no_persistent_edge() {
    let frames: Vec<_> = (0..6).map(|s| frame(s, false)).collect();
    let rough = RoiRect {
        x: 0.25,
        y: 0.25,
        w: 0.5,
        h: 0.5,
    };
    let result = tighten_camera_box(&frames, &rough);
    assert_eq!(result.found, [false; 4]);
    assert!(same(&result.roi, &rough));
}

#[test]
fn a_side_drawn_inside_the_camera_is_not_pushed_outward() {
    let frames: Vec<_> = (0..6).map(|s| frame(s, true)).collect();
    // Right side drawn at 200, inside the camera (which ends at 220). There is no edge in
    // that band, so the right side stays exactly where the user put it.
    let rough = RoiRect {
        x: 80.0 / 320.0,
        y: 45.0 / 180.0,
        w: 120.0 / 320.0,
        h: 120.0 / 180.0,
    };
    let result = tighten_camera_box(&frames, &rough);
    assert!(!result.found[2]);
    assert_eq!(px(&result.roi).2, 200);
    let (_, y0, _, y1) = px(&result.roi);
    assert!((y0 - 60).abs() <= 1 && (y1 - 150).abs() <= 1);
}

#[test]
fn an_undetected_fractional_side_keeps_its_original_coordinate() {
    let frames: Vec<_> = (0..6).map(|s| frame(s, true)).collect();
    let rough = RoiRect {
        x: 80.25 / 320.0,
        y: 45.45 / 180.0,
        w: 120.06 / 320.0,
        h: 120.18 / 180.0,
    };
    let result = tighten_camera_box(&frames, &rough);
    assert!(!result.found[2]);
    assert_eq!(result.roi.x + result.roi.w, rough.x + rough.w);
    assert!(result.roi.x >= rough.x && result.roi.y >= rough.y);
    assert!(result.roi.y + result.roi.h <= rough.y + rough.h);
}

#[test]
fn three_already_aligned_sides_support_tightening_the_fourth() {
    let frames: Vec<_> = (0..6).map(|s| frame(s, true)).collect();
    let rough = RoiRect {
        x: 100.0 / 320.0,
        y: 60.0 / 180.0,
        w: 120.0 / 320.0,
        h: 105.0 / 180.0,
    };
    let result = tighten_camera_box(&frames, &rough);
    assert_eq!(result.found, [false, false, false, true]);
    assert_eq!(px(&result.roi), (100, 60, 220, 150));
}

#[test]
fn prefers_the_webcam_shape_over_a_static_hud_edge() {
    // A static bright bar right under the camera (a HUD strip) is as persistent as the
    // camera border; the 4:3 box must win over the taller box that includes the bar.
    let frames: Vec<_> = (0..6)
        .map(|s| {
            let mut f = frame(s, true);
            for y in 150..165 {
                for x in 100..220 {
                    f.data[y * 320 + x] = 200;
                }
            }
            f
        })
        .collect();
    let rough = RoiRect {
        x: 85.0 / 320.0,
        y: 48.0 / 180.0,
        w: 150.0 / 320.0,
        h: 125.0 / 180.0,
    };
    let (x0, y0, x1, y1) = px(&tighten_camera_box(&frames, &rough).roi);
    // The bar is flush with the border, so the inner border edge may win by 2 px; what
    // matters is that the bar (to 165) is not taken in.
    assert!(
        (x0 - 100).abs() <= 1
            && (y0 - 60).abs() <= 1
            && (x1 - 220).abs() <= 1
            && (y1 - 150).abs() <= 3,
        "{:?}",
        (x0, y0, x1, y1)
    );
}

#[test]
fn rejects_degenerate_input() {
    let rough = RoiRect {
        x: 0.1,
        y: 0.1,
        w: 0.2,
        h: 0.2,
    };
    assert!(same(&tighten_camera_box(&[], &rough).roi, &rough));
    let tiny = RoiRect {
        x: 0.5,
        y: 0.5,
        w: 0.001,
        h: 0.001,
    };
    assert!(same(
        &tighten_camera_box(&[frame(0, true)], &tiny).roi,
        &tiny
    ));
    let mismatched = vec![
        frame(0, true),
        Image {
            data: vec![0; 16],
            width: 4,
            height: 4,
        },
    ];
    assert_eq!(tighten_camera_box(&mismatched, &rough).found, [false; 4]);
}

// Weak, short sides vanish when averaged over the full height/width of a wide rough
// box. These coordinates are fixture truth, independent of the detector's profiles.
fn weak_frame(seed: usize, camera: [usize; 4], hud: bool) -> Image {
    let (w, h) = (480, 270);
    let [l, t, r, b] = camera;
    let mut data = vec![0; w * h];
    for y in 0..h {
        for x in 0..w {
            data[y * w + x] = (98 + ((x + y * 3 + seed * 19) % 23)) as u8;
            if x >= l && x < r && y >= t && y < b {
                let border = x == l || x + 1 == r || y == t || y + 1 == b;
                data[y * w + x] = if border {
                    140
                } else {
                    (110 + ((x * 2 + y + seed * 7) % 21)) as u8
                };
                // A static vertical object inside the webcam is stronger than its edge.
                if x == l + 25 && y > t + 5 && y + 5 < b {
                    data[y * w + x] = 220;
                }
            }
            if hud && x >= l && x < r && y >= b + 6 && y < b + 22 {
                data[y * w + x] = 210;
            }
        }
    }
    Image {
        width: w,
        height: h,
        data,
    }
}

#[test]
fn short_weak_edges_survive_a_wide_rough_box_and_static_furniture() {
    let truth = [172, 110, 300, 182];
    let frames: Vec<_> = (0..6).map(|s| weak_frame(s, truth, false)).collect();
    let rough = RoiRect {
        x: 40.0 / 480.0,
        y: 30.0 / 270.0,
        w: 370.0 / 480.0,
        h: 210.0 / 270.0,
    };
    assert_camera_truth(&tighten_camera_box(&frames, &rough), truth, 2);
}

#[test]
fn weak_camera_is_not_extended_to_a_brighter_detached_hud() {
    let truth = [100, 95, 260, 185];
    let frames: Vec<_> = (0..6).map(|s| weak_frame(s, truth, true)).collect();
    let rough = RoiRect {
        x: 60.0 / 480.0,
        y: 50.0 / 270.0,
        w: 250.0 / 480.0,
        h: 185.0 / 270.0,
    };
    assert_camera_truth(&tighten_camera_box(&frames, &rough), truth, 2);
}

#[test]
fn a_borderless_side_can_blend_in_the_middle_but_must_close_at_both_ends() {
    let truth = [172, 110, 300, 182];
    let frames: Vec<_> = (0..6)
        .map(|s| {
            let mut f = weak_frame(s, truth, false);
            // Most of the right boundary shares the background level. Its endpoint
            // segments remain visible; unrelated interior lines are still stronger.
            for y in 116..158 {
                f.data[y * 480 + 299] = f.data[y * 480 + 300];
            }
            // A short bright fragment next to the bottom must not suppress the true
            // full-length boundary before the rectangle support test runs.
            for x in 200..216 {
                f.data[182 * 480 + x] = 240;
            }
            f
        })
        .collect();
    let rough = RoiRect {
        x: 100.0 / 480.0,
        y: 65.0 / 270.0,
        w: 270.0 / 480.0,
        h: 165.0 / 270.0,
    };
    assert_camera_truth(&tighten_camera_box(&frames, &rough), truth, 2);
}

#[test]
fn outer_weak_side_beats_a_complete_stronger_furniture_partition() {
    let truth = [172, 110, 300, 182];
    let frames: Vec<_> = (0..6)
        .map(|s| {
            let mut f = weak_frame(s, truth, false);
            for y in 110..182 {
                f.data[y * 480 + 234] = 220;
            }
            for y in 116..158 {
                f.data[y * 480 + 299] = f.data[y * 480 + 300];
            }
            f
        })
        .collect();
    let rough = RoiRect {
        x: 100.0 / 480.0,
        y: 65.0 / 270.0,
        w: 270.0 / 480.0,
        h: 165.0 / 270.0,
    };
    assert_camera_truth(&tighten_camera_box(&frames, &rough), truth, 2);
}

#[test]
fn a_supported_top_side_beats_extra_unverified_rough_box_area() {
    let truth = [0, 95, 160, 185];
    let frames: Vec<_> = (0..6).map(|s| weak_frame(s, truth, false)).collect();
    let rough = RoiRect {
        x: 0.0,
        y: 50.0 / 270.0,
        w: 220.0 / 480.0,
        h: 180.0 / 270.0,
    };
    let result = tighten_camera_box(&frames, &rough);
    let actual = [
        result.roi.x * 480.0,
        result.roi.y * 270.0,
        (result.roi.x + result.roi.w) * 480.0,
        (result.roi.y + result.roi.h) * 270.0,
    ]
    .map(|p| p.round() as usize);
    assert_eq!(actual, truth);
    assert_eq!(result.found, [false, true, true, true]);
}

#[test]
fn rectangular_camera_does_not_require_a_fixed_webcam_aspect() {
    let truth = [110, 75, 260, 175]; // 3:2, a common cropped camera picture.
    let frames: Vec<_> = (0..6).map(|s| weak_frame(s, truth, false)).collect();
    let rough = RoiRect {
        x: 70.0 / 480.0,
        y: 45.0 / 270.0,
        w: 230.0 / 480.0,
        h: 165.0 / 270.0,
    };
    assert_camera_truth(&tighten_camera_box(&frames, &rough), truth, 2);
}

fn edges(result: &CameraTighten) -> [i64; 4] {
    [
        result.roi.x * 480.0,
        result.roi.y * 270.0,
        (result.roi.x + result.roi.w) * 480.0,
        (result.roi.y + result.roi.h) * 270.0,
    ]
    .map(|p| p.round() as i64)
}

// Found on a real broadcast: the camera's top and bottom ran straight past a wall edge
// inside it, and the box stopped at the wall whenever the right side was drawn tight.
#[test]
fn a_partition_the_other_sides_run_past_does_not_cut_a_tightly_drawn_camera() {
    let truth = [172, 110, 300, 182];
    let frames: Vec<_> = (0..6)
        .map(|s| {
            let mut f = weak_frame(s, truth, false);
            // A wall edge over most of the height, stronger than the camera's own sides.
            for y in 110..168 {
                f.data[y * 480 + 234] = 220;
            }
            // The lower end of the right side is lost against the scene.
            for y in 150..182 {
                f.data[y * 480 + 299] = f.data[y * 480 + 300];
            }
            f
        })
        .collect();
    for right in [300.0, 303.0, 320.0] {
        let rough = RoiRect {
            x: 150.0 / 480.0,
            y: 90.0 / 270.0,
            w: (right - 150.0) / 480.0,
            h: 110.0 / 270.0,
        };
        let [l, t, r, b] = edges(&tighten_camera_box(&frames, &rough));
        assert!(
            (l - 172).abs() <= 2 && (t - 110).abs() <= 2,
            "{right}: {l} {t}"
        );
        assert!((b - 182).abs() <= 2, "{right}: bottom {b}");
        assert!(r >= 298, "{right}: cut at {r}");
    }
}

#[test]
fn a_closed_object_inside_does_not_outrank_the_camera_with_one_side_left_alone() {
    let truth = [172, 110, 300, 182];
    let frames: Vec<_> = (0..6)
        .map(|s| {
            let mut f = weak_frame(s, truth, false);
            // A bright framed picture on the wall behind the streamer.
            for y in 126..160 {
                for x in 240..280 {
                    if x == 240 || x == 279 || y == 126 || y == 159 {
                        f.data[y * 480 + x] = 230;
                    }
                }
            }
            f
        })
        .collect();
    // The left side is drawn inside the camera: nothing supports it, and it stays.
    let rough = RoiRect {
        x: 185.0 / 480.0,
        y: 90.0 / 270.0,
        w: 145.0 / 480.0,
        h: 110.0 / 270.0,
    };
    let result = tighten_camera_box(&frames, &rough);
    assert_eq!(edges(&result), [185, 110, 300, 182], "{:?}", result.found);
    assert_eq!(result.found, [false, true, true, true]);
}

// A few strong pixels on the line next to a side must not drag the side onto a line
// between them; the real edge at 140 was reported at 138 and then failed as a side.
#[test]
fn a_fragment_on_a_neighbouring_line_does_not_move_the_side() {
    let truth = [172, 110, 300, 182];
    let frames: Vec<_> = (0..6)
        .map(|s| {
            let mut f = weak_frame(s, truth, false);
            for x in 296..299 {
                for y in 92..106 {
                    f.data[y * 480 + x] = if x % 2 == 0 { 235 } else { 20 };
                }
            }
            f
        })
        .collect();
    let rough = RoiRect {
        x: 150.0 / 480.0,
        y: 88.0 / 270.0,
        w: 170.0 / 480.0,
        h: 112.0 / 270.0,
    };
    assert_camera_truth(&tighten_camera_box(&frames, &rough), truth, 1);
}

#[test]
fn corner_camera_drawn_within_soft_edge_slack_tightens_and_counts_as_complete() {
    let truth = [0, 0, 160, 110];
    let frames: Vec<_> = (0..6)
        .map(|s| {
            let mut f = weak_frame(s, truth, false);
            // Soften the outer camera border so scale=4 broad localization must enclose
            // a sharp interior monitor rectangle via `complete == true`.
            for x in 0..160 {
                for (dy, v) in [(108, 132u8), (109, 124), (110, 114), (111, 106)] {
                    f.data[dy * 480 + x] = v;
                }
            }
            for y in 0..110 {
                for (dx, v) in [(158, 132u8), (159, 124), (160, 114), (161, 106)] {
                    f.data[y * 480 + dx] = v;
                }
            }
            for y in 20..65 {
                for x in 24..90 {
                    if x == 24 || x == 89 || y == 20 || y == 64 {
                        f.data[y * 480 + x] = 235;
                    }
                }
            }
            f
        })
        .collect();
    // Rough box starts 3 px inside both corner picture edges (after sample padding clipped at 0).
    let rough = RoiRect {
        x: 3.0 / 480.0,
        y: 3.0 / 270.0,
        w: 195.0 / 480.0,
        h: 140.0 / 270.0,
    };
    let result = tighten_camera_box(&frames, &rough);
    assert_eq!(result.found, [false, false, true, true]);
    let [l, t, r, b] = edges(&result);
    assert_eq!((l, t), (3, 3));
    assert!((r - 160).abs() <= 3 && (b - 110).abs() <= 3, "got {r}x{b}");
}

#[test]
fn inset_camera_near_corner_still_snaps_to_its_real_outer_borders() {
    let truth = [12, 12, 160, 110];
    let frames: Vec<_> = (0..6).map(|s| weak_frame(s, truth, false)).collect();
    let rough = RoiRect {
        x: 3.0 / 480.0,
        y: 3.0 / 270.0,
        w: 190.0 / 480.0,
        h: 135.0 / 270.0,
    };
    assert_camera_truth(&tighten_camera_box(&frames, &rough), truth, 2);
}

fn assert_camera_truth(result: &CameraTighten, truth: [usize; 4], tolerance: i64) {
    let actual = [
        result.roi.x * 480.0,
        result.roi.y * 270.0,
        (result.roi.x + result.roi.w) * 480.0,
        (result.roi.y + result.roi.h) * 270.0,
    ]
    .map(|p| p.round() as i64);
    let errors: Vec<_> = actual
        .iter()
        .zip(truth)
        .map(|(a, b)| (a - b as i64).abs())
        .collect();
    assert!(
        errors.iter().all(|&error| error <= tolerance),
        "actual={actual:?}, truth={truth:?}, errors={errors:?}, found={:?}",
        result.found
    );
    assert_eq!(result.found, [true; 4]);
}
