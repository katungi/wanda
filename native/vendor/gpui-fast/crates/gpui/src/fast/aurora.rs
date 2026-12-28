//! A procedural light: one signed distance shape that is an organic glow at
//! `morph` 0 and a rounded window filled with a flowing gradient at 1.
//!
//! The shape, its halo, its shadow, the dimming around it and the drifting
//! motes are drawn by one fragment shader (`aurora_fragment` in
//! `shaders.metal`), so a glow can become a surface without a cut between two
//! elements. Painted with [`crate::Window::paint_aurora`], on Apple platforms.

use crate::{Bounds, ContentMask, DrawOrder, Pixels, ScaledPixels};

/// The parameters of `aurora_fragment`, laid out as its `Aurora` struct: whole
/// `float4`s, lengths in device pixels from the painted bounds' origin.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
#[repr(C, align(16))]
pub struct Aurora {
    /// The shape's center.
    pub center: [f32; 2],
    /// Half the shape's width and height.
    pub half_size: [f32; 2],
    /// The corner radius of the window the shape becomes.
    pub corner_radius: f32,
    /// How far the shape's edge fades to either side.
    pub softness: f32,
    /// What the glow's colors are multiplied with.
    pub brightness: f32,
    /// The shape's opacity.
    pub opacity: f32,
    /// Seconds, for every ambient movement.
    pub time: f32,
    /// The glow's rotation in radians.
    pub rotation: f32,
    /// 0 for the glow, 1 for the rounded window.
    pub morph: f32,
    /// The opacity of the shape's shadow.
    pub shadow: f32,
    /// The opacity of the dimming outside the shape.
    pub dim: f32,
    /// The grain's amplitude, in color units.
    pub grain: f32,
    /// The brightness of the drifting motes.
    pub motes: f32,
    /// Device pixels per logical pixel; [`crate::Window::paint_aurora`] sets it.
    pub scale: f32,
    /// A ring of light: its center, its radius and its strength.
    pub ripple: [f32; 4],
    /// The dimming's color, and how much the shape's coverage cuts out of it.
    pub dim_color: [f32; 4],
    /// The gradient's darkest color, and its share of the shape's color.
    pub base: [f32; 4],
    /// What the gradient's soft bands add.
    pub body: [f32; 4],
    /// What the gradient's bright edges add.
    pub light: [f32; 4],
    /// The glow's colors from its rim to its brightest point.
    pub glow: [[f32; 4]; 4],
}

impl Aurora {
    /// The same light with its lengths, given in logical pixels, in device pixels.
    pub(crate) fn scaled(mut self, scale: f32) -> Self {
        for length in self.center.iter_mut().chain(&mut self.half_size).chain(&mut self.ripple[..3]) {
            *length *= scale;
        }
        self.corner_radius *= scale;
        self.softness *= scale;
        self.scale = scale;
        self
    }
}

/// What a [`crate::PaintSurface`] shows.
#[derive(Clone, Debug)]
pub enum SurfaceContent {
    /// A CoreVideo frame.
    Image(objc2_core_foundation::CFRetained<objc2_core_video::CVPixelBuffer>),
    /// A light the GPU computes.
    Aurora(Box<Aurora>),
}

impl crate::Window {
    /// Paints `aurora`, whose lengths are logical pixels from the origin of
    /// `bounds`, at the current z-index.
    ///
    /// This method should only be called as part of the paint phase of element drawing.
    pub fn paint_aurora(&mut self, bounds: Bounds<Pixels>, aurora: Aurora) {
        let content = SurfaceContent::Aurora(Box::new(aurora.scaled(self.scale_factor())));
        self.paint_surface_content(bounds, content);
    }
}

impl crate::PaintSurface {
    /// A surface at `bounds`, ordered when it is inserted into the scene.
    pub fn new(bounds: Bounds<ScaledPixels>, content_mask: ContentMask<ScaledPixels>, content: SurfaceContent) -> Self {
        Self { order: DrawOrder::default(), bounds, content_mask, content }
    }
}
