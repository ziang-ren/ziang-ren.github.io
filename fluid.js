/* Stable-fluids smoke for the hero block (Stam 1999, Navier–Stokes on a grid).
   Steps per frame: vorticity confinement → divergence → Jacobi pressure solve
   → subtract pressure gradient → semi-Lagrangian advection of velocity and dye.
   Mouse/touch movement injects velocity + dye in the site palette. */
(() => {
  const hero = document.querySelector('.hero');
  if (!hero || matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  const CFG = {
    SIM_RES: 128,          // velocity / pressure grid (short side)
    DYE_RES: 640,          // dye texture (short side)
    PRESSURE_ITERS: 20,
    CURL: 22,              // vorticity confinement strength → curly wisps
    VEL_DISSIPATION: 0.25,
    DYE_DISSIPATION: 0.9,
    SPLAT_FORCE: 5200,
    SPLAT_RADIUS: 0.22,    // in % of the short side
    DYE_STRENGTH: 0.16,
    STYLE: 'contours',     // 'contours' = iso-lines of ink density, 'lines' = fixed rest lines, 'streaks' = particles, 'smoke'
    CONTOUR_LEVELS: 7,     // 'contours': how many density levels (fewer = sparser lines)
    LINE_LEVELS: 7,        // number of contour lines (max 8), resting in the gaps between text
    LINES_UNDER_NAME: 3,   // how many of them sit together in the gap right under the name
    LINES_BELOW_BIO: 3,    // how many sit together below the bio paragraphs
    OBSTACLE_PAD: 4,       // px of fully solid core around the bio text
    OBSTACLE_FADE: 70,     // px over which the wall softens from solid (1) to free water (0)
    LINE_RELAX: 0.12,      // how fast stirred lines drift back to straight (per second)
    // One colour per line, top → bottom (from the site palette)
    // top → bottom, snow → pale blush
    LINE_COLORS: [[0.93, 0.95, 0.99], [1, 1, 1], [1, 0.97, 0.96], [0.99, 0.95, 0.93], [0.99, 0.92, 0.89], [0.99, 0.89, 0.86], [0.98, 0.86, 0.82], [0.98, 0.84, 0.80]],
    LINE_WIDTH: 1.6,       // in device pixels
    PARTICLES: 128,        // particle texture side → 128² = 16,384 particles
    PARTICLE_LIFE: 3.2,    // seconds before a particle respawns somewhere random
    TRAIL_KEEP: 0.05,      // fraction of a trail left after one second (lower = shorter trails)
  };
  // Five-line mode: large, smooth bends instead of small curls, so lines stay whole
  // Contour mode: calmer water — weaker push, gentle curls, more drag, softer brush
  if (CFG.STYLE === 'contours') Object.assign(CFG, { SPLAT_FORCE: 2000, CURL: 6, VEL_DISSIPATION: 1.0, SPLAT_RADIUS: 0.4, DYE_DISSIPATION: 0.6 });
  if (CFG.STYLE === 'lines') Object.assign(CFG, { CURL: 2, SPLAT_FORCE: 2600, SPLAT_RADIUS: 0.9, VEL_DISSIPATION: 2.0, LINE_RELAX: 1.4, LINE_WIDTH: 2.4 });
  // Palette (linear-ish RGB): blush, snow, lavender, steel
  const PALETTE = CFG.STYLE === 'contours'
    ? [[0.98, 0.84, 0.80], [1, 1, 1], [0.86, 0.90, 0.97], [0.99, 0.93, 0.90]]   // light only
    : [[0.98, 0.84, 0.80], [1, 1, 1], [0.65, 0.71, 0.82], [0.29, 0.42, 0.58]];

  const canvas = document.createElement('canvas');
  canvas.className = 'fluid';
  canvas.setAttribute('aria-hidden', 'true');
  hero.prepend(canvas);
  const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false });
  if (!gl || !gl.getExtension('EXT_color_buffer_float')) { canvas.remove(); return; }
  const floatLinear = !!gl.getExtension('OES_texture_float_linear');

  /* ---------- shaders ---------- */
  const compile = (type, src) => {
    const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const vs = compile(gl.VERTEX_SHADER, `#version 300 es
    in vec2 aPos; uniform vec2 texel; out vec2 vUv, vL, vR, vT, vB;
    void main() {
      vUv = aPos * 0.5 + 0.5;
      vL = vUv - vec2(texel.x, 0.); vR = vUv + vec2(texel.x, 0.);
      vT = vUv + vec2(0., texel.y); vB = vUv - vec2(0., texel.y);
      gl_Position = vec4(aPos, 0., 1.);
    }`);
  const program = body => {
    const p = gl.createProgram();
    gl.attachShader(p, vs);
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, `#version 300 es
      precision highp float; precision highp sampler2D;
      in vec2 vUv, vL, vR, vT, vB; out vec4 o;
      ${body}`));
    gl.bindAttribLocation(p, 0, 'aPos');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    for (let i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i < n; i++) {
      const name = gl.getActiveUniform(p, i).name; u[name] = gl.getUniformLocation(p, name);
    }
    return { p, u };
  };

  // Invisible solid obstacle (a rectangle in uv) placed over the bio text: the fluid flows around it,
  // so the lines it carries can never be pushed into the paragraphs.
  // Soft wall: 1 on the bio text, easing to 0 over OBSTACLE_FADE px outside it (Brinkman-style drag).
  const OBS = `uniform vec4 obs; uniform vec3 obsPx;   // obs = core rect in uv; obsPx = (W, H, fade) in px
    float solidness(vec2 p) {
      vec2 c = 0.5 * (obs.xy + obs.zw), h = 0.5 * (obs.zw - obs.xy);
      vec2 q = max(abs(p - c) - h, 0.) * obsPx.xy;            // distance outside the rect, in px
      return 1. - smoothstep(0., obsPx.z, length(q));
    }
    float keep(vec2 p, float dt) { return pow(max(1. - solidness(p), 0.), dt * 60.); }`;
  let obsRect = [2, 2, 2, 2];   // off-screen until measured

  const P = {
    splat: program(`${OBS} uniform sampler2D uTarget; uniform float aspect, radius; uniform vec3 color; uniform vec2 point;
      void main() { vec2 p = vUv - point; p.x *= aspect;
        o = vec4(texture(uTarget, vUv).xyz + exp(-dot(p, p) / radius) * color * (1. - solidness(vUv)), 1.); }`),
    advect: program(`${OBS} uniform sampler2D uVelocity, uSource; uniform vec2 vTexel; uniform float dt, dissipation, solidZero, solidFade;
      void main() { vec2 c = vUv - dt * texture(uVelocity, vUv).xy * vTexel;
        float f = solidZero > 0.5 ? keep(vUv, dt)              // velocity is dragged to 0 by the wall
          : 1. / (1. + solidFade * solidness(vUv) * dt);       // ink that drifts in fades away, faster deeper in
        o = vec4(texture(uSource, c).xyz / (1. + dissipation * dt) * f, 1.); }`),
    curl: program(`uniform sampler2D uVelocity;
      void main() { float L = texture(uVelocity, vL).y, R = texture(uVelocity, vR).y,
        T = texture(uVelocity, vT).x, B = texture(uVelocity, vB).x;
        o = vec4(0.5 * (R - L - T + B), 0., 0., 1.); }`),
    vorticity: program(`${OBS} uniform sampler2D uVelocity, uCurl; uniform float curl, dt;
      void main() { float L = texture(uCurl, vL).x, R = texture(uCurl, vR).x, T = texture(uCurl, vT).x,
        B = texture(uCurl, vB).x, C = texture(uCurl, vUv).x;
        vec2 f = 0.5 * vec2(abs(T) - abs(B), abs(R) - abs(L));
        f /= length(f) + 1e-4; f *= curl * C; f.y *= -1.;
        vec2 v = texture(uVelocity, vUv).xy + f * dt;
        v *= keep(vUv, dt);
        o = vec4(clamp(v, -1000., 1000.), 0., 1.); }`),
    divergence: program(`${OBS} uniform sampler2D uVelocity;
      void main() { float L = texture(uVelocity, vL).x, R = texture(uVelocity, vR).x,
        T = texture(uVelocity, vT).y, B = texture(uVelocity, vB).y; vec2 C = texture(uVelocity, vUv).xy;
        if (vL.x < 0.) L = -C.x; if (vR.x > 1.) R = -C.x; if (vT.y > 1.) T = -C.y; if (vB.y < 0.) B = -C.y;
        o = vec4(0.5 * (R - L + T - B), 0., 0., 1.); }`),
    clear: program(`uniform sampler2D uTexture; uniform float value;
      void main() { o = value * texture(uTexture, vUv); }`),
    pressure: program(`${OBS} uniform sampler2D uPressure, uDivergence;
      void main() { float L = texture(uPressure, vL).x, R = texture(uPressure, vR).x,
        T = texture(uPressure, vT).x, B = texture(uPressure, vB).x, C = texture(uPressure, vUv).x;
        o = vec4((L + R + B + T - texture(uDivergence, vUv).x) * 0.25, 0., 0., 1.); }`),
    gradient: program(`${OBS} uniform sampler2D uPressure, uVelocity;
      void main() {
        float L = texture(uPressure, vL).x, R = texture(uPressure, vR).x,
        T = texture(uPressure, vT).x, B = texture(uPressure, vB).x, C = texture(uPressure, vUv).x;
        o = vec4((texture(uVelocity, vUv).xy - vec2(R - L, T - B)) * (1. - solidness(vUv)), 0., 1.); }`),
    display: program(`uniform sampler2D uTexture; uniform float uLines, uContour, levels, lineWidth; uniform vec3 lineColors[8];
      void main() {
        vec3 c = texture(uTexture, vUv).rgb; float m = max(c.r, max(c.g, c.b));
        if (uContour > 0.5) {
          // Iso-lines of ink density (sqrt spreads them into faint wisps too)
          float v = sqrt(m) * levels;
          float d = min(fract(v), 1. - fract(v));
          float line = 1. - smoothstep(0., max(fwidth(v), 1e-3) * lineWidth, d);
          float fade = smoothstep(0.004, 0.03, m);
          float a = line * fade * 0.9 + fade * 0.05;
          o = vec4(c / max(m, 1e-4) * a, a); return;
        }
        if (uLines < 0.5) { float a = min(m, 0.85); o = vec4(c * (a / max(m, 1e-4)), a); return; }
        // Contour lines of the advected phase field φ (φ = y·(N+1) at rest → N straight, evenly spaced lines)
        float v = texture(uTexture, vUv).x;
        float k = floor(v + 0.5);                                  // nearest level
        float d = abs(v - k);
        float w = max(fwidth(v), 1e-3) * lineWidth;
        float line = 1. - smoothstep(0., w, d);
        if (k < 1. || k > levels) line = 0.;
        int idx = int(levels - k);                                 // top line first
        vec3 col = lineColors[clamp(idx, 0, 7)];
        float a = line * 0.95;
        o = vec4(col * a, a);
      }`),
  };

  /* ---------- phase field for contour lines ---------- */
  // Rest state φ0(y): piecewise-linear so that φ0 = 1…5 exactly at the five chosen line heights
  // (ys, bottom→top in uv), which sit in the gaps between blocks of text.
  const REST = `uniform float ys[8]; uniform float nLines;
    float rest(float y) {
      float py = 0., pv = 0.;
      for (int i = 0; i < 8; i++) {
        if (float(i) >= nLines) break;
        if (y < ys[i]) return pv + (y - py) / max(ys[i] - py, 1e-4) * (float(i + 1) - pv);
        py = ys[i]; pv = float(i + 1);
      }
      return pv + (y - py) / max(1. - py, 1e-4) * (nLines + 1. - pv);
    }`;
  P.phaseInit = program(`${REST} void main() { o = vec4(rest(vUv.y), 0., 0., 1.); }`);
  // Relax toward the rest state so stirred lines slowly straighten again
  P.phaseRelax = program(`${REST} ${OBS} uniform sampler2D uTexture; uniform float k;
    void main() { float v = texture(uTexture, vUv).x;
      o = vec4(mix(v, rest(vUv.y), mix(k, 1., solidness(vUv))), 0., 0., 1.); }`);

  /* Find horizontal bands with no text in the hero and spread the five lines into them. */
  const N = Math.min(8, CFG.LINE_LEVELS);
  let restYs = Array.from({ length: N }, (_, i) => (i + 1) / (N + 1));
  const computeRest = () => {
    const H = hero.clientHeight, top0 = hero.getBoundingClientRect().top, pad = 5;
    const nav = document.querySelector('header.site');
    const minY = (nav ? nav.offsetHeight : 0) + 12, maxY = H - 16;
    // The bio counts as one block, so no line ever rests between its paragraphs
    const busy = [...hero.querySelectorAll('h1, .motto, .motto-sub, .bio p')]
      .flatMap(el => [...el.getClientRects()])
      .map(r => [r.top - top0 - pad, r.bottom - top0 + pad]);
    // No line between the "Ph.D. student…" line and the bio either: treat them as one band
    // The bio's real extent = its paragraphs (the .bio grid cell itself stretches to the photo card's height)
    const ps = [...hero.querySelectorAll('.bio p')].map(e => e.getBoundingClientRect());
    const bioBox = ps.length ? { left: Math.min(...ps.map(r => r.left)), right: Math.max(...ps.map(r => r.right)),
      top: Math.min(...ps.map(r => r.top)), bottom: Math.max(...ps.map(r => r.bottom)) } : null;
    const bio = bioBox && { getBoundingClientRect: () => bioBox };
    const sub = hero.querySelector('.motto-sub');
    if (sub && bioBox) busy.push([sub.getBoundingClientRect().top - top0 - pad, bioBox.bottom - top0 + pad]);
    busy.sort((a, b) => a[0] - b[0]);
    // Solid obstacle over the bio
    if (bio) {
      const r = bio.getBoundingClientRect(), hr = hero.getBoundingClientRect(), W = hero.clientWidth, q = CFG.OBSTACLE_PAD;
      obsRect = [(r.left - hr.left - q) / W, 1 - (r.bottom - top0 + q) / H, (r.right - hr.left + q) / W, 1 - (r.top - top0 - q) / H];
    }
    const gaps = []; let y = minY;
    for (const [a, b] of busy) { if (a > y) gaps.push({ a: y, b: Math.min(a, maxY), n: 0 }); y = Math.max(y, b); }
    if (y < maxY) gaps.push({ a: y, b: maxY, n: 0 });
    const usable = gaps.filter(g => g.b - g.a >= 6);
    if (!usable.length) return;
    // Fixed groups: under the name, and below the bio
    const group = (el, count) => {
      if (!el || count <= 0) return;
      const below = el.getBoundingClientRect().bottom - top0 + pad;
      const g = usable.reduce((best, x) => Math.abs(x.a - below) < Math.abs(best.a - below) ? x : best);
      if (Math.abs(g.a - below) < 4) g.n = Math.min(count, N - usable.reduce((t, x) => t + x.n, 0));
    };
    group(hero.querySelector('h1'), CFG.LINES_UNDER_NAME);
    group(bio, CFG.LINES_BELOW_BIO);
    // Spread out: one line per gap first (largest gaps win), then extra lines where there is most room
    const taken = usable.reduce((t, g) => t + g.n, 0);
    [...usable].filter(g => !g.n).sort((p, q) => (q.b - q.a) - (p.b - p.a)).slice(0, N - taken).forEach(g => { g.n = 1; });
    for (let left = N - usable.reduce((t, g) => t + g.n, 0); left > 0; left--)
      usable.reduce((best, g) => ((g.b - g.a) / (g.n + 1) > (best.b - best.a) / (best.n + 1) ? g : best)).n++;
    const ysPx = usable.flatMap(g => Array.from({ length: g.n }, (_, j) => g.a + (g.b - g.a) * (j + 1) / (g.n + 1)));
    restYs = ysPx.map(px => 1 - px / H).sort((p, q) => p - q);   // uv, bottom → top
  };
  const setRest = u => {
    gl.uniform1fv(u['ys[0]'], [...restYs, ...Array(8 - restYs.length).fill(1)]);
    gl.uniform1f(u.nLines, restYs.length);
  };

  /* ---------- particle programs (streaklines) ---------- */
  // Update: move each particle through the velocity field (forward Euler), respawn when old / off-screen.
  P.particles = program(`uniform sampler2D uState, uVelocity; uniform vec2 vTexel; uniform float dt, seed, life;
    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    void main() {
      ivec2 id = ivec2(gl_FragCoord.xy);
      vec4 s = texelFetch(uState, id, 0);
      vec2 p = s.xy + dt * texture(uVelocity, s.xy).xy * vTexel;
      float age = s.z + dt;
      float r = hash(gl_FragCoord.xy * 0.0137 + seed);
      bool reset = age > life * (0.5 + 0.5 * r) || any(lessThan(p, vec2(0.))) || any(greaterThan(p, vec2(1.)));
      if (reset) { p = vec2(hash(gl_FragCoord.xy + seed * 1.7), hash(gl_FragCoord.yx * 1.3 + seed * 3.1)); age = 0.; }
      o = vec4(p, age, reset ? 1. : 0.);
    }`);
  // Fade the trail buffer a little every frame so old segments dissolve.
  P.fade = program(`uniform sampler2D uTexture; uniform float keep;
    void main() { o = texture(uTexture, vUv) * keep; }`);
  // Draw one line segment per particle: previous position → new position.
  const linesProg = (() => {
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, `#version 300 es
      uniform sampler2D uOld, uNew, uVelocity, uDye; uniform int texW;
      out vec4 vColor;
      void main() {
        int i = gl_VertexID / 2;
        ivec2 c = ivec2(i % texW, i / texW);
        vec4 nw = texelFetch(uNew, c, 0), od = texelFetch(uOld, c, 0);
        bool respawned = nw.w > 0.5;
        vec2 p = (gl_VertexID % 2 == 1 || respawned) ? nw.xy : od.xy;
        float speed = length(texture(uVelocity, nw.xy).xy);
        vec3 dye = texture(uDye, nw.xy).rgb; float m = max(dye.r, max(dye.g, dye.b));
        vec3 hue = mix(vec3(1.), dye / max(m, 1e-4), smoothstep(0.003, 0.03, m)); // ink colour, else snow-white
        float a = respawned ? 0. : smoothstep(1.5, 40., speed) * 0.8;          // only moving water shows
        vColor = vec4(hue * a, a);
        gl_Position = vec4(p * 2. - 1., 0., 1.);
      }`));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, `#version 300 es
      precision highp float; in vec4 vColor; out vec4 o; void main() { o = vColor; }`));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    for (let i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i < n; i++) {
      const name = gl.getActiveUniform(p, i).name; u[name] = gl.getUniformLocation(p, name);
    }
    return { p, u };
  })();
  const emptyVAO = gl.createVertexArray();

  /* ---------- geometry + framebuffers ---------- */
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, -1, 1, 1, 1, 1, -1]), gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 0, 2, 3]), gl.STATIC_DRAW);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.enableVertexAttribArray(0);

  const makeFBO = (w, h, internal = gl.RGBA16F, type = gl.HALF_FLOAT, filter = gl.LINEAR, data = null, clear = [0, 0, 0, 1]) => {
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, gl.RGBA, type, data);
    const f = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, f);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    gl.viewport(0, 0, w, h);
    if (!data) { gl.clearColor(...clear); gl.clear(gl.COLOR_BUFFER_BIT); }
    return { t, f, w, h, tx: 1 / w, ty: 1 / h,
      attach(id) { gl.activeTexture(gl.TEXTURE0 + id); gl.bindTexture(gl.TEXTURE_2D, t); return id; } };
  };
  const makeDouble = (w, h, ...opts) => {
    let a = makeFBO(w, h, ...opts), b = makeFBO(w, h, ...opts);
    return { w, h, tx: 1 / w, ty: 1 / h, get read() { return a; }, get write() { return b; }, swap() { [a, b] = [b, a]; } };
  };
  const gridSize = res => {
    const aspect = canvas.width / canvas.height;
    return aspect >= 1 ? [Math.round(res * aspect), res] : [res, Math.round(res / aspect)];
  };

  let velocity, dye, pressure, divergence, curlFBO, trail, particles, phase;
  const seedParticles = () => {
    const n = CFG.PARTICLES, data = new Float32Array(n * n * 4);
    for (let i = 0; i < n * n; i++) {
      data[i * 4] = Math.random(); data[i * 4 + 1] = Math.random();
      data[i * 4 + 2] = Math.random() * CFG.PARTICLE_LIFE; data[i * 4 + 3] = 1;
    }
    particles = makeDouble(n, n, gl.RGBA32F, gl.FLOAT, gl.NEAREST, data);
  };
  const resize = () => {
    const dpr = Math.min(devicePixelRatio || 1, 1.5);
    const w = Math.max(1, Math.round(hero.clientWidth * dpr)), h = Math.max(1, Math.round(hero.clientHeight * dpr));
    if (w === canvas.width && h === canvas.height && velocity) return;
    canvas.width = w; canvas.height = h;
    const [sw, sh] = gridSize(CFG.SIM_RES), [dw, dh] = gridSize(CFG.DYE_RES);
    velocity = makeDouble(sw, sh); pressure = makeDouble(sw, sh);
    divergence = makeFBO(sw, sh); curlFBO = makeFBO(sw, sh);
    dye = makeDouble(dw, dh);
    phase = floatLinear ? makeDouble(dw, dh, gl.RGBA32F, gl.FLOAT, gl.LINEAR) : makeDouble(dw, dh);
    computeRest();
    const pu = use(P.phaseInit); setRest(pu);
    blit(phase.read);
    trail = makeDouble(w, h, gl.RGBA16F, gl.HALF_FLOAT, gl.LINEAR, null, [0, 0, 0, 0]);
    if (!particles) seedParticles();
  };

  const use = (prog, texelOf) => {
    gl.useProgram(prog.p);
    if (texelOf && prog.u.texel) gl.uniform2f(prog.u.texel, texelOf.tx, texelOf.ty);
    if (prog.u.obs) { gl.uniform4fv(prog.u.obs, obsRect); gl.uniform3f(prog.u.obsPx, hero.clientWidth, hero.clientHeight, CFG.OBSTACLE_FADE); }
    return prog.u;
  };
  const blit = target => {
    if (target) { gl.bindFramebuffer(gl.FRAMEBUFFER, target.f); gl.viewport(0, 0, target.w, target.h); }
    else { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, canvas.width, canvas.height); }
    gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
  };

  /* ---------- simulation ---------- */
  const splat = (x, y, dx, dy, color) => {
    const aspect = canvas.width / canvas.height;
    let u = use(P.splat, velocity);
    gl.uniform1i(u.uTarget, velocity.read.attach(0));
    gl.uniform1f(u.aspect, aspect);
    gl.uniform2f(u.point, x, y);
    gl.uniform3f(u.color, dx, dy, 0);
    gl.uniform1f(u.radius, (CFG.SPLAT_RADIUS / 100) * (aspect > 1 ? aspect : 1));
    blit(velocity.write); velocity.swap();
    gl.uniform1i(u.uTarget, dye.read.attach(0));
    gl.uniform3f(u.color, color[0], color[1], color[2]);
    blit(dye.write); dye.swap();
  };

  const step = dt => {
    gl.disable(gl.BLEND);
    let u = use(P.curl, velocity);
    gl.uniform1i(u.uVelocity, velocity.read.attach(0)); blit(curlFBO);

    u = use(P.vorticity, velocity);
    gl.uniform1i(u.uVelocity, velocity.read.attach(0)); gl.uniform1i(u.uCurl, curlFBO.attach(1));
    gl.uniform1f(u.curl, CFG.CURL); gl.uniform1f(u.dt, dt);
    blit(velocity.write); velocity.swap();

    u = use(P.divergence, velocity);
    gl.uniform1i(u.uVelocity, velocity.read.attach(0)); blit(divergence);

    u = use(P.clear, pressure);
    gl.uniform1i(u.uTexture, pressure.read.attach(0)); gl.uniform1f(u.value, 0.8);
    blit(pressure.write); pressure.swap();

    u = use(P.pressure, pressure);
    gl.uniform1i(u.uDivergence, divergence.attach(0));
    for (let i = 0; i < CFG.PRESSURE_ITERS; i++) {
      gl.uniform1i(u.uPressure, pressure.read.attach(1)); blit(pressure.write); pressure.swap();
    }

    u = use(P.gradient, velocity);
    gl.uniform1i(u.uPressure, pressure.read.attach(0)); gl.uniform1i(u.uVelocity, velocity.read.attach(1));
    blit(velocity.write); velocity.swap();

    u = use(P.advect, velocity);
    gl.uniform2f(u.vTexel, velocity.tx, velocity.ty);
    gl.uniform1i(u.uVelocity, velocity.read.attach(0)); gl.uniform1i(u.uSource, velocity.read.attach(0));
    gl.uniform1f(u.dt, dt); gl.uniform1f(u.dissipation, CFG.VEL_DISSIPATION); gl.uniform1f(u.solidZero, 1);
    blit(velocity.write); velocity.swap();

    u = use(P.advect, dye);
    gl.uniform1i(u.uVelocity, velocity.read.attach(0)); gl.uniform1i(u.uSource, dye.read.attach(1));
    gl.uniform1f(u.dissipation, CFG.DYE_DISSIPATION); gl.uniform1f(u.solidZero, 0); gl.uniform1f(u.solidFade, 6);
    blit(dye.write); dye.swap();

    if (CFG.STYLE === 'lines') {
      gl.uniform1i(u.uSource, phase.read.attach(1));
      gl.uniform1f(u.dissipation, 0); gl.uniform1f(u.solidZero, 0); gl.uniform1f(u.solidFade, 0);
      blit(phase.write); phase.swap();
      u = use(P.phaseRelax);
      gl.uniform1i(u.uTexture, phase.read.attach(0));
      setRest(u);
      gl.uniform1f(u.k, 1 - Math.exp(-CFG.LINE_RELAX * dt));
      blit(phase.write); phase.swap();
    }
  };

  const stepParticles = dt => {
    let u = use(P.particles, particles);
    gl.uniform1i(u.uState, particles.read.attach(0));
    gl.uniform1i(u.uVelocity, velocity.read.attach(1));
    gl.uniform2f(u.vTexel, velocity.tx, velocity.ty);
    gl.uniform1f(u.dt, dt); gl.uniform1f(u.seed, Math.random() * 100); gl.uniform1f(u.life, CFG.PARTICLE_LIFE);
    blit(particles.write); particles.swap();             // read = new, write = old

    u = use(P.fade, trail);
    gl.uniform1i(u.uTexture, trail.read.attach(0)); gl.uniform1f(u.keep, Math.pow(CFG.TRAIL_KEEP, dt));
    blit(trail.write);

    gl.useProgram(linesProg.p);
    const L = linesProg.u;
    gl.uniform1i(L.uNew, particles.read.attach(0)); gl.uniform1i(L.uOld, particles.write.attach(1));
    gl.uniform1i(L.uVelocity, velocity.read.attach(2)); gl.uniform1i(L.uDye, dye.read.attach(3));
    gl.uniform1i(L.texW, CFG.PARTICLES);
    gl.bindVertexArray(emptyVAO);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArrays(gl.LINES, 0, CFG.PARTICLES * CFG.PARTICLES * 2);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(null);
    trail.swap();
  };

  const render = () => {
    const u = use(P.display);
    const streaks = CFG.STYLE === 'streaks';
    gl.uniform1i(u.uTexture, (streaks ? trail : CFG.STYLE === 'lines' ? phase : dye).read.attach(0));
    gl.uniform3fv(u['lineColors[0]'], CFG.LINE_COLORS.flat());
    gl.uniform1f(u.uLines, CFG.STYLE === 'lines' ? 1 : 0);
    gl.uniform1f(u.uContour, CFG.STYLE === 'contours' ? 1 : 0);
    gl.uniform1f(u.levels, CFG.STYLE === 'contours' ? CFG.CONTOUR_LEVELS : restYs.length);
    gl.uniform1f(u.lineWidth, CFG.LINE_WIDTH);
    gl.clearColor(0, 0, 0, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT);
    blit(null);
  };

  /* ---------- input ---------- */
  let paletteT = Math.random() * PALETTE.length;
  const nextColor = () => {
    paletteT = (paletteT + 0.012) % PALETTE.length;
    const i = Math.floor(paletteT), f = paletteT - i, a = PALETTE[i], b = PALETTE[(i + 1) % PALETTE.length];
    return a.map((v, k) => (v + (b[k] - v) * f) * CFG.DYE_STRENGTH);
  };
  const queue = [];
  let last = null;
  hero.addEventListener('pointermove', e => {
    const r = canvas.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width, y = 1 - (e.clientY - r.top) / r.height;
    if (last) {
      const aspect = r.width / r.height;
      let dx = x - last.x, dy = y - last.y;
      if (aspect < 1) dx *= aspect; else dy /= aspect;
      if (dx || dy) queue.push([x, y, dx * CFG.SPLAT_FORCE, dy * CFG.SPLAT_FORCE, nextColor()]);
    }
    last = { x, y };
  }, { passive: true });
  hero.addEventListener('pointerleave', () => { last = null; });

  // A few "ink drops" on load so visitors notice the effect
  const inkDrops = n => {
    for (let i = 0; i < n; i++) {
      const c = PALETTE[i % 2 ? 0 : 1].map(v => v * 0.55);
      queue.push([0.15 + Math.random() * 0.7, 0.25 + Math.random() * 0.6,
        (Math.random() - 0.5) * 900, (Math.random() - 0.5) * 900, c]);
    }
  };

  /* ---------- loop (pauses when hero is off-screen or tab hidden) ---------- */
  let running = false, heroVisible = false, raf = 0, prev = performance.now();
  const frame = now => {
    raf = 0;
    if (!running) return;
    const dt = Math.min((now - prev) / 1000, 1 / 60); prev = now;
    resize();
    while (queue.length) splat(...queue.shift());
    step(dt);
    if (CFG.STYLE === 'streaks') stepParticles(dt);
    render();
    raf = requestAnimationFrame(frame);
  };
  const start = () => { if (!raf && running) { prev = performance.now(); raf = requestAnimationFrame(frame); } };
  const update = () => { running = heroVisible && !document.hidden; start(); };
  new IntersectionObserver(([e]) => { heroVisible = e.isIntersecting; update(); }).observe(hero);
  document.addEventListener('visibilitychange', update);

  resize();
  if (document.fonts) document.fonts.ready.then(computeRest);
  new ResizeObserver(computeRest).observe(hero);
  if (CFG.STYLE !== 'lines') inkDrops(5);   // lines start perfectly still and straight

  /* ---------- "Hello from Navier & Stokes": a small live-tuning panel ---------- */
  // Every value below is read from CFG each frame, so a slider change takes effect immediately.
  const wipe = fbo => {
    const u = use(P.clear, fbo);
    gl.uniform1i(u.uTexture, fbo.read.attach(0)); gl.uniform1f(u.value, 0);
    blit(fbo.write); fbo.swap();
  };
  const KNOBS = [
    // [CFG key, label, min, max, step, format]
    ['VEL_DISSIPATION', 'Viscosity', 0, 4, 0.05, v => v.toFixed(2)],
    ['CURL', 'Swirl', 0, 30, 0.5, v => v.toFixed(1)],
  ];
  const DEFAULTS = Object.fromEntries(KNOBS.map(([k]) => [k, CFG[k]]));

  const kit = document.createElement('div');
  kit.className = 'flowkit';
  kit.innerHTML = `
    <button type="button" class="flowkit-toggle" aria-expanded="false" aria-controls="flowkit-panel">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2 7c3-3 5 3 8 0s5 3 8 0M2 13c3-3 5 3 8 0s5 3 8 0"/></svg>
      <span>Hello from Navier &amp; Stokes</span>
    </button>
    <div class="flowkit-panel" id="flowkit-panel" hidden>
      ${KNOBS.map(([k, label, min, max, st, fmt]) => `
        <label><span>${label}</span><output data-for="${k}">${fmt(CFG[k])}</output>
          <input type="range" data-key="${k}" min="${min}" max="${max}" step="${st}" value="${CFG[k]}"></label>`).join('')}
      <div class="flowkit-actions">
        <button type="button" data-act="drop">Drop ink</button>
        <button type="button" data-act="clear">Clear</button>
        <button type="button" data-act="reset">Reset</button>
      </div>
    </div>`;
  hero.append(kit);
  // Keep the panel from stirring the water underneath it
  ['pointermove', 'pointerdown'].forEach(t => kit.addEventListener(t, e => e.stopPropagation()));
  kit.addEventListener('pointerenter', () => { last = null; });

  const toggle = kit.querySelector('.flowkit-toggle'), panel = kit.querySelector('.flowkit-panel');
  toggle.addEventListener('click', () => {
    const open = panel.hidden; panel.hidden = !open; toggle.setAttribute('aria-expanded', String(open));
  });
  const show = k => { const o = kit.querySelector(`output[data-for="${k}"]`), knob = KNOBS.find(x => x[0] === k); o.textContent = knob[5](CFG[k]); };
  kit.addEventListener('input', e => {
    const k = e.target.dataset.key; if (!k) return;
    CFG[k] = parseFloat(e.target.value); show(k);
  });
  kit.addEventListener('click', e => {
    const act = e.target.dataset.act; if (!act) return;
    if (act === 'drop') inkDrops(4);
    if (act === 'clear') { wipe(dye); wipe(velocity); wipe(pressure); }
    if (act === 'reset') {
      Object.assign(CFG, DEFAULTS);
      kit.querySelectorAll('input[data-key]').forEach(i => { i.value = CFG[i.dataset.key]; show(i.dataset.key); });
    }
    start();
  });
})();
