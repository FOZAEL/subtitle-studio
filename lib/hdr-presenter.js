(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.HdrPresenter = factory();
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    /**
     * HDR Presenter: "Auto HDR" for SDR video.
     *
     * Takes the finished SDR frame (the Anime4K WebGL canvas), expands it to HDR with
     * an inverse tone-mapping shader and draws it to a WebGPU canvas configured for
     * extended range (rgba16float + toneMapping 'extended', Chrome 129+), so values
     * above 1.0 are shown brighter than SDR white on an HDR display.
     *
     * Curve: midtones stay put (1.0 = Windows' "SDR content brightness"), only
     * highlights ramp up towards `peak`; large flat near-white areas get less boost so
     * walls/paper/white screens don't glare. Optional saturation + gamut expansion
     * (Rec.709 -> Display-P3) gives the extra "pop" Windows Auto HDR is known for.
     */

    const SHADER = /* wgsl */ `
        struct Params {
            peak: f32,        // max output, in multiples of SDR white
            saturation: f32,  // 0 = none, 0.3 = strong
            gamut: f32,       // 0 = exact Rec.709 colours, 1 = stretch to full P3
            threshold: f32,   // linear luma where highlight expansion starts
            splitPos: f32,
            splitOn: f32,
            texel: vec2f,
        };

        @group(0) @binding(0) var src: texture_2d<f32>;
        @group(0) @binding(1) var samp: sampler;
        @group(0) @binding(2) var<uniform> P: Params;

        struct VOut {
            @builtin(position) pos: vec4f,
            @location(0) uv: vec2f,
        };

        @vertex
        fn vs(@builtin(vertex_index) i: u32) -> VOut {
            // Fullscreen triangle
            let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
            var o: VOut;
            o.pos = vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
            o.uv = vec2f(xy.x, 1.0 - xy.y);
            return o;
        }

        fn toLinear(c: vec3f) -> vec3f {
            return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045));
        }

        // sRGB / Display-P3 transfer, extended (sign-preserving) above 1.0
        fn toEncoded(c: vec3f) -> vec3f {
            let a = abs(c);
            let e = select(1.055 * pow(a, vec3f(1.0 / 2.4)) - 0.055, a * 12.92, a <= vec3f(0.0031308));
            return sign(c) * e;
        }

        fn rec709ToP3(c: vec3f) -> vec3f {
            return vec3f(
                dot(c, vec3f(0.8225, 0.1774, 0.0000)),
                dot(c, vec3f(0.0332, 0.9669, 0.0000)),
                dot(c, vec3f(0.0171, 0.0724, 0.9108)));
        }

        fn luma(c: vec3f) -> f32 {
            return dot(c, vec3f(0.2126, 0.7152, 0.0722));
        }

        fn sampleLin(uv: vec2f) -> vec3f {
            return toLinear(textureSampleLevel(src, samp, uv, 0.0).rgb);
        }

        @fragment
        fn fs(in: VOut) -> @location(0) vec4f {
            let lin = sampleLin(in.uv);

            // Split view: left half = original SDR (colour-managed into P3, no expansion)
            if (P.splitOn > 0.5 && in.uv.x < P.splitPos) {
                return vec4f(toEncoded(rec709ToP3(lin)), 1.0);
            }

            let Y = max(luma(lin), 1e-5);

            // Highlight expansion: identity below threshold, smooth ramp to peak at white
            let t = clamp((Y - P.threshold) / (1.0 - P.threshold), 0.0, 1.0);
            var boost = 1.0 + (P.peak - 1.0) * t * t;

            // Flat-area protection: a large uniform bright area (wall, paper, white
            // screen) gets ~half the boost; detailed highlights (sky with clouds,
            // glints, effects) keep it all.
            // Mixed odd/even distances (3px and 8px) so fine regular patterns can't
            // alias into looking flat.
            let n = P.texel * 3.0;
            let f = P.texel * 8.0;
            var variance = 0.0;
            let offsets = array<vec2f, 8>(
                vec2f(n.x, 0.0), vec2f(-n.x, 0.0), vec2f(0.0, n.y), vec2f(0.0, -n.y),
                vec2f(f.x, f.y), vec2f(-f.x, -f.y), vec2f(f.x, -f.y), vec2f(-f.x, f.y));
            for (var i = 0; i < 8; i++) {
                let dy = luma(sampleLin(in.uv + offsets[i])) - Y;
                variance += dy * dy;
            }
            variance *= 0.125;
            let flatness = 1.0 - smoothstep(0.0002, 0.006, variance);
            boost = 1.0 + (boost - 1.0) * mix(1.0, 0.5, flatness);

            // Scale RGB together to keep hue
            var hdr = lin * boost;

            // Saturation around luma (stronger in highlights, like Auto HDR)
            let Yh = Y * boost;
            hdr = max(vec3f(0.0), Yh + (hdr - Yh) * (1.0 + P.saturation * (0.5 + 0.5 * t)));

            // Gamut: exact Rec.709 -> P3 conversion, blended towards a stretched mapping
            let p3 = mix(rec709ToP3(hdr), hdr, P.gamut);

            return vec4f(toEncoded(clamp(p3, vec3f(0.0), vec3f(P.peak))), 1.0);
        }
    `;

    /**
     * Whether this browser + display can show HDR canvas output.
     * @returns {{ supported: boolean, reason: string }}
     */
    function checkSupport() {
        if (typeof navigator === 'undefined' || !navigator.gpu) {
            return { supported: false, reason: 'WebGPU is unavailable (needs Chrome 129+ with hardware acceleration).' };
        }
        const hdrDisplay = typeof matchMedia === 'function' && matchMedia('(dynamic-range: high)').matches;
        if (!hdrDisplay) {
            return { supported: false, reason: 'No HDR display detected. Turn on Windows Settings > Display > "Use HDR".' };
        }
        return { supported: true, reason: '' };
    }

    class HdrPresenter {
        constructor(canvas) {
            this.canvas = canvas;
            this.device = null;
            this.context = null;
            this.srcTexture = null;
            this.srcW = 0;
            this.srcH = 0;
            this.onLost = null;
        }

        async init() {
            const support = checkSupport();
            if (!support.supported) throw new Error(support.reason);

            const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
            if (!adapter) throw new Error('No WebGPU adapter available.');
            this.device = await adapter.requestDevice();
            this.device.lost.then((info) => {
                if (info.reason !== 'destroyed' && this.onLost) this.onLost(info.message || 'GPU device lost');
            });

            this.context = this.canvas.getContext('webgpu');
            if (!this.context) throw new Error('Could not create a WebGPU canvas context.');
            this.context.configure({
                device: this.device,
                format: 'rgba16float',
                colorSpace: 'display-p3',
                toneMapping: { mode: 'extended' },
                alphaMode: 'opaque'
            });

            // Chrome < 129 silently ignores toneMapping and clamps to SDR
            const applied = this.context.getConfiguration ? this.context.getConfiguration() : null;
            if (applied && applied.toneMapping && applied.toneMapping.mode !== 'extended') {
                throw new Error('This Chrome version cannot output HDR canvases (needs Chrome 129+).');
            }

            const module = this.device.createShaderModule({ code: SHADER });
            this.pipeline = this.device.createRenderPipeline({
                layout: 'auto',
                vertex: { module, entryPoint: 'vs' },
                fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
                primitive: { topology: 'triangle-list' }
            });
            this.sampler = this.device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
            this.uniforms = this.device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
            this.params = new Float32Array(8);
        }

        _ensureSource(w, h) {
            if (this.srcTexture && this.srcW === w && this.srcH === h) return;
            if (this.srcTexture) this.srcTexture.destroy();
            this.srcTexture = this.device.createTexture({
                size: [w, h],
                format: 'rgba8unorm',
                usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT
            });
            this.bindGroup = this.device.createBindGroup({
                layout: this.pipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: this.srcTexture.createView() },
                    { binding: 1, resource: this.sampler },
                    { binding: 2, resource: { buffer: this.uniforms } }
                ]
            });
            this.srcW = w;
            this.srcH = h;
            this.canvas.width = w;
            this.canvas.height = h;
        }

        /**
         * Copy the SDR frame and draw the HDR result. Must be called in the same task
         * as the WebGL draw (before the browser clears its drawing buffer).
         * @param {HTMLCanvasElement} source - WebGL canvas holding the finished frame
         * @param {Object} opts - { peak, saturation, gamut, splitOn, splitPos }
         */
        present(source, opts) {
            if (!this.device) return;
            const w = source.width;
            const h = source.height;
            if (!w || !h) return;
            this._ensureSource(w, h);

            this.device.queue.copyExternalImageToTexture({ source }, { texture: this.srcTexture }, [w, h]);

            const p = this.params;
            p[0] = Math.max(1, opts.peak || 2.5);
            p[1] = Math.max(0, opts.saturation || 0);
            p[2] = Math.min(1, Math.max(0, opts.gamut || 0));
            p[3] = 0.55; // highlight threshold (linear luma); keeps light anime skin tones nearly untouched
            p[4] = opts.splitPos || 0.5;
            p[5] = opts.splitOn ? 1 : 0;
            p[6] = 1 / w;
            p[7] = 1 / h;
            this.device.queue.writeBuffer(this.uniforms, 0, p);

            const encoder = this.device.createCommandEncoder();
            const pass = encoder.beginRenderPass({
                colorAttachments: [{
                    view: this.context.getCurrentTexture().createView(),
                    loadOp: 'clear',
                    storeOp: 'store',
                    clearValue: { r: 0, g: 0, b: 0, a: 1 }
                }]
            });
            pass.setPipeline(this.pipeline);
            pass.setBindGroup(0, this.bindGroup);
            pass.draw(3);
            pass.end();
            this.device.queue.submit([encoder.finish()]);
        }

        destroy() {
            if (this.srcTexture) this.srcTexture.destroy();
            if (this.context) {
                try { this.context.unconfigure(); } catch (e) { /* ignore */ }
            }
            if (this.device) this.device.destroy();
            this.device = null;
            this.context = null;
            this.srcTexture = null;
        }
    }

    HdrPresenter.checkSupport = checkSupport;
    HdrPresenter.SHADER = SHADER; // exposed for tests
    return HdrPresenter;
}));
