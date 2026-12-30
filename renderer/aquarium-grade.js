'use strict';
/*
 * Aquarium integration grade — the APPROVED treatment stack
 * (proofs/treatment.py + treatment_bed.py, Coffee-approved at both
 * anchors) implemented as a realtime WebGL grade pass, replacing
 * the M1 CSS-filter approximation (AQUARIUM-M1.md deviation 5).
 *
 * Pipeline (two passes over the character layer):
 *   Pass A (grade): proof grade (matte tighten, channel gains,
 *     wash, saturation) -> step 1 value integration (lum gain +
 *     highlight shoulder, saturation pull, shadow tint) -> step 1b
 *     interior alpha floor (6.4.1 Defect 4: weak interior keying
 *     raised toward its opaque neighborhood; edges untouched) ->
 *     step 2 light wrap (warm lift, cool dim, cool rim) with
 *     per-zone aim.
 *   Pass B (finish): step 5a surface softening (gaussian blend),
 *     step 3 edge melt (alpha feather + band fade). The offline
 *     band blend pushes composited edge pixels toward the room
 *     pixel behind her; over a known backdrop that is exactly an
 *     alpha reduction a' = a*(1-(1-a)*edgeBlend) with unchanged
 *     RGB, which is what pass B emits — the stage composites the
 *     canvas over the painting, so the results are identical.
 *   Step 4 grounding lives in the stage (three-ellipse shadow,
 *     model.treatmentShadowSpec); the unifying grain stays a stage
 *     overlay. Both were already stage elements by design.
 *
 * Faithfulness notes (honest deltas vs the offline scripts):
 *   - The wrap's warm term normalizes by the sprite's global max
 *     luminance; a per-pixel shader cannot know it, so the model
 *     carries the measured constant (TREATMENT.warmLumMax = 0.740,
 *     measured post-resize on the reference sprite — the value the
 *     offline wrap actually divided by at both zone scales).
 *   - The rim's 1.1px blur is a 3-tap average of the rim field;
 *     the feather/soften use truncated gaussian kernels (weights
 *     from the true sigma, tails < 0.05 dropped).
 *   - Sprite coords: the reference scripts crop to the alpha bbox;
 *     for idle-breathing that bbox is the full frame width and
 *     y 38..1280 of 1280, so frame UV is the sprite coord to
 *     within ~3% vertically.
 *
 * Pure param logic (paramsForZone / lerpParams / paramsAtDistance /
 * planGrade) has no DOM/GL dependencies — helpers execute this
 * exact module headlessly. createRenderer is browser-only.
 */
