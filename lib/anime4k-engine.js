(function (root, factory) {
    if (typeof define === 'function' && define.amd) {
        define([], factory);
    } else if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.Anime4KEngine = factory();
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    /**
     * Anime4K Real-time WebGL Engine
     * High-performance GPU upscaler and restoration filter based on bloc97/Anime4K.
     * Features:
     * - Real-time WebGL pipeline with hardware GPU acceleration
     * - Multi-pass architecture: Catmull-Rom Upscaling (anti-ringing), Anime4K Push
     *   (line thinning), Sobel Gradient, Anime4K PushGrad (edge refine), optional FXAA
     *   fast: scale + grad + pushGrad | balanced/sharp: + push | ultra: + FXAA
     * - Multiple presets: Ultra, Balanced, Fast, Sharp, and Passthrough
     * - Interactive Split-Screen comparison (Original vs Anime4K)
     * - Real-time performance monitoring (FPS and render time)
     * - requestVideoFrameCallback frame synchronization with RAF fallback
     * - CORS/DRM security error detection
     */

    // Pipeline (each pass reads RGB + an auxiliary value stored in alpha):
    //   scale    -> rgb, a = luma        (Catmull-Rom with anti-ringing clamp)
    //   push     -> rgb, a = luma        (Anime4K line thinning, luma-driven)
    //   grad     -> rgb, a = 1 - sobel   (Anime4K inverted gradient)
    //   pushGrad -> rgb, a = luma        (Anime4K gradient refine / edge AA)
    //   fxaa     -> rgb                  (optional final AA)
    //
    // All shaders use highp: with mediump (fp16 on many GPUs) a texel offset of
    // 1/1920 is below the representable step near uv=1.0, so neighbour samples
    // snap to the wrong texels and edges come out dotted / jagged.

    const PRECISION = `
        #ifdef GL_FRAGMENT_PRECISION_HIGH
        precision highp float;
        #else
        precision mediump float;
        #endif
    `;

    const QUAD_VERT = `
        precision highp float;
        attribute vec2 a_pos;
        varying vec2 v_tex_pos;
        void main() {
            v_tex_pos = a_pos;
            gl_Position = vec4(a_pos * 2.0 - 1.0, 0.0, 1.0);
        }
    `;

    const LUMA = `
        float getLum(vec3 c) {
            return dot(c, vec3(0.299, 0.587, 0.114));
        }
    `;

    // 9-tap Catmull-Rom (bilinear-weight trick), clamped to the 2x2 source
    // neighbourhood so dark line art doesn't get bright/dark halos.
    const SCALE_FRAG = PRECISION + LUMA + `
        uniform sampler2D u_texture;
        uniform vec2 u_size;
        varying vec2 v_tex_pos;

        void main() {
            vec2 invSize = 1.0 / u_size;
            vec2 samplePos = v_tex_pos * u_size;
            vec2 texPos1 = floor(samplePos - 0.5) + 0.5;
            vec2 f = samplePos - texPos1;

            vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
            vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
            vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
            vec2 w3 = f * f * (-0.5 + 0.5 * f);

            vec2 w12 = w1 + w2;
            vec2 t0 = (texPos1 - 1.0) * invSize;
            vec2 t3 = (texPos1 + 2.0) * invSize;
            vec2 t12 = (texPos1 + w2 / w12) * invSize;

            vec3 col =
                texture2D(u_texture, vec2(t0.x,  t0.y)).rgb  * w0.x  * w0.y +
                texture2D(u_texture, vec2(t12.x, t0.y)).rgb  * w12.x * w0.y +
                texture2D(u_texture, vec2(t3.x,  t0.y)).rgb  * w3.x  * w0.y +
                texture2D(u_texture, vec2(t0.x,  t12.y)).rgb * w0.x  * w12.y +
                texture2D(u_texture, vec2(t12.x, t12.y)).rgb * w12.x * w12.y +
                texture2D(u_texture, vec2(t3.x,  t12.y)).rgb * w3.x  * w12.y +
                texture2D(u_texture, vec2(t0.x,  t3.y)).rgb  * w0.x  * w3.y +
                texture2D(u_texture, vec2(t12.x, t3.y)).rgb  * w12.x * w3.y +
                texture2D(u_texture, vec2(t3.x,  t3.y)).rgb  * w3.x  * w3.y;

            // Anti-ringing: clamp to the 4 nearest source texels
            vec2 p = texPos1 * invSize;
            vec3 a = texture2D(u_texture, p).rgb;
            vec3 b = texture2D(u_texture, p + vec2(invSize.x, 0.0)).rgb;
            vec3 c = texture2D(u_texture, p + vec2(0.0, invSize.y)).rgb;
            vec3 d = texture2D(u_texture, p + invSize).rgb;
            col = clamp(col, min(min(a, b), min(c, d)), max(max(a, b), max(c, d)));

            gl_FragColor = vec4(col, getLum(col));
        }
    `;

    // Anime4K v0.9 "Push" kernel. Driven by whatever is in the alpha channel:
    // luma for line thinning, inverted gradient for edge refinement.
    // Strength must stay well below 1.0 near 1x scale or line art breaks into dots.
    function buildPushFrag(outputExpr) {
        return PRECISION + LUMA + `
        uniform sampler2D u_texture;
        uniform float u_strength;
        uniform vec2 u_pt;
        varying vec2 v_tex_pos;

        vec4 getLargest(vec4 cc, vec4 lightest, vec4 a, vec4 b, vec4 c) {
            vec4 newColor = mix(cc, (a + b + c) * (1.0 / 3.0), u_strength);
            return (newColor.a > lightest.a) ? newColor : lightest;
        }

        float min3v(vec4 a, vec4 b, vec4 c) { return min(min(a.a, b.a), c.a); }
        float max3v(vec4 a, vec4 b, vec4 c) { return max(max(a.a, b.a), c.a); }

        void main() {
            vec2 pos = v_tex_pos;
            vec2 d = u_pt;

            vec4 cc = texture2D(u_texture, pos);
            vec4 t  = texture2D(u_texture, pos + vec2( 0.0, -d.y));
            vec4 tl = texture2D(u_texture, pos + vec2(-d.x, -d.y));
            vec4 tr = texture2D(u_texture, pos + vec2( d.x, -d.y));
            vec4 l  = texture2D(u_texture, pos + vec2(-d.x,  0.0));
            vec4 r  = texture2D(u_texture, pos + vec2( d.x,  0.0));
            vec4 b  = texture2D(u_texture, pos + vec2( 0.0,  d.y));
            vec4 bl = texture2D(u_texture, pos + vec2(-d.x,  d.y));
            vec4 br = texture2D(u_texture, pos + vec2( d.x,  d.y));

            vec4 lightest = cc;

            // Kernel 0 and 4
            float maxDark = max3v(br, b, bl);
            float minLight = min3v(tl, t, tr);
            if (minLight > cc.a && minLight > maxDark) {
                lightest = getLargest(cc, lightest, tl, t, tr);
            } else {
                maxDark = max3v(tl, t, tr);
                minLight = min3v(br, b, bl);
                if (minLight > cc.a && minLight > maxDark) {
                    lightest = getLargest(cc, lightest, br, b, bl);
                }
            }

            // Kernel 1 and 5
            maxDark = max3v(cc, l, b);
            minLight = min3v(r, t, tr);
            if (minLight > maxDark) {
                lightest = getLargest(cc, lightest, r, t, tr);
            } else {
                maxDark = max3v(cc, r, t);
                minLight = min3v(bl, l, b);
                if (minLight > maxDark) {
                    lightest = getLargest(cc, lightest, bl, l, b);
                }
            }

            // Kernel 2 and 6
            maxDark = max3v(l, tl, bl);
            minLight = min3v(r, br, tr);
            if (minLight > cc.a && minLight > maxDark) {
                lightest = getLargest(cc, lightest, r, br, tr);
            } else {
                maxDark = max3v(r, br, tr);
                minLight = min3v(l, tl, bl);
                if (minLight > cc.a && minLight > maxDark) {
                    lightest = getLargest(cc, lightest, l, tl, bl);
                }
            }

            // Kernel 3 and 7
            maxDark = max3v(cc, l, t);
            minLight = min3v(r, br, b);
            if (minLight > maxDark) {
                lightest = getLargest(cc, lightest, r, br, b);
            } else {
                maxDark = max3v(cc, r, b);
                minLight = min3v(t, l, tl);
                if (minLight > maxDark) {
                    lightest = getLargest(cc, lightest, t, l, tl);
                }
            }

            gl_FragColor = ${outputExpr};
        }
    `;
    }

    // Line thinning: alpha already holds luma; keep it (blended luma == luma of blended rgb).
    const PUSH_FRAG = buildPushFrag('lightest');

    // Gradient refine: alpha holds inverted gradient; restore luma for later passes.
    const PUSH_GRAD_FRAG = buildPushFrag('vec4(lightest.rgb, getLum(lightest.rgb))');

    // Sobel on luma (alpha), stored inverted in alpha as Anime4K expects
    const GRAD_FRAG = PRECISION + `
        uniform sampler2D u_texture;
        uniform vec2 u_pt;
        varying vec2 v_tex_pos;

        float L(vec2 pos) { return texture2D(u_texture, pos).a; }

        void main() {
            vec2 pos = v_tex_pos;
            vec2 d = u_pt;

            float tl = L(pos + vec2(-d.x, -d.y));
            float t  = L(pos + vec2( 0.0, -d.y));
            float tr = L(pos + vec2( d.x, -d.y));
            float l  = L(pos + vec2(-d.x,  0.0));
            float r  = L(pos + vec2( d.x,  0.0));
            float bl = L(pos + vec2(-d.x,  d.y));
            float b  = L(pos + vec2( 0.0,  d.y));
            float br = L(pos + vec2( d.x,  d.y));

            float xgrad = -tl + tr - 2.0 * l + 2.0 * r - bl + br;
            float ygrad = -tl - 2.0 * t - tr + bl + 2.0 * b + br;
            float grad = clamp(sqrt(xgrad * xgrad + ygrad * ygrad), 0.0, 1.0);

            gl_FragColor = vec4(texture2D(u_texture, pos).rgb, 1.0 - grad);
        }
    `;

    // FXAA 2 (luma from alpha written by the previous pass)
    const FXAA_FRAG = PRECISION + `
        uniform sampler2D u_texture;
        uniform vec2 u_pt;
        varying vec2 v_tex_pos;

        #define FXAA_REDUCE_MIN   (1.0 / 128.0)
        #define FXAA_REDUCE_MUL   (1.0 / 8.0)
        #define FXAA_SPAN_MAX     8.0

        void main() {
            vec2 pos = v_tex_pos;
            vec2 d = u_pt;

            vec4 rgbM = texture2D(u_texture, pos);
            float lumaM  = rgbM.a;
            float lumaNW = texture2D(u_texture, pos + vec2(-d.x, -d.y)).a;
            float lumaNE = texture2D(u_texture, pos + vec2( d.x, -d.y)).a;
            float lumaSW = texture2D(u_texture, pos + vec2(-d.x,  d.y)).a;
            float lumaSE = texture2D(u_texture, pos + vec2( d.x,  d.y)).a;

            float lumaMin = min(lumaM, min(min(lumaNW, lumaNE), min(lumaSW, lumaSE)));
            float lumaMax = max(lumaM, max(max(lumaNW, lumaNE), max(lumaSW, lumaSE)));

            // Flat area: nothing to anti-alias
            if (lumaMax - lumaMin < max(0.0312, lumaMax * 0.125)) {
                gl_FragColor = rgbM;
                return;
            }

            vec2 dir;
            dir.x = -((lumaNW + lumaNE) - (lumaSW + lumaSE));
            dir.y =  ((lumaNW + lumaSW) - (lumaNE + lumaSE));

            float dirReduce = max((lumaNW + lumaNE + lumaSW + lumaSE) * (0.25 * FXAA_REDUCE_MUL), FXAA_REDUCE_MIN);
            float rcpDirMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);
            dir = clamp(dir * rcpDirMin, vec2(-FXAA_SPAN_MAX), vec2(FXAA_SPAN_MAX)) * d;

            vec3 rgbA = 0.5 * (
                texture2D(u_texture, pos + dir * (1.0 / 3.0 - 0.5)).rgb +
                texture2D(u_texture, pos + dir * (2.0 / 3.0 - 0.5)).rgb);
            vec3 rgbB = rgbA * 0.5 + 0.25 * (
                texture2D(u_texture, pos + dir * -0.5).rgb +
                texture2D(u_texture, pos + dir * 0.5).rgb);

            float lumaB = dot(rgbB, vec3(0.299, 0.587, 0.114));
            vec3 outCol = (lumaB < lumaMin || lumaB > lumaMax) ? rgbA : rgbB;
            gl_FragColor = vec4(outCol, 1.0);
        }
    `;

    // Presentation pass with interactive split-screen comparison mode
    const DRAW_FRAG = PRECISION + `
        uniform sampler2D u_texture;
        uniform sampler2D u_orig_texture;
        uniform float u_split_enabled;
        uniform float u_split_pos;
        varying vec2 v_tex_pos;

        void main() {
            if (u_split_enabled > 0.5) {
                float diff = v_tex_pos.x - u_split_pos;
                if (abs(diff) < 0.0018) {
                    gl_FragColor = vec4(1.0);
                    return;
                }
                if (diff < 0.0) {
                    gl_FragColor = vec4(texture2D(u_orig_texture, v_tex_pos).rgb, 1.0);
                    return;
                }
            }
            gl_FragColor = vec4(texture2D(u_texture, v_tex_pos).rgb, 1.0);
        }
    `;


    function compileShader(gl, type, source) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
            const info = gl.getShaderInfoLog(shader);
            gl.deleteShader(shader);
            throw new Error('Shader compile failed: ' + info);
        }
        return shader;
    }

    function createProgram(gl, vertSrc, fragSrc) {
        const vert = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
        const frag = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
        const prog = gl.createProgram();
        gl.attachShader(prog, vert);
        gl.attachShader(prog, frag);
        gl.bindAttribLocation(prog, 0, 'a_pos');
        gl.linkProgram(prog);

        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
            const info = gl.getProgramInfoLog(prog);
            gl.deleteProgram(prog);
            throw new Error('Program link failed: ' + info);
        }

        const uniforms = {};
        const attribs = {};
        const numUniforms = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
        for (let i = 0; i < numUniforms; i++) {
            const u = gl.getActiveUniform(prog, i);
            uniforms[u.name] = gl.getUniformLocation(prog, u.name);
        }

        const numAttribs = gl.getProgramParameter(prog, gl.ACTIVE_ATTRIBUTES);
        for (let i = 0; i < numAttribs; i++) {
            const a = gl.getActiveAttrib(prog, i);
            attribs[a.name] = gl.getAttribLocation(prog, a.name);
        }

        return { program: prog, uniforms, attribs };
    }

    function createTexture(gl, filter, width, height, data = null) {
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
        if (width && height) {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
        }
        gl.bindTexture(gl.TEXTURE_2D, null);
        return tex;
    }

    function cleanGpuName(raw) {
        if (!raw) return 'Unknown GPU';
        let s = raw;
        if (s.startsWith('ANGLE (')) {
            let inner = s.slice(7);
            if (inner.endsWith(')')) inner = inner.slice(0, -1);
            const parts = inner.split(',');
            if (parts.length >= 2) {
                s = parts[1].trim();
            }
        }
        s = s.replace(/\/.*$/, '').trim();
        s = s.replace(/\s+(Direct3D\d*|vs_\S+|ps_\S+|D3D\d*-\S+|OpenGL\s*[\d\.]*|Vulkan\s*[\d\.]*).*/i, '').trim();
        return s || raw;
    }

    function detectGpuType(gpuName, rawRenderer) {
        const combined = `${gpuName} ${rawRenderer}`.toLowerCase();
        const isNvidia = combined.includes('nvidia') || combined.includes('geforce') || combined.includes('quadro') || combined.includes('rtx') || combined.includes('gtx');
        const isAmd = combined.includes('amd') || combined.includes('radeon');
        const isIntel = combined.includes('intel') || combined.includes('iris') || combined.includes('uhd') || combined.includes('hd graphics');
        const isApple = combined.includes('apple') || combined.includes('m1') || combined.includes('m2') || combined.includes('m3') || combined.includes('m4');

        let vendor = 'Unknown';
        let tier = 'Integrated';

        if (isNvidia) {
            vendor = 'NVIDIA';
            tier = 'Dedicated GPU';
        } else if (isAmd) {
            vendor = 'AMD';
            tier = combined.includes('radeon graphics') && !combined.includes('rx') ? 'Integrated' : 'Dedicated GPU';
        } else if (isIntel) {
            vendor = 'Intel';
            tier = combined.includes('arc') ? 'Dedicated GPU' : 'Integrated (Default)';
        } else if (isApple) {
            vendor = 'Apple';
            tier = 'Apple Silicon';
        }

        const isDedicated = isNvidia || (isAmd && tier.includes('Dedicated')) || (isIntel && tier.includes('Dedicated'));

        return {
            vendor,
            tier,
            isDedicated,
            isNvidia,
            isIntel,
            isAmd,
            isApple
        };
    }

    function detectGpuFromGL(gl) {
        if (!gl) {
            return {
                name: 'Unknown GPU',
                vendor: 'Unknown',
                tier: 'Unknown',
                isDedicated: false,
                isNvidia: false,
                isIntel: false,
                raw: ''
            };
        }

        let rawRenderer = '';
        let rawVendor = '';

        try {
            const ext = gl.getExtension('WEBGL_debug_renderer_info');
            if (ext) {
                rawRenderer = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '';
                rawVendor = gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) || '';
            }
        } catch (e) {}

        if (!rawRenderer) {
            try {
                rawRenderer = gl.getParameter(gl.RENDERER) || '';
                rawVendor = gl.getParameter(gl.VENDOR) || '';
            } catch (e) {}
        }

        const name = cleanGpuName(rawRenderer);
        const typeInfo = detectGpuType(name, rawRenderer);

        return {
            name,
            raw: rawRenderer,
            rawVendor,
            ...typeInfo
        };
    }

    const HDR_HIDDEN_CLASS = 'anime4k-sdr-hidden';

    function ensureHdrStyles() {
        if (typeof document === 'undefined' || document.getElementById('anime4k-hdr-style')) return;
        const style = document.createElement('style');
        style.id = 'anime4k-hdr-style';
        style.textContent = `canvas.${HDR_HIDDEN_CLASS} { display: none !important; }`;
        (document.head || document.documentElement).appendChild(style);
    }

    class Anime4KEngine {
        constructor(canvas, options = {}) {
            if (!canvas) {
                throw new Error('Anime4KEngine requires a canvas element.');
            }
            this.canvas = canvas;
            this.video = null;
            this.isRunning = false;
            this.isCorsRestricted = false;
            this.rafId = null;
            this.rvfcId = null;
            this.gpuInfo = null;

            // Configuration state
            this.config = {
                enabled: options.enabled !== undefined ? Boolean(options.enabled) : true,
                mode: options.mode || 'balanced', // 'ultra' | 'balanced' | 'fast' | 'sharp' | 'off'
                strength: options.strength !== undefined ? Number(options.strength) : 1.0, // 0.2 to 2.0
                scale: options.scale || 'auto', // 'auto' | 1.0 | 1.5 | 2.0 | '1080p' | '1440p' | '4k'
                fxaa: options.fxaa !== undefined ? Boolean(options.fxaa) : true,
                splitMode: Boolean(options.splitMode),
                splitPos: options.splitPos !== undefined ? Number(options.splitPos) : 0.5,
                fpsLimit: options.fpsLimit !== undefined ? Number(options.fpsLimit) : 60,
                // "Auto HDR": SDR -> HDR highlight expansion on HDR displays (WebGPU)
                hdr: Boolean(options.hdr),
                hdrPeak: options.hdrPeak !== undefined ? Number(options.hdrPeak) : 2.5,
                hdrSaturation: options.hdrSaturation !== undefined ? Number(options.hdrSaturation) : 0.16,
                hdrGamut: options.hdrGamut !== undefined ? Number(options.hdrGamut) : 0.4
            };

            // Callbacks
            this.onCorsError = options.onCorsError || null;
            this.onStatsUpdate = options.onStatsUpdate || null;
            this.onStatusChange = options.onStatusChange || null;

            // Performance stats
            this.stats = {
                fps: 0,
                renderTimeMs: 0,
                inputWidth: 0,
                inputHeight: 0,
                outputWidth: 0,
                outputHeight: 0,
                activePreset: this.config.mode,
                gpu: null,
                hdr: 'off' // 'off' | 'starting' | 'on' | 'unsupported' | 'error'
            };

            this._fpsFrames = 0;
            this._fpsLastTime = performance.now();
            this._lastFrameTime = 0;

            this.onHdrStatus = options.onHdrStatus || null;
            this.hdrCanvas = null;
            this.hdrPresenter = null;
            this.hdrActive = false;
            this.hdrStatusText = '';
            this._hdrToken = 0;

            this._initGL();
            this._syncHdr();
        }

        _initGL() {
            const opts = {
                alpha: false,
                depth: false,
                stencil: false,
                antialias: false,
                powerPreference: 'high-performance',
                preserveDrawingBuffer: false
            };

            this.gl = this.canvas.getContext('webgl', opts) || this.canvas.getContext('experimental-webgl', opts);
            if (!this.gl) {
                throw new Error('WebGL is not supported or hardware acceleration is disabled.');
            }

            const gl = this.gl;
            this.gpuInfo = detectGpuFromGL(gl);
            this.stats.gpu = this.gpuInfo;

            gl.disable(gl.DEPTH_TEST);
            gl.disable(gl.STENCIL_TEST);

            // Quad buffer: two triangles forming a [0, 1] unit square
            this.quadBuffer = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
                0.0, 0.0,
                1.0, 0.0,
                0.0, 1.0,
                0.0, 1.0,
                1.0, 0.0,
                1.0, 1.0
            ]), gl.STATIC_DRAW);

            this.fbo = gl.createFramebuffer();

            // Compile shaders
            this.programs = {
                scale: createProgram(gl, QUAD_VERT, SCALE_FRAG),
                push: createProgram(gl, QUAD_VERT, PUSH_FRAG),
                grad: createProgram(gl, QUAD_VERT, GRAD_FRAG),
                pushGrad: createProgram(gl, QUAD_VERT, PUSH_GRAD_FRAG),
                fxaa: createProgram(gl, QUAD_VERT, FXAA_FRAG),
                draw: createProgram(gl, QUAD_VERT, DRAW_FRAG)
            };

            // Every program uses the same quad, bind it once
            gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);

            this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
            this.videoTex = createTexture(gl, gl.LINEAR, null, null);
            this.videoTexW = 0;
            this.videoTexH = 0;
            this.tex1 = null;
            this.tex2 = null;

            this.targetWidth = 0;
            this.targetHeight = 0;
            this.inputWidth = 0;
            this.inputHeight = 0;

            // Re-evaluate 'auto' scale when the player resizes (fullscreen, theater mode, ...)
            if (typeof ResizeObserver !== 'undefined') {
                this._resizeObserver = new ResizeObserver(() => {
                    if (this.config.scale === 'auto' && this.video) {
                        this._syncDimensions();
                        if (!this.isRunning) this.render();
                    }
                });
                this._resizeObserver.observe(this.canvas);
            }
        }

        attachVideo(video) {
            if (this.video === video) {
                return;
            }
            this.detachVideo();

            this.video = video;
            this.isCorsRestricted = false;

            this._onLoadedMetadata = () => {
                this._syncDimensions();
                this.render();
            };
            this._onPlay = () => {
                if (this.config.enabled && !this.isRunning) {
                    this.start();
                }
            };
            this._onPause = () => {
                // Render one last frame on pause, then sleep loop
                this.render();
            };
            this._onSeeked = () => {
                this.render();
            };

            this.video.addEventListener('loadedmetadata', this._onLoadedMetadata);
            this.video.addEventListener('play', this._onPlay);
            this.video.addEventListener('pause', this._onPause);
            this.video.addEventListener('seeked', this._onSeeked);

            if (this.video.readyState >= 1) {
                this._syncDimensions();
            }

            if (this.config.enabled && !this.video.paused) {
                this.start();
            } else {
                this.render();
            }
        }

        detachVideo() {
            this.stop();
            if (this.video) {
                this.video.removeEventListener('loadedmetadata', this._onLoadedMetadata);
                this.video.removeEventListener('play', this._onPlay);
                this.video.removeEventListener('pause', this._onPause);
                this.video.removeEventListener('seeked', this._onSeeked);
                this.video = null;
            }
        }

        _syncDimensions() {
            if (!this.video) {
                return;
            }

            const inW = this.video.videoWidth || this.video.clientWidth || 1280;
            const inH = this.video.videoHeight || this.video.clientHeight || 720;

            if (inW <= 0 || inH <= 0) {
                return;
            }

            this.inputWidth = inW;
            this.inputHeight = inH;

            // Determine target upscale resolution
            let scaleMul = 1.0;
            const scaleOption = this.config.scale;

            if (scaleOption === '1080p') {
                scaleMul = 1080 / inH;
            } else if (scaleOption === '1440p') {
                scaleMul = 1440 / inH;
            } else if (scaleOption === '4k') {
                scaleMul = 2160 / inH;
            } else if (typeof scaleOption === 'number') {
                scaleMul = scaleOption;
            } else {
                // 'auto' mode: match the physical pixel size of the display box so the
                // browser never rescales our output (which re-blurs / aliases it)
                const dpr = window.devicePixelRatio || 1;
                const shown = this._displayCanvas();
                const dispW = (shown.clientWidth || window.innerWidth) * dpr;
                const dispH = (shown.clientHeight || window.innerHeight) * dpr;
                if (dispW > 0 && dispH > 0) {
                    scaleMul = Math.min(dispW / inW, dispH / inH, 2.5);
                } else {
                    scaleMul = inH <= 720 ? 2.0 : 1.5;
                }
            }

            scaleMul = Math.max(1.0, Math.min(4.0, scaleMul));
            const maxTex = this.maxTextureSize || 4096;
            scaleMul = Math.min(scaleMul, maxTex / inW, maxTex / inH);
            const outW = Math.round(inW * scaleMul);
            const outH = Math.round(inH * scaleMul);
            this.scaleFactor = outH / inH;

            if (outW !== this.targetWidth || outH !== this.targetHeight) {
                this.targetWidth = outW;
                this.targetHeight = outH;
                this.canvas.width = outW;
                this.canvas.height = outH;

                this._reallocateTextures();
            }

            this.stats.inputWidth = this.inputWidth;
            this.stats.inputHeight = this.inputHeight;
            this.stats.outputWidth = this.targetWidth;
            this.stats.outputHeight = this.targetHeight;
        }

        _reallocateTextures() {
            const gl = this.gl;
            const w = this.targetWidth;
            const h = this.targetHeight;

            // Dispose previous textures if exist
            if (this.tex1) gl.deleteTexture(this.tex1);
            if (this.tex2) gl.deleteTexture(this.tex2);

            // LINEAR: kernel taps land on texel centres (exact), FXAA needs bilinear taps
            this.tex1 = createTexture(gl, gl.LINEAR, w, h);
            this.tex2 = createTexture(gl, gl.LINEAR, w, h);
        }

        setConfig(newConfig) {
            Object.assign(this.config, newConfig);
            this.stats.activePreset = this.config.mode;
            this._syncHdr();
            this._syncDimensions();

            if (this.config.enabled && this.video && !this.video.paused && !this.isRunning) {
                this.start();
            } else {
                this.render();
            }

            if (this.onStatusChange) {
                this.onStatusChange(this.config);
            }
        }

        start() {
            if (this.isRunning) {
                return;
            }
            this.isRunning = true;

            const loop = (timestamp) => {
                if (!this.isRunning) {
                    return;
                }

                // Check frame throttle
                const interval = 1000 / (this.config.fpsLimit || 60);
                const delta = timestamp - this._lastFrameTime;

                if (delta >= interval - 2) {
                    this._lastFrameTime = timestamp;
                    this.render();
                }

                if (this.isRunning) {
                    if ('requestVideoFrameCallback' in (this.video || {})) {
                        this.rvfcId = this.video.requestVideoFrameCallback(() => loop(performance.now()));
                    } else {
                        this.rafId = requestAnimationFrame(loop);
                    }
                }
            };

            if ('requestVideoFrameCallback' in (this.video || {})) {
                this.rvfcId = this.video.requestVideoFrameCallback(() => loop(performance.now()));
            } else {
                this.rafId = requestAnimationFrame(loop);
            }
        }

        stop() {
            this.isRunning = false;
            if (this.rafId !== null) {
                cancelAnimationFrame(this.rafId);
                this.rafId = null;
            }
            if (this.rvfcId !== null && this.video && 'cancelVideoFrameCallback' in this.video) {
                this.video.cancelVideoFrameCallback(this.rvfcId);
                this.rvfcId = null;
            }
        }

        render() {
            if (!this.video || this.video.readyState < 2 || this.isCorsRestricted) {
                return;
            }

            // Sync dimensions if video changed resolution
            if (this.video.videoWidth !== this.inputWidth || this.video.videoHeight !== this.inputHeight) {
                this._syncDimensions();
            }

            const startTime = performance.now();
            const gl = this.gl;
            const w = this.targetWidth;
            const h = this.targetHeight;
            if (!w || !h) {
                return;
            }

            // 1. Upload video frame (Y-flip is set once in _initGL).
            //    Reuse the allocation with texSubImage2D while the size is unchanged.
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
            try {
                if (this.videoTexW === this.inputWidth && this.videoTexH === this.inputHeight) {
                    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.video);
                } else {
                    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.video);
                    this.videoTexW = this.inputWidth;
                    this.videoTexH = this.inputHeight;
                }
            } catch (err) {
                if (err.name === 'SecurityError' || String(err).toLowerCase().includes('cross-origin')) {
                    this.isCorsRestricted = true;
                    this._teardownHdr('off');
                    this.stop();
                    if (this.onCorsError) {
                        this.onCorsError(err);
                    }
                    return;
                }
                console.error('Anime4K texture upload error:', err);
                return;
            }

            gl.viewport(0, 0, w, h);

            const mode = this.config.enabled ? this.config.mode : 'off';
            let currentTex = this.videoTex;

            if (mode !== 'off') {
                const pt = [1.0 / w, 1.0 / h];
                const userStr = Math.max(0, Number(this.config.strength) || 0);
                const scale = this.scaleFactor || 1;
                // Original Anime4K v0.9 strengths: push = scale/6, pushGrad = scale/2.
                // Running push at full strength near 1x is what shredded line art into dots.
                const pushStr = Math.min(1, userStr * Math.min(scale / 6, 1) * (mode === 'sharp' ? 1.5 : 1));
                const gradStr = Math.min(1, userStr * Math.min(scale / 2, 1));

                gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);

                // Ping-pong between tex1 / tex2
                const pass = (pgm, setUniforms) => {
                    const dst = currentTex === this.tex1 ? this.tex2 : this.tex1;
                    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dst, 0);
                    gl.useProgram(pgm.program);
                    gl.bindTexture(gl.TEXTURE_2D, currentTex);
                    gl.uniform1i(pgm.uniforms.u_texture, 0);
                    setUniforms(pgm.uniforms);
                    gl.drawArrays(gl.TRIANGLES, 0, 6);
                    currentTex = dst;
                };

                // 1. Upscale (Catmull-Rom, anti-ringing)
                pass(this.programs.scale, (u) => gl.uniform2f(u.u_size, this.inputWidth, this.inputHeight));

                // 2. Line thinning (skipped in 'fast')
                if (mode !== 'fast' && pushStr > 0.001) {
                    pass(this.programs.push, (u) => {
                        gl.uniform1f(u.u_strength, pushStr);
                        gl.uniform2fv(u.u_pt, pt);
                    });
                }

                // 3 + 4. Gradient + gradient push (edge refinement / anti-aliasing)
                if (gradStr > 0.001) {
                    pass(this.programs.grad, (u) => gl.uniform2fv(u.u_pt, pt));
                    pass(this.programs.pushGrad, (u) => {
                        gl.uniform1f(u.u_strength, gradStr);
                        gl.uniform2fv(u.u_pt, pt);
                    });
                }

                // 5. FXAA (ultra only — the gradient push already anti-aliases)
                if (mode === 'ultra' && this.config.fxaa) {
                    pass(this.programs.fxaa, (u) => gl.uniform2fv(u.u_pt, pt));
                }
            }

            // Final Pass: Draw to screen canvas
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);

            const drawPgm = this.programs.draw;
            gl.useProgram(drawPgm.program);

            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
            gl.uniform1i(drawPgm.uniforms.u_orig_texture, 1);

            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, currentTex);
            gl.uniform1i(drawPgm.uniforms.u_texture, 0);

            gl.uniform1f(drawPgm.uniforms.u_split_enabled, this.config.splitMode ? 1.0 : 0.0);
            gl.uniform1f(drawPgm.uniforms.u_split_pos, this.config.splitPos);

            gl.drawArrays(gl.TRIANGLES, 0, 6);

            if (this.hdrActive && this.hdrPresenter) {
                try {
                    this.hdrPresenter.present(this.canvas, {
                        peak: this.config.hdrPeak,
                        saturation: this.config.hdrSaturation,
                        gamut: this.config.hdrGamut,
                        splitOn: this.config.splitMode,
                        splitPos: this.config.splitPos
                    });
                } catch (err) {
                    console.warn('Anime4K HDR present failed, falling back to SDR:', err);
                    this._teardownHdr('error', err.message);
                }
            }

            // Calculate FPS & Render time
            const endTime = performance.now();
            this.stats.renderTimeMs = Math.round((endTime - startTime) * 10) / 10;
            this._fpsFrames++;

            if (endTime - this._fpsLastTime >= 1000) {
                this.stats.fps = Math.round((this._fpsFrames * 1000) / (endTime - this._fpsLastTime));
                this._fpsFrames = 0;
                this._fpsLastTime = endTime;

                if (this.onStatsUpdate) {
                    this.onStatsUpdate(this.stats);
                }
            }
        }

        getGpuInfo() {
            return this.gpuInfo || Anime4KEngine.getGpuInfo();
        }

        getStats() {
            return Object.assign({}, this.stats);
        }

        // -----------------------------------------------------------------
        // HDR output
        // -----------------------------------------------------------------
        _displayCanvas() {
            return this.hdrActive && this.hdrCanvas ? this.hdrCanvas : this.canvas;
        }

        _setHdrStatus(status, text = '') {
            if (status === 'unsupported' || status === 'error') this._hdrFailedAt = Date.now();
            this.stats.hdr = status;
            this.hdrStatusText = text;
            if (this.onHdrStatus) this.onHdrStatus(status, text);
        }

        _syncHdr() {
            const want = Boolean(this.config.hdr);
            if (want && !this.hdrPresenter) {
                // Don't hammer WebGPU setup after a failure; re-check now and then
                // (e.g. the user turns on Windows HDR later)
                const failed = this.stats.hdr === 'unsupported' || this.stats.hdr === 'error';
                if (failed && Date.now() - (this._hdrFailedAt || 0) < 30000) return;
                void this._startHdr();
            } else if (!want && (this.hdrPresenter || this.stats.hdr !== 'off')) {
                this._teardownHdr('off');
            }
        }

        async _startHdr() {
            const HdrPresenter = (typeof self !== 'undefined' && self.HdrPresenter) || null;
            if (!HdrPresenter) {
                this._setHdrStatus('unsupported', 'HDR module not loaded.');
                return;
            }
            const support = HdrPresenter.checkSupport();
            if (!support.supported) {
                this._setHdrStatus('unsupported', support.reason);
                return;
            }

            const token = ++this._hdrToken;
            ensureHdrStyles();
            const hdrCanvas = document.createElement('canvas');
            const presenter = new HdrPresenter(hdrCanvas);
            this.hdrCanvas = hdrCanvas;
            this.hdrPresenter = presenter;
            this._setHdrStatus('starting');

            try {
                await presenter.init();
            } catch (err) {
                if (token === this._hdrToken) this._teardownHdr('unsupported', err.message);
                return;
            }
            // Turned off (or restarted) while the GPU device was being created
            if (token !== this._hdrToken || !this.config.hdr) {
                presenter.destroy();
                return;
            }

            presenter.onLost = (msg) => this._teardownHdr('error', msg);

            // Mirror the GL canvas' placement: same inline style + classes, right after it
            this._mirrorHdrCanvas();
            this._hdrMirror = new MutationObserver(() => this._mirrorHdrCanvas());
            this._hdrMirror.observe(this.canvas, { attributes: true, attributeFilter: ['style', 'class'] });
            this.canvas.after(hdrCanvas);
            this.canvas.classList.add(HDR_HIDDEN_CLASS);
            if (this._resizeObserver) this._resizeObserver.observe(hdrCanvas);

            this.hdrActive = true;
            this._setHdrStatus('on');
            this._syncDimensions();
            this.render();
        }

        _mirrorHdrCanvas() {
            if (!this.hdrCanvas) return;
            this.hdrCanvas.style.cssText = this.canvas.style.cssText;
            this.hdrCanvas.className = this.canvas.className;
            this.hdrCanvas.classList.remove(HDR_HIDDEN_CLASS);
            this.hdrCanvas.classList.add('anime4k-hdr-canvas');
        }

        _teardownHdr(status = 'off', text = '') {
            this._hdrToken++;
            this.hdrActive = false;
            if (this._hdrMirror) {
                this._hdrMirror.disconnect();
                this._hdrMirror = null;
            }
            if (this.hdrPresenter) {
                this.hdrPresenter.destroy();
                this.hdrPresenter = null;
            }
            if (this.hdrCanvas) {
                if (this._resizeObserver) this._resizeObserver.unobserve(this.hdrCanvas);
                this.hdrCanvas.remove();
                this.hdrCanvas = null;
            }
            if (this.canvas) this.canvas.classList.remove(HDR_HIDDEN_CLASS);
            this._setHdrStatus(status, text);
            if (this.gl && this.video && !this.isRunning) this.render();
        }

        destroy() {
            this._teardownHdr('off');
            this.detachVideo();
            if (this._resizeObserver) {
                this._resizeObserver.disconnect();
                this._resizeObserver = null;
            }
            const gl = this.gl;
            if (!gl) return;

            if (this.quadBuffer) gl.deleteBuffer(this.quadBuffer);
            if (this.fbo) gl.deleteFramebuffer(this.fbo);
            if (this.videoTex) gl.deleteTexture(this.videoTex);
            if (this.tex1) gl.deleteTexture(this.tex1);
            if (this.tex2) gl.deleteTexture(this.tex2);

            Object.values(this.programs || {}).forEach((p) => {
                if (p && p.program) gl.deleteProgram(p.program);
            });
            this.gl = null;
        }
    }

    Anime4KEngine.cleanGpuName = cleanGpuName;
    Anime4KEngine.checkHdrSupport = function () {
        const HdrPresenter = (typeof self !== 'undefined' && self.HdrPresenter) || null;
        return HdrPresenter ? HdrPresenter.checkSupport() : { supported: false, reason: 'HDR module not loaded.' };
    };
    Anime4KEngine.detectGpuType = detectGpuType;
    Anime4KEngine.detectGpu = detectGpuFromGL;
    Anime4KEngine.getGpuInfo = function () {
        try {
            const c = document.createElement('canvas');
            const gl = c.getContext('webgl', { powerPreference: 'high-performance' })
                    || c.getContext('experimental-webgl');
            return detectGpuFromGL(gl);
        } catch (e) {
            return {
                name: 'Unknown GPU',
                vendor: 'Unknown',
                tier: 'Unknown',
                isDedicated: false,
                isNvidia: false,
                isIntel: false,
                raw: ''
            };
        }
    };

    return Anime4KEngine;
}));
