//! Draws [`gpui::Aurora`].

use std::ptr::NonNull;

use gpui::Aurora;
use objc2::runtime::ProtocolObject;
use objc2_metal::{MTLPrimitiveType, MTLRenderCommandEncoder, MTLRenderPipelineState};

use crate::metal_renderer::SurfaceInputIndex;

/// Draws the light of the surface instance `instance`, whose bounds are bound at `SurfaceInputIndex::Surfaces`.
pub(crate) fn draw(
    encoder: &ProtocolObject<dyn MTLRenderCommandEncoder>,
    pipeline: &ProtocolObject<dyn MTLRenderPipelineState>,
    aurora: &Aurora,
    instance: usize,
) {
    encoder.setRenderPipelineState(pipeline);
    // SAFETY: `Aurora` is `repr(C)` float4s as in the shader and is copied by the call; the caller bound the
    // surface instances, and `instance` is one of them.
    unsafe {
        encoder.setFragmentBytes_length_atIndex(
            NonNull::from(aurora).cast(),
            size_of::<Aurora>(),
            SurfaceInputIndex::Aurora as usize,
        );
        encoder.drawPrimitives_vertexStart_vertexCount_instanceCount_baseInstance(
            MTLPrimitiveType::TriangleStrip,
            0,
            4,
            1,
            instance,
        );
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use gpui::{Bounds, ContentMask, DevicePixels, PaintSurface, Point, ScaledPixels, Scene, SurfaceContent, size};
    use parking_lot::Mutex;

    use super::*;
    use crate::metal_renderer::{InstanceBufferPool, MetalRenderer};

    fn render(aurora: Aurora, width: i32, height: i32) -> image::RgbaImage {
        let bounds = Bounds { origin: Point::default(), size: size(ScaledPixels(width as f32), ScaledPixels(height as f32)) };
        let mut scene = Scene::default();
        scene.insert_primitive(PaintSurface::new(bounds, ContentMask { bounds }, SurfaceContent::Aurora(Box::new(aurora))));
        scene.finish();
        let mut renderer = MetalRenderer::new_headless(Arc::new(Mutex::new(InstanceBufferPool::default()))).unwrap();
        renderer.update_transparency(true);
        renderer
            .render_scene_to_image(&scene, size(DevicePixels(width), DevicePixels(height)))
            .unwrap()
    }

    fn light() -> Aurora {
        Aurora {
            center: [80., 60.],
            half_size: [40., 30.],
            corner_radius: 8.,
            softness: 1.,
            brightness: 1.,
            opacity: 1.,
            scale: 1.,
            base: [0.01, 0.05, 0.08, 0.],
            body: [0.02, 0.55, 0.45, 0.],
            light: [0.5, 0.42, 0.29, 0.],
            glow: [[0., 0.5, 0.36, 1.], [0., 0.74, 0.53, 1.], [0.41, 1., 0.77, 1.], [0.83, 1., 0.85, 1.]],
            ..Aurora::default()
        }
    }

    #[test]
    fn the_window_is_opaque_and_leaves_the_rest_clear() {
        let image = render(Aurora { morph: 1., base: [0.01, 0.05, 0.08, 1.], ..light() }, 160, 120);
        assert_eq!(image.get_pixel(80, 60).0[3], 255);
        assert_eq!(image.get_pixel(43, 60).0[3], 255);
        assert_eq!(image.get_pixel(4, 4).0, [0; 4]);
        assert_eq!(image.get_pixel(41, 31).0[3], 0, "the corner is round");
    }

    #[test]
    fn the_glow_fades_into_the_dimming_around_it() {
        let image = render(Aurora { softness: 12., dim: 0.8, dim_color: [0., 0., 0.05, 0.], ..light() }, 160, 120);
        let center = image.get_pixel(80, 60).0;
        assert!(center[1] > center[0] && center[1] > 100, "{center:?}");
        assert!(image.get_pixel(2, 2).0[3].abs_diff(204) <= 12, "{:?}", image.get_pixel(2, 2));
    }

    #[test]
    fn nothing_is_left_when_every_layer_is_gone() {
        let image = render(Aurora { opacity: 0., ..light() }, 160, 120);
        assert!(image.pixels().all(|pixel| pixel.0[3] == 0));
    }
}