(function (global) {
  /* ---------------- pure parameter logic ---------------- */

  // Shared stack constants + the zone's wrap aim, merged flat.
  function paramsForZone(model, zoneId) {
    const z = model.ZONES[zoneId];
    if (!z || !z.treatment) return null;
    return { ...model.TREATMENT, ...z.treatment };
  }

  const LERP_KEYS = ['warmBase', 'warmX', 'warmY', 'coolA', 'coolB'];
  function lerpParams(a, b, t) {
    const out = { ...a };
    const k = Math.max(0, Math.min(1, t));
    for (const key of LERP_KEYS) out[key] = a[key] + (b[key] - a[key]) * k;
    out.rimSide = k < 0.5 ? a.rimSide : b.rimSide;
    return out;
  }

  /* Wrap aim along the walk: t is the fraction of the path
   * distance between the bed and kitchenette stand points, so the
   * aim IS the bed params at the bed anchor, the kitchenette
   * params at the kitchenette anchor, and a smooth blend between
   * (the stage feeds this per walk frame — no pops at arrival). */
  function paramsAtDistance(model, distance) {
    const bed = paramsForZone(model, 'bed');
    const kit = paramsForZone(model, 'kitchenette');
    const a = model.zoneDistance('bed');
    const b = model.zoneDistance('kitchenette');
    if (!bed || !kit || !a || !b || a.distance === b.distance) return bed;
    const t = (distance - a.distance) / (b.distance - a.distance);
    return lerpParams(bed, kit, t);
  }

  /* Degradation plan: WebGL present -> the real grade; absent ->
   * the stage keeps the M1 CSS-filter approximation and logs the
   * degradation (render-health registry, key 'stage-grade'). */
  function planGrade(webglAvailable) {
    return webglAvailable
      ? { mode: 'webgl', reason: null }
      : { mode: 'css', reason: 'webgl-unavailable' };
  }

  /* ---------------- shaders ---------------- */

  const VERT = `
    attribute vec2 aPos; attribute vec2 aUv; varying vec2 vUv;
    void main(){ vUv = aUv; gl_Position = vec4(aPos, 0.0, 1.0); }
  `;

  const FRAG_GRADE = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uTex;
    uniform vec2 uTexel;
    uniform vec3 uGains; uniform vec3 uWash; uniform float uWashAmt;
    uniform float uProofSat; uniform float uMatteT;
    uniform float uLumGain; uniform float uHiRoll; uniform float uShoulder;
    uniform float uSatF; uniform vec3 uTint; uniform float uTintAmt; uniform float uTintFade;
    uniform vec3 uWarmColor; uniform float uWarmMax; uniform float uWarmLumMax;
    uniform float uWarmBase; uniform float uWarmX; uniform float uWarmY;
    uniform vec3 uCoolDim; uniform float uCoolAmt; uniform float uCoolA; uniform float uCoolB;
    uniform vec3 uRimColor; uniform float uRimAmt; uniform float uRimSide;
    uniform float uFloorStrength; uniform float uFloorLo; uniform float uFloorHi;
    uniform vec3 uFloorRadii;
    uniform float uDilateStrength;

    float lum(vec3 c){ return dot(c, vec3(0.299, 0.587, 0.114)); }
    float tightA(float a){ return clamp((a - uMatteT) / (1.0 - uMatteT), 0.0, 1.0); }
    float tightAt(vec2 uv){ return tightA(texture2D(uTex, uv).a); }
    // Radius-2 micro-dilation of the tightened alpha: max over
    // the full 5x5 neighborhood (8 taps at 1 texel, 16 at 2).
    float dilateA(vec2 uv){
      float m = 0.0;
      for (int i = -2; i <= 2; i++) {
        for (int j = -2; j <= 2; j++) {
          if (i == 0 && j == 0) continue;
          m = max(m, tightAt(uv + vec2(float(i) * uTexel.x, float(j) * uTexel.y)));
        }
      }
      return m;
    }
    float ringAvg(vec2 uv, float r){
      vec2 t = uTexel * r;
      float s = 0.0;
      s += tightAt(uv + vec2(t.x, 0.0));
      s += tightAt(uv + vec2(-t.x, 0.0));
      s += tightAt(uv + vec2(0.0, t.y));
      s += tightAt(uv + vec2(0.0, -t.y));
      s += tightAt(uv + vec2(t.x, t.y) * 0.7071);
      s += tightAt(uv + vec2(t.x, -t.y) * 0.7071);
      s += tightAt(uv + vec2(-t.x, t.y) * 0.7071);
      s += tightAt(uv + vec2(-t.x, -t.y) * 0.7071);
      return s / 8.0;
    }
    // How opaque her surroundings are, near-to-far (0.5/0.3/0.2).
    float neighAlpha(vec2 uv){
      return ringAvg(uv, uFloorRadii.x) * 0.5
           + ringAvg(uv, uFloorRadii.y) * 0.3
           + ringAvg(uv, uFloorRadii.z) * 0.2;
    }
    float rimAt(vec2 uv){
      float aC = tightA(texture2D(uTex, uv).a);
      float aN = tightA(texture2D(uTex, uv - vec2(uTexel.x * uRimSide, 0.0)).a);
      float g = clamp(aC - aN, 0.0, 1.0);
      return g * step(0.03, aC) * step(aC, 0.985);
    }
    void main(){
      vec4 src = texture2D(uTex, vUv);
      float a1 = tightA(src.a);
      // step 1b: interior alpha floor (6.4.1 Defect 4), two parts.
      // (i) Micro-dilation: the shipped clips' weakness lives in
      // thin structures — loc strands, laces, shoe detail — whose
      // keyed alpha is porous (measured: idle-breathing interior
      // 14.8% of pixels < 200 alpha, walk 16.9%). Blending the
      // tightened alpha toward its radius-2 max lets a strand
      // pixel inherit the strongest nearby alpha and read solid.
      // Gaps wider than the kernel stay open (verified offline:
      // enclosed-gap cores stay at alpha ~0), and the silhouette
      // only grows by the kernel radius before the finish pass
      // re-feathers it.
      float dil = dilateA(vUv);
      a1 = mix(a1, max(a1, dil), uDilateStrength);
      // (ii) Hole fill: where the surrounding alpha is near-opaque
      // this pixel is deep interior, so a weak key there is a
      // hole, not an edge: raise it toward the neighborhood
      // value. Near real edges the neighborhood is mixed, the
      // smoothstep stays ~0, and the finish pass's edge melt
      // sees the original soft edge.
      float aN = neighAlpha(vUv);
      float interior = smoothstep(uFloorLo, uFloorHi, aN);
      a1 = mix(a1, max(a1, aN), interior * uFloorStrength);
      // proof grade (composite.py): gains, wash, saturation
      vec3 rgb = src.rgb * uGains;
      rgb = mix(rgb, uWash, uWashAmt);
      float l0 = lum(rgb);
      rgb = l0 + (rgb - l0) * uProofSat;
      // step 1: value integration
      float l = lum(rgb);
      float nl = l * uLumGain;
      float over = clamp((nl - uHiRoll) / (1.0 - uHiRoll), 0.0, 1.0);
      if (nl > uHiRoll) nl = uHiRoll + (nl - uHiRoll) * (1.0 - uShoulder * over);
      if (l > 0.002) rgb *= nl / l;
      float l2 = lum(rgb);
      rgb = l2 + (rgb - l2) * uSatF;
      float l3 = lum(rgb);
      float wsh = pow(clamp(1.0 - l3 / uTintFade, 0.0, 1.0), 1.5) * uTintAmt;
      rgb = mix(rgb, uTint, wsh);
      // step 2: light wrap (sprite coords: nx right, ny down)
      float nx = vUv.x; float ny = 1.0 - vUv.y;
      float lumN = lum(rgb);
      float mid = clamp(1.0 - abs(lumN - 0.45) / 0.55, 0.0, 1.0);
      float wWarm = clamp(uWarmBase - (nx * uWarmX + ny * uWarmY), 0.0, 1.0);
      float wa = uWarmMax * wWarm * mid * a1;
      rgb = rgb * (1.0 - wa) + uWarmColor * wa * (0.35 + 0.65 * lumN / uWarmLumMax);
      float wCool = clamp(uCoolA * nx + uCoolB, 0.0, 1.0);
      float s = wCool * uCoolAmt;
      rgb *= (1.0 - s) + uCoolDim * s;
      // cool rim on the rimSide silhouette (3-tap blur of the rim field)
      float rim = (rimAt(vUv - vec2(uTexel.x, 0.0)) + 2.0 * rimAt(vUv)
                 + rimAt(vUv + vec2(uTexel.x, 0.0))) / 4.0;
      float ra = rim * uRimAmt;
      rgb = rgb * (1.0 - ra) + max(rgb, uRimColor * 0.85) * ra;
      gl_FragColor = vec4(rgb, a1);
    }
  `;

  const FRAG_FINISH = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uTexA;
    uniform sampler2D uTexB;
    uniform float uHasB;
    uniform float uMix;
    uniform vec2 uTexel;
    uniform float uSoftenMix; uniform float uEdgeBlend;
    uniform float uBandLo; uniform float uBandHi;

    float kwAt(int i){
      if (i == 0 || i == 4) return 0.022;
      if (i == 1 || i == 3) return 0.2285;
      return 0.499;
    }
    vec4 finish(sampler2D tex){
      vec4 c = texture2D(tex, vUv);
      // step 5a softening: 3x3 gaussian, sigma 0.55 (w1 = 0.191)
      float w0 = 0.7236; float w1 = 0.1382;
      vec3 blur = c.rgb * (w0 * w0);
      blur += texture2D(tex, vUv + vec2( uTexel.x, 0.0)).rgb * (w0 * w1);
      blur += texture2D(tex, vUv + vec2(-uTexel.x, 0.0)).rgb * (w0 * w1);
      blur += texture2D(tex, vUv + vec2(0.0,  uTexel.y)).rgb * (w0 * w1);
      blur += texture2D(tex, vUv + vec2(0.0, -uTexel.y)).rgb * (w0 * w1);
      blur += texture2D(tex, vUv + vec2( uTexel.x,  uTexel.y)).rgb * (w1 * w1);
      blur += texture2D(tex, vUv + vec2( uTexel.x, -uTexel.y)).rgb * (w1 * w1);
      blur += texture2D(tex, vUv + vec2(-uTexel.x,  uTexel.y)).rgb * (w1 * w1);
      blur += texture2D(tex, vUv + vec2(-uTexel.x, -uTexel.y)).rgb * (w1 * w1);
      vec3 rgb = mix(c.rgb, blur, uSoftenMix);
      // step 3 edge melt: feather alpha, 5x5 gaussian sigma 0.8
      // (1D weights 0.499 / 0.2285 / 0.022, separable outer product)
      float a = 0.0;
      for (int i = 0; i < 5; i++) {
        for (int j = 0; j < 5; j++) {
          vec2 off = vec2(float(i - 2) * uTexel.x, float(j - 2) * uTexel.y);
          a += texture2D(tex, vUv + off).a * kwAt(i) * kwAt(j);
        }
      }
      // band fade toward the backdrop == alpha reduction (see header)
      float k = (a > uBandLo && a < uBandHi) ? (1.0 - a) * uEdgeBlend : 0.0;
      return vec4(rgb, a * (1.0 - k));
    }
    void main(){
      vec4 outA = finish(uTexA);
      if (uHasB > 0.5) {
        vec4 outB = finish(uTexB);
        gl_FragColor = mix(outA, outB, uMix);
      } else {
        gl_FragColor = outA;
      }
    }
  `;

  /* ---------------- WebGL renderer (browser-only) ---------------- */

  function compile(gl, type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error('shader compile: ' + gl.getShaderInfoLog(sh));
    }
    return sh;
  }
  function program(gl, fragSrc) {
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fragSrc));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error('program link: ' + gl.getProgramInfoLog(p));
    }
    return p;
  }

  function createRenderer(canvas, opts) {
    const log = (opts && opts.log) || (() => {});
    let gl;
    try {
      gl = canvas.getContext('webgl', {
        alpha: true, premultipliedAlpha: false, antialias: false,
        preserveDrawingBuffer: false, depth: false, stencil: false,
      }) || canvas.getContext('experimental-webgl', {
        alpha: true, premultipliedAlpha: false, antialias: false,
        preserveDrawingBuffer: false, depth: false, stencil: false,
      });
    } catch (err) { log('[aquarium-grade] context threw: ' + err); return null; }
    if (!gl) return null;

    let progGrade; let progFinish;
    try {
      progGrade = program(gl, FRAG_GRADE);
      progFinish = program(gl, FRAG_FINISH);
    } catch (err) { log('[aquarium-grade] ' + err); return null; }

    // Fullscreen quad shared by both passes.
    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -1, -1, 0, 0,   1, -1, 1, 0,   -1, 1, 0, 1,   1, 1, 1, 1,
    ]), gl.STATIC_DRAW);
    function bindQuad(prog) {
      const pos = gl.getAttribLocation(prog, 'aPos');
      const uv = gl.getAttribLocation(prog, 'aUv');
      gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      gl.enableVertexAttribArray(pos);
      gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 16, 0);
      gl.enableVertexAttribArray(uv);
      gl.vertexAttribPointer(uv, 2, gl.FLOAT, false, 16, 8);
    }

    function makeTex() {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      return t;
    }
    function makeFbo(w, h) {
      const tex = makeTex();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return { fbo, tex };
    }

    const srcTex = [makeTex(), makeTex()];
    let targets = null; // [fboA, fboB] sized to the drawing buffer
    function resize() {
      const w = canvas.width; const h = canvas.height;
      if (!w || !h) return;
      if (targets && targets.w === w && targets.h === h) return;
      if (targets) {
        for (const t of targets.list) { gl.deleteFramebuffer(t.fbo); gl.deleteTexture(t.tex); }
      }
      targets = { w, h, list: [makeFbo(w, h), makeFbo(w, h)] };
    }

    const state = {
      sources: [null, null], // [primaryVideo, crossfadeVideo|null]
      mix: 0,                 // 0 = primary only
      mixAnim: null,          // { from, to, start, dur }
      params: null,
      running: false,
      lastUpload: [0, 0],     // video.currentTime at last upload, per source
      uploaded: [false, false], // per-slot: a frame reached the texture
    };

    function setParams(p) { state.params = p; }
    function currentParams() { return state.params; }
    function setSource(video) {
      state.sources = [video, null];
      state.mix = 0; state.mixAnim = null;
      state.lastUpload = [0, 0];
      state.uploaded = [false, false];
    }
    function crossfadeTo(video, durMs) {
      if (!state.sources[0] || state.sources[0] === video) { setSource(video); return; }
      state.sources = [state.sources[0], video];
      state.mixAnim = { from: state.mix, to: 1, start: performance.now(), dur: Math.max(1, durMs || 450) };
      state.lastUpload[1] = 0;
      state.uploaded[1] = false;
    }

    function upload(idx) {
      const v = state.sources[idx];
      if (!v || v.readyState < 2 || !v.videoWidth) return false;
      gl.bindTexture(gl.TEXTURE_2D, srcTex[idx]);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v); }
      catch (err) { return false; }
      state.lastUpload[idx] = v.currentTime;
      state.uploaded[idx] = true;
      return true;
    }

    function gradePass(idx, target) {
      const p = state.params; if (!p) return;
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.viewport(0, 0, targets.w, targets.h);
      gl.useProgram(progGrade);
      bindQuad(progGrade);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, srcTex[idx]);
      const u = (n) => gl.getUniformLocation(progGrade, n);
      gl.uniform1i(u('uTex'), 0);
      const v = state.sources[idx];
      gl.uniform2f(u('uTexel'), 1 / (v.videoWidth || 720), 1 / (v.videoHeight || 1280));
      gl.uniform3f(u('uGains'), ...p.proofGains);
      gl.uniform3f(u('uWash'), ...p.proofWash);
      gl.uniform1f(u('uWashAmt'), p.proofWashAmt);
      gl.uniform1f(u('uProofSat'), p.proofSat);
      gl.uniform1f(u('uMatteT'), p.matteT);
      gl.uniform1f(u('uLumGain'), p.lumGain);
      gl.uniform1f(u('uHiRoll'), p.hiRoll);
      gl.uniform1f(u('uShoulder'), p.shoulder);
      gl.uniform1f(u('uSatF'), p.satFactor);
      gl.uniform3f(u('uTint'), ...p.shadowTint);
      gl.uniform1f(u('uTintAmt'), p.shadowTintAmt);
      gl.uniform1f(u('uTintFade'), p.shadowTintFade);
      gl.uniform3f(u('uWarmColor'), ...p.warmColor);
      gl.uniform1f(u('uWarmMax'), p.warmMax);
      gl.uniform1f(u('uWarmLumMax'), p.warmLumMax);
      gl.uniform1f(u('uWarmBase'), p.warmBase);
      gl.uniform1f(u('uWarmX'), p.warmX);
      gl.uniform1f(u('uWarmY'), p.warmY);
      gl.uniform3f(u('uCoolDim'), ...p.coolDim);
      gl.uniform1f(u('uCoolAmt'), p.coolDimAmt);
      gl.uniform1f(u('uCoolA'), p.coolA);
      gl.uniform1f(u('uCoolB'), p.coolB);
      gl.uniform3f(u('uRimColor'), ...p.rimColor);
      gl.uniform1f(u('uRimAmt'), p.rimAmt);
      gl.uniform1f(u('uRimSide'), p.rimSide);
      gl.uniform1f(u('uDilateStrength'), p.dilateStrength);
      gl.uniform1f(u('uFloorStrength'), p.floorStrength);
      gl.uniform1f(u('uFloorLo'), p.floorLo);
      gl.uniform1f(u('uFloorHi'), p.floorHi);
      gl.uniform3f(u('uFloorRadii'), ...p.floorRadii);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    function finishPass() {
      const p = state.params; if (!p) return;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, targets.w, targets.h);
      gl.useProgram(progFinish);
      bindQuad(progFinish);
      const u = (n) => gl.getUniformLocation(progFinish, n);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, targets.list[0].tex);
      gl.uniform1i(u('uTexA'), 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, targets.list[1].tex);
      gl.uniform1i(u('uTexB'), 1);
      gl.uniform1f(u('uHasB'), state.sources[1] ? 1 : 0);
      gl.uniform1f(u('uMix'), state.mix);
      gl.uniform2f(u('uTexel'), 1 / targets.w, 1 / targets.h);
      gl.uniform1f(u('uSoftenMix'), p.softenMix);
      gl.uniform1f(u('uEdgeBlend'), p.edgeBlend);
      gl.uniform1f(u('uBandLo'), p.edgeBandLo);
      gl.uniform1f(u('uBandHi'), p.edgeBandHi);
      gl.activeTexture(gl.TEXTURE0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    function render(now) {
      if (!state.params || !state.sources[0]) return false;
      resize();
      if (!targets) return false;
      const upA = upload(0);
      const upB = state.sources[1] ? upload(1) : false;
      if (state.mixAnim && state.uploaded[1]) {
        // Crossfade gate (6.4.1): the mix may only advance once
        // the incoming clip has actually produced a frame into
        // its texture. Advancing (or worse, completing the swap)
        // on a slow-decoding clip mixed toward — then promoted —
        // a blank texture, and the character vanished until the
        // clip's first frame landed. Holding at `from` keeps the
        // outgoing clip on screen meanwhile; the swap below only
        // ever promotes an uploaded texture.
        const t = Math.min(1, (now - state.mixAnim.start) / state.mixAnim.dur);
        state.mix = state.mixAnim.from + (state.mixAnim.to - state.mixAnim.from) * t;
        if (t >= 1) {
          state.sources = [state.sources[1], null];
          state.mix = 0; state.mixAnim = null;
          state.lastUpload = [state.lastUpload[1], 0];
          state.uploaded = [true, false];
          const tmp = srcTex[0]; srcTex[0] = srcTex[1]; srcTex[1] = tmp;
          const tf = targets.list[0]; targets.list[0] = targets.list[1]; targets.list[1] = tf;
        }
      }
      if (!upA && !upB && state.renderedOnce) {
        // No fresh frame (paused video): the last render still
        // stands unless params changed — re-render cheaply anyway
        // so param changes (zone walk lerp) stay live.
      }
      gradePass(0, targets.list[0]);
      if (state.sources[1]) gradePass(1, targets.list[1]);
      finishPass();
      state.renderedOnce = true;
      return true;
    }

    let rafId = null;
    function loop(now) {
      if (!state.running) return;
      render(now);
      rafId = requestAnimationFrame(loop);
    }
    function start() {
      if (state.running) return;
      state.running = true;
      rafId = requestAnimationFrame(loop);
    }
    function stop() {
      state.running = false;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = null;
    }

    /* Render one frame synchronously and read the graded layer
     * back: mean luminance over solid pixels (alpha > 0.5, the
     * tightened-alpha > 128 mask of the offline metrics), plus the
     * solid silhouette's vertical extent (orientation proof). */
    function sampleLuminance() {
      if (!render(performance.now())) return null;
      const w = targets.w; const h = targets.h;
      const px = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      let sum = 0; let count = 0;
      let topRow = -1; let bottomRow = -1; // in GL coords (row 0 = bottom)
      for (let y = 0; y < h; y++) {
        let rowSolid = false;
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          if (px[i + 3] > 128) {
            sum += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
            count += 1; rowSolid = true;
          }
        }
        if (rowSolid) { if (bottomRow < 0) bottomRow = y; topRow = y; }
      }
      if (!count) return null;
      return {
        meanLuminance: sum / count,
        solidPixels: count,
        bufferWidth: w, bufferHeight: h,
        // fractions measured from the IMAGE TOP (GL rows flipped)
        solidTopFrac: topRow >= 0 ? 1 - (topRow + 1) / h : null,
        solidBottomFrac: bottomRow >= 0 ? 1 - bottomRow / h : null,
      };
    }

    return {
      gl, setParams, currentParams, setSource, crossfadeTo,
      start, stop, resize, render, sampleLuminance,
      isRunning: () => state.running,
    };
  }

  const api = {
    paramsForZone, lerpParams, paramsAtDistance, planGrade, createRenderer,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.AquariumGrade = api;
})(typeof window !== 'undefined' ? window : globalThis);
