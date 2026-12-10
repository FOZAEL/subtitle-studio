/**
 * Mono Studio motion kit.
 *
 * Springs everywhere, a tiny overshoot at most (damping ratio ~0.86). One shared
 * rAF loop that only runs while something is moving. Respects reduced motion.
 *
 *   MS.spring(value, opts)          -> Spring (to / snap / v)
 *   MS.enhanceToggle(input)         -> stretchy knob on a checkbox switch
 *   MS.segmentFromSelect(select)    -> liquid tab bar driven by (and driving) a <select>
 *   MS.pressable(el)                -> spring press feedback
 *   new MS.Morph(box, layers)       -> one shape that morphs between content layers
 */
(function (root) {
    'use strict';

    if (root.MS) return; // loaded once per realm

    const K = 420;          // stiffness
    const ZETA = 0.86;      // damping ratio: tiny overshoot at most
    const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

    const springs = new Set();
    const renderers = new Set();
    let raf = 0;
    let last = 0;

    class Spring {
        constructor(v, { k = K, zeta = ZETA } = {}) {
            this.v = v; this.t = v; this.vel = 0;
            this.setParams(k, zeta);
        }
        setParams(k, zeta = ZETA) { this.k = k; this.c = 2 * zeta * Math.sqrt(k); return this; }
        to(t) {
            this.t = t;
            if (reduced()) { this.v = t; this.vel = 0; }
            springs.add(this);
            wake();
            return this;
        }
        snap(v) { this.v = this.t = v; this.vel = 0; springs.delete(this); wake(); return this; }
        get settled() { return this.v === this.t && this.vel === 0; }
        step(dt) {
            const a = -this.k * (this.v - this.t) - this.c * this.vel;
            this.vel += a * dt;
            this.v += this.vel * dt;
            if (Math.abs(this.v - this.t) < 1e-3 && Math.abs(this.vel) < 1e-3) {
                this.v = this.t; this.vel = 0;
                springs.delete(this);
            }
        }
    }

    function wake() {
        if (!raf) {
            last = performance.now();
            raf = requestAnimationFrame(frame);
        }
    }

    function frame(now) {
        const dt = Math.min(0.05, (now - last) / 1000);
        last = now;
        const steps = Math.max(1, Math.ceil(dt * 240));
        const h = dt / steps;
        for (let i = 0; i < steps; i++) springs.forEach((s) => s.step(h));
        renderers.forEach((fn) => fn());
        raf = springs.size ? requestAnimationFrame(frame) : 0;
    }

    /** Register a render callback; returns an unregister function. */
    function onFrame(fn) {
        renderers.add(fn);
        wake();
        return () => renderers.delete(fn);
    }

    const clamp01 = (x) => Math.min(1, Math.max(0, x));

    /**
     * Stretchy toggle: the knob's leading edge rides a stiffer spring than the
     * trailing edge, so it stretches toward where it's going, then catches up.
     * Works with <label class="switch"><input type=checkbox><span class="switch-slider"></span></label>
     * and similar markup: pass the checkbox.
     */
    function enhanceToggle(input) {
        if (!input || input.__msToggle) return () => {};
        const track = input.nextElementSibling;
        if (!track) return () => {};
        input.__msToggle = true;
        track.classList.add('ms-track');
        const knob = document.createElement('span');
        knob.className = 'ms-knob';
        track.appendChild(knob);

        const geom = () => {
            const w = track.clientWidth || 36;
            const h = track.clientHeight || 20;
            const pad = Math.max(2, Math.round(h * 0.12));
            const size = h - pad * 2;
            return { off: [pad, pad + size], on: [w - pad - size, w - pad] };
        };
        let g = geom();
        const start = input.checked ? g.on : g.off;
        const L = new Spring(start[0]);
        const R = new Spring(start[1]);
        const mix = new Spring(input.checked ? 1 : 0);

        const set = (on) => {
            g = geom();
            const target = on ? g.on : g.off;
            (on ? R : L).setParams(K * 1.8);
            (on ? L : R).setParams(K * 0.7);
            L.to(target[0]); R.to(target[1]); mix.to(on ? 1 : 0);
        };
        input.addEventListener('change', () => set(input.checked));
        // Programmatic `checked = x` doesn't fire change: watch the property too
        const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked');
        Object.defineProperty(input, 'checked', {
            configurable: true,
            get() { return desc.get.call(this); },
            set(v) { const prev = desc.get.call(this); desc.set.call(this, v); if (prev !== Boolean(v)) set(Boolean(v)); }
        });

        const unbind = onFrame(() => {
            knob.style.transform = `translateX(${L.v}px)`;
            knob.style.width = Math.max(8, R.v - L.v) + 'px';
            track.style.setProperty('--on', clamp01(mix.v).toFixed(3));
        });
        // Fonts/layout may settle after first paint
        requestAnimationFrame(() => { g = geom(); const t = input.checked ? g.on : g.off; L.snap(t[0]); R.snap(t[1]); });
        return unbind;
    }

    /**
     * Liquid tab bar mirroring a <select>. The select stays the source of truth
     * (hidden but in the DOM), so existing change listeners keep working.
     */
    function segmentFromSelect(select, { labels } = {}) {
        if (!select || select.__msSeg) return null;
        select.__msSeg = true;

        const bar = document.createElement('div');
        bar.className = 'ms-seg';
        bar.setAttribute('role', 'tablist');
        const ind = document.createElement('span');
        ind.className = 'ms-seg-ind';
        bar.appendChild(ind);

        const opts = [...select.options].filter((o) => !o.disabled);
        const btns = opts.map((o) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.setAttribute('role', 'tab');
            b.textContent = (labels && labels[o.value]) || o.textContent.replace(/\s*\(.*\)\s*$/, '');
            b.title = o.textContent;
            b.addEventListener('click', () => {
                if (select.value === o.value) return;
                select.value = o.value;
                select.dispatchEvent(new Event('change', { bubbles: true }));
                sync();
            });
            bar.appendChild(b);
            return b;
        });

        select.classList.add('ms-hidden-select');
        select.after(bar);

        const L = new Spring(0);
        const R = new Spring(0);
        let index = -1;

        function sync(instant) {
            const i = Math.max(0, opts.findIndex((o) => o.value === select.value));
            const b = btns[i];
            if (!b) return;
            const dir = i > index ? 1 : -1;
            (dir > 0 ? R : L).setParams(K * 1.8);
            (dir > 0 ? L : R).setParams(K * 0.65);
            if (instant || index < 0) {
                L.snap(b.offsetLeft); R.snap(b.offsetLeft + b.offsetWidth);
            } else {
                L.to(b.offsetLeft); R.to(b.offsetLeft + b.offsetWidth);
            }
            index = i;
            btns.forEach((x, j) => x.setAttribute('aria-selected', String(j === i)));
        }

        select.addEventListener('change', () => sync());
        // Programmatic `select.value = x` doesn't fire change
        const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
        Object.defineProperty(select, 'value', {
            configurable: true,
            get() { return desc.get.call(this); },
            set(v) { desc.set.call(this, v); requestAnimationFrame(() => sync()); }
        });

        const unbind = onFrame(() => {
            ind.style.transform = `translateX(${L.v}px)`;
            ind.style.width = Math.max(8, R.v - L.v) + 'px';
        });
        requestAnimationFrame(() => sync(true));
        if (document.fonts) document.fonts.ready.then(() => sync(true));
        return { bar, sync, destroy: unbind };
    }

    /** Spring press feedback (scale) for buttons. */
    function pressable(el, depth = 0.96) {
        if (!el || el.__msPress) return () => {};
        el.__msPress = true;
        const s = new Spring(1, { k: 700, zeta: 0.6 });
        el.addEventListener('pointerdown', () => s.to(depth));
        const up = () => s.to(1);
        el.addEventListener('pointerup', up);
        el.addEventListener('pointerleave', up);
        el.addEventListener('pointercancel', up);
        return onFrame(() => { el.style.transform = s.v === 1 ? '' : `scale(${s.v})`; });
    }

    /**
     * One shape, never cut: `box` morphs its width/height/radius between the
     * natural sizes of its content layers; the outgoing layer exits with a short
     * blur, the incoming one enters a beat later.
     *
     * layers: { name: element } (each absolutely positioned at the anchor corner)
     * radius: { name: px }  (999 = pill: clamped to half the height)
     */
    class Morph {
        constructor(box, layers, { radius = {}, initial } = {}) {
            this.box = box;
            this.layers = layers;
            this.radius = radius;
            this.current = initial || Object.keys(layers)[0];
            this.w = new Spring(0);
            this.h = new Spring(0);
            this.r = new Spring(radius[this.current] ?? 16);
            this.op = {};
            Object.keys(layers).forEach((name) => {
                this.op[name] = new Spring(name === this.current ? 1 : 0, { k: K * 2.4, zeta: 1 });
            });
            this.enterTimer = 0;
            this.ready = false;
            this.unbind = onFrame(() => this.render());
        }

        size(name) {
            const el = this.layers[name];
            return { w: el.offsetWidth, h: el.offsetHeight };
        }

        /** Re-measure the current layer (e.g. its content changed). */
        refresh(instant) {
            const s = this.size(this.current);
            if (!this.ready || instant) {
                this.w.snap(s.w); this.h.snap(s.h);
                this.ready = true;
            } else {
                this.w.to(s.w); this.h.to(s.h);
            }
        }

        show(name) {
            if (!this.layers[name]) return;
            const prev = this.current;
            this.current = name;
            this.refresh();
            this.r.to(this.radius[name] ?? 16);
            if (prev === name) return;
            // Exit first, enter a beat later, so the two contents never overlap
            this.op[prev].to(0);
            clearTimeout(this.enterTimer);
            this.enterTimer = setTimeout(() => this.op[name].to(1), reduced() ? 0 : 80);
            wake();
        }

        render() {
            const h = Math.max(0, this.h.v);
            this.box.style.width = Math.max(0, this.w.v) + 'px';
            this.box.style.height = h + 'px';
            this.box.style.borderRadius = Math.min(Math.max(0, this.r.v), h / 2) + 'px';
            for (const [name, el] of Object.entries(this.layers)) {
                const o = clamp01(this.op[name].v);
                el.style.opacity = o;
                el.style.filter = o > 0.995 ? '' : `blur(${((1 - o) * 6).toFixed(2)}px)`;
                el.style.visibility = o < 0.01 && name !== this.current ? 'hidden' : 'visible';
                el.style.pointerEvents = name === this.current ? 'auto' : 'none';
            }
        }

        destroy() { this.unbind(); clearTimeout(this.enterTimer); }
    }

    root.MS = {
        Spring,
        spring: (v, opts) => new Spring(v, opts),
        onFrame,
        enhanceToggle,
        segmentFromSelect,
        pressable,
        Morph,
        reduced
    };
})(typeof self !== 'undefined' ? self : this);
