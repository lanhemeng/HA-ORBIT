/**
 * HA Orbit card - 3D Earth with live satellite orbits.
 *
 * Renders a sun-lit, day/night textured globe (WebGL ray casting, textures
 * provided by the integration), plus a 2D overlay with orbit trails,
 * direction photons, satellite markers and device_tracker pins.
 *
 * https://github.com/limengdi/ha-orbit
 */

(function () {
  "use strict";

  const CARD_TYPE = "ha-orbit-card";
  const VERSION = "1.1.7";
  const TEXTURE_BASE = "/ha_orbit/textures";
  const COUNTRIES_URL = "/ha_orbit/geo/countries.json";
  const FOV = (26 * Math.PI) / 180;
  const FOV_TAN = Math.tan(FOV / 2);
  const DEG = 180 / Math.PI;
  const EARTH_RADIUS_KM = 6378.137;
  const BORDER_RADIUS = 1.0035;
  /** Camera elevation used whenever the view is free (pole slightly tilted). */
  const FREE_PITCH = 0.28;

  const DEFAULTS = {
    title: "ORBIT",
    height: 460,
    lock: "",
    satellites: [],
    auto_rotate: true,
    night_lights: true,
    show_past: true,
    show_future: true,
    show_trackers: true,
    show_countries: true,
  };

  // ------------------------------------------------------------------ //
  // Math helpers
  // ------------------------------------------------------------------ //
  function clamp(value, low, high) {
    return value < low ? low : value > high ? high : value;
  }

  /**
   * R = Rx(pitch) * Ry(yaw), returned flat row-major.
   *
   * The yaw is applied first (spin about the Earth's axis) and the pitch last,
   * in the camera frame. Drag deltas therefore map onto the current view:
   * horizontal drags turn the globe about the screen's vertical axis and
   * vertical drags tilt it about the screen's horizontal axis, so the equator
   * stays horizontal and the globe never rolls.
   *
   * The same array can be uploaded to WebGL with transpose=false: GL then
   * reads it as R^T, which is what the earth shader wants (world -> model).
   */
  function rotMatrix(yaw, pitch) {
    return matMul(rotXMatrix(pitch), rotYMatrix(yaw));
  }

  function mulR(R, v) {
    return [
      R[0] * v[0] + R[1] * v[1] + R[2] * v[2],
      R[3] * v[0] + R[4] * v[1] + R[5] * v[2],
      R[6] * v[0] + R[7] * v[1] + R[8] * v[2],
    ];
  }

  /** Rotation about the model Y axis (the Earth's own axis). */
  function rotYMatrix(angle) {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    return new Float32Array([c, 0, s, 0, 1, 0, -s, 0, c]);
  }

  /** Rotation about the model X axis (the screen's horizontal axis). */
  function rotXMatrix(angle) {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    return new Float32Array([1, 0, 0, 0, c, -s, 0, s, c]);
  }

  /** Row-major 3x3 multiply. */
  function matMul(A, B) {
    const out = new Float32Array(9);
    for (let row = 0; row < 3; row += 1) {
      for (let col = 0; col < 3; col += 1) {
        out[row * 3 + col] =
          A[row * 3] * B[col] +
          A[row * 3 + 1] * B[3 + col] +
          A[row * 3 + 2] * B[6 + col];
      }
    }
    return out;
  }

  function norm3(v) {
    const length = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / length, v[1] / length, v[2] / length];
  }

  function hexRgb(hex) {
    const value = String(hex || "#59d2ff").replace("#", "");
    const full = value.length === 3 ? value.split("").map((c) => c + c).join("") : value;
    const int = parseInt(full, 16);
    if (Number.isNaN(int)) return [90, 209, 255];
    return [(int >> 16) & 255, (int >> 8) & 255, int & 255];
  }

  /** Segment camera(0,0,d) -> p hits the unit sphere before p? */
  function occluded(x, y, z, d) {
    const ax = x;
    const ay = y;
    const az = z - d;
    const a = ax * ax + ay * ay + az * az;
    if (a < 1e-9) return false;
    const b = 2 * d * az;
    const c = d * d - 1;
    const disc = b * b - 4 * a * c;
    if (disc <= 0) return false;
    const t = (-b - Math.sqrt(disc)) / (2 * a);
    return t > 0.0002 && t < 0.9998;
  }

  function project(world, d, width, height) {
    const zc = d - world[2];
    if (zc <= 0.02) return null;
    const nx = world[0] / zc / (FOV_TAN * (width / height));
    const ny = world[1] / zc / FOV_TAN;
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) return null;
    return [(nx * 0.5 + 0.5) * width, (0.5 - ny * 0.5) * height];
  }

  function approachAngle(current, target, factor) {
    let delta = ((target - current + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
    return current + delta * Math.min(1, factor);
  }

  function lerpPoint(arr, index, N) {
    const i0 = clamp(Math.floor(index), 0, N - 1);
    const i1 = Math.min(i0 + 1, N - 1);
    const u = index - i0;
    const o0 = i0 * 4;
    const o1 = i1 * 4;
    const x0 = arr[o0 + 1];
    const y0 = arr[o0 + 2];
    const z0 = arr[o0 + 3];
    const x1 = arr[o1 + 1];
    const y1 = arr[o1 + 2];
    const z1 = arr[o1 + 3];
    if (!Number.isFinite(x0) || !Number.isFinite(x1)) return null;
    return [x0 + (x1 - x0) * u, y0 + (y1 - y0) * u, z0 + (z1 - z0) * u];
  }

  /** Position on the sampled orbit for t in [-period, period]. */
  function posAt(sat, t) {
    const N = sat.N;
    const period = sat.period;
    if (t < 0) {
      const index = (t + period) / sat.dt;
      return lerpPoint(sat.past, clamp(index, 0, N - 1), N);
    }
    return lerpPoint(sat.future, clamp(t / sat.dt, 0, N - 1), N);
  }

  function toTrackArray(values) {
    const output = new Float32Array(values.length);
    for (let i = 0; i < values.length; i += 1) {
      const value = values[i];
      output[i] = typeof value === "number" && Number.isFinite(value) ? value : NaN;
    }
    return output;
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[ch]));
  }

  function coordLabel(lat, lon) {
    const latText = `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? "N" : "S"}`;
    const lonText = `${Math.abs(lon).toFixed(1)}°${lon >= 0 ? "E" : "W"}`;
    return `${latText} ${lonText}`;
  }

  // ------------------------------------------------------------------ //
  // WebGL earth renderer
  // ------------------------------------------------------------------ //
  const VS_QUAD = `
attribute vec2 aPos;
varying vec2 vUV;
void main(){ vUV = aPos*0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`;

  const FS_EARTH = `
precision highp float;
varying vec2 vUV;

uniform sampler2D uDay, uNight, uOcean, uBloom, uStarMap;
uniform mat3  uRotInv;
uniform mat3  uStarInv;
uniform vec3  uSun;
uniform vec3  uCam;
uniform vec2  uRes;
uniform float uTime, uOff, uOffY;
uniform float uLights, uAtmo, uSpec, uStars, uStarReady;

const float PI = 3.14159265359;

vec3 stars(vec3 d){
  vec3 col = vec3(0.0);
  for(int i=0;i<3;i++){
    float sc = 110.0 + 180.0*float(i);
    vec3 p = d*sc;
    vec3 id = floor(p);
    vec3 f  = fract(p) - 0.5;
    float h = fract(sin(dot(id, vec3(12.9898, 78.233, 45.164)))*43758.5453);
    float h2= fract(h*93.117);
    if(h > 0.9785){
      float r = length(f);
      float tw = 0.65 + 0.35*sin(uTime*2.2 + h2*62.0);
      float b = smoothstep(0.44, 0.0, r);
      vec3 c = mix(vec3(0.72,0.82,1.0), vec3(1.0,0.90,0.76), h2);
      col += c * b*b * tw * (0.55 + 0.85*h2) * (1.0 - 0.30*float(i));
    }
  }
  return col*0.9;
}

void main(){
  vec2 nd = vec2(vUV.x*2.0 - 1.0 + uOff, vUV.y*2.0 - 1.0 - uOffY);
  float fov = 26.0 * PI/180.0;
  float tx  = tan(fov*0.5);
  vec3  rd  = normalize(vec3(nd.x*uRes.x/uRes.y*tx, nd.y*tx, -1.0));
  vec3  ro  = uCam;

  float b   = 2.0*dot(rd, ro);
  float c   = dot(ro,ro) - 1.0;
  float disc= b*b - 4.0*c;

  if(disc <= 0.0){
    /* The sky shares the Earth's rotation matrix, so the starfield turns
       together with the globe both while dragging and while it free-spins. */
    vec3 dir = normalize(uStarInv * rd);
    vec3 sc  = vec3(0.0);
    if(uStars > 0.5){
      if(uStarReady > 0.5){
        float slat = asin(clamp(dir.y, -1.0, 1.0));
        float slon = atan(-dir.z, dir.x);
        vec2  suv  = vec2(slon/(2.0*PI) + 0.5, 0.5 - slat/PI);
        sc = texture2D(uStarMap, suv).rgb;
        sc = pow(sc, vec3(1.16)) * 1.45;
        sc += stars(dir) * 0.28;
      }else{
        sc = stars(dir);
      }
    }
    gl_FragColor = vec4(sc, 1.0);
    return;
  }

  float t  = (-b - sqrt(disc))*0.5;
  vec3  P  = ro + rd*t;
  vec3  N  = normalize(P);
  vec3  V  = -rd;
  vec3  M  = uRotInv * N;

  float lat = asin(clamp(M.y, -1.0, 1.0));
  float lon = atan(-M.z, M.x);
  vec2  uv  = vec2(lon/(2.0*PI) + 0.5, 0.5 - lat/PI);

  /* sun shading */
  float sd  = dot(N, uSun);
  float ndl = max(sd, 0.0);
  float lit = smoothstep(-0.10, 0.015, sd) * pow(ndl, 0.82);
  float nSide = 1.0 - smoothstep(-0.13, 0.02, sd);
  float term  = exp(-pow(sd/0.10, 2.0));

  /* day side */
  vec3  dayC = texture2D(uDay, uv).rgb;
  vec3  col  = dayC * (0.022 + 1.14*lit);

  col += dayC * vec3(1.20, 0.62, 0.34) * term * 0.16 * (1.0 - nSide*0.55);
  col *= mix(0.80, 1.0, smoothstep(0.0, 0.72, dot(N, V)));

  /* night city lights */
  vec2  tex = vec2(1.0/2048.0, 1.0/1024.0);
  vec3  n0  = texture2D(uNight, uv).rgb;
  vec3  nb  = texture2D(uNight, uv + tex*vec2( 2.6, 0.0)).rgb
            + texture2D(uNight, uv + tex*vec2(-2.6, 0.0)).rgb
            + texture2D(uNight, uv + tex*vec2( 0.0, 2.6)).rgb
            + texture2D(uNight, uv + tex*vec2( 0.0,-2.6)).rgb;
  nb *= 0.25;
  float lum = dot(n0, vec3(0.34, 0.50, 0.16));
  vec3  gl  = (n0*1.05 + nb*1.35) * smoothstep(0.02, 0.30, lum);
  col += gl * nSide * uLights * 2.05;
  col += texture2D(uBloom, uv).rgb * nSide * uLights * 0.55;
  col += dayC * nSide * 0.070;

  /* ocean specular */
  float ocean = texture2D(uOcean, uv).r;
  vec3  Hv = normalize(uSun + V);
  float oh = max(dot(N, Hv), 0.0);
  float sp = pow(oh, 330.0) * pow(ocean, 1.4) * lit * smoothstep(0.03, 0.34, sd)
            * pow(max(dot(N, V), 0.0), 2.2);
  col += vec3(1.0, 0.96, 0.88) * sp * uSpec * 0.45;

  /* inner atmosphere */
  float fres = pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 3.2);
  col += vec3(0.34, 0.58, 1.00) * fres * (0.10 + 0.70*lit) * uAtmo;

  col = col / (1.0 + col*0.075);
  gl_FragColor = vec4(col, 1.0);
}`;

  const FS_GLOW = `
precision highp float;
varying vec2 vUV;
uniform vec2  uRes;
uniform vec3  uSun;
uniform float uR, uOff, uOffY, uAtmo;

void main(){
  vec2 p = vec2((vUV.x*2.0 - 1.0 + uOff)*uRes.x*0.5, (vUV.y*2.0 - 1.0 - uOffY)*uRes.y*0.5);
  float d = length(p)/max(uR, 1.0);
  if(d > 1.62) discard;

  vec3  nrm;
  float rim = 0.0, halo = 0.0;
  if(d <= 1.0){
    nrm  = vec3(p/uR, sqrt(max(0.0, 1.0 - d*d)));
    rim  = pow(clamp((d - 0.84)/0.16, 0.0, 1.0), 2.4);
  }else{
    nrm  = vec3(normalize(p/uR), 0.0);
    halo = pow(1.0 - clamp((d - 1.0)/0.34, 0.0, 1.0), 2.4);
  }
  float sd  = dot(nrm, uSun);
  float lit = smoothstep(-0.34, 0.30, sd);
  vec3  c   = mix(vec3(0.10, 0.24, 0.62), vec3(0.46, 0.72, 1.00), lit);
  float a   = rim*0.10 + halo*0.30;
  gl_FragColor = vec4(c * a * (0.12 + 0.95*lit) * uAtmo, 1.0);
}`;

  function compile(gl, type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error("shader: " + gl.getShaderInfoLog(shader));
    }
    return shader;
  }

  function buildProgram(gl, fragment) {
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VS_QUAD));
    gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, fragment));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error("link: " + gl.getProgramInfoLog(program));
    }
    return program;
  }

  function makeTexture(gl, source, flag) {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
      new Uint8Array([0, 0, 0, 255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    const image = new Image();
    image.onload = function () {
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      const aniso = gl.getExtension("EXT_texture_filter_anisotropic")
        || gl.getExtension("WEBKIT_EXT_texture_filter_anisotropic");
      if (aniso) {
        gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT,
          Math.min(8, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
      }
      if (flag) flag.ready = true;
    };
    image.src = source;
    return texture;
  }

  function createRenderer(canvas) {
    const gl = canvas.getContext("webgl", {
      antialias: true,
      alpha: false,
      depth: true,
      premultipliedAlpha: false,
    });
    if (!gl) return null;

    const pEarth = buildProgram(gl, FS_EARTH);
    const pGlow = buildProgram(gl, FS_GLOW);

    const U = {
      earth: {
        day: gl.getUniformLocation(pEarth, "uDay"),
        night: gl.getUniformLocation(pEarth, "uNight"),
        ocean: gl.getUniformLocation(pEarth, "uOcean"),
        bloom: gl.getUniformLocation(pEarth, "uBloom"),
        rot: gl.getUniformLocation(pEarth, "uRotInv"),
        starInv: gl.getUniformLocation(pEarth, "uStarInv"),
        sun: gl.getUniformLocation(pEarth, "uSun"),
        cam: gl.getUniformLocation(pEarth, "uCam"),
        res: gl.getUniformLocation(pEarth, "uRes"),
        time: gl.getUniformLocation(pEarth, "uTime"),
        off: gl.getUniformLocation(pEarth, "uOff"),
        offY: gl.getUniformLocation(pEarth, "uOffY"),
        lights: gl.getUniformLocation(pEarth, "uLights"),
        atmo: gl.getUniformLocation(pEarth, "uAtmo"),
        spec: gl.getUniformLocation(pEarth, "uSpec"),
        stars: gl.getUniformLocation(pEarth, "uStars"),
        starMap: gl.getUniformLocation(pEarth, "uStarMap"),
        starReady: gl.getUniformLocation(pEarth, "uStarReady"),
      },
      glow: {
        res: gl.getUniformLocation(pGlow, "uRes"),
        sun: gl.getUniformLocation(pGlow, "uSun"),
        r: gl.getUniformLocation(pGlow, "uR"),
        off: gl.getUniformLocation(pGlow, "uOff"),
        offY: gl.getUniformLocation(pGlow, "uOffY"),
        atmo: gl.getUniformLocation(pGlow, "uAtmo"),
      },
    };

    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    const starState = { ready: false };
    const textures = {
      day: makeTexture(gl, TEXTURE_BASE + "/day.jpg"),
      night: makeTexture(gl, TEXTURE_BASE + "/night.jpg"),
      ocean: makeTexture(gl, TEXTURE_BASE + "/ocean.png"),
      bloom: makeTexture(gl, TEXTURE_BASE + "/bloom.jpg"),
      stars: makeTexture(gl, TEXTURE_BASE + "/stars.jpg", starState),
    };

    gl.enable(gl.DEPTH_TEST);
    gl.clearColor(0.008, 0.012, 0.022, 1);

    let width = 1;
    let height = 1;

    function bindQuad(program) {
      const location = gl.getAttribLocation(program, "aPos");
      gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      if (location >= 0) {
        gl.enableVertexAttribArray(location);
        gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0);
      }
    }

    return {
      resize(nextWidth, nextHeight) {
        width = Math.max(1, Math.round(nextWidth));
        height = Math.max(1, Math.round(nextHeight));
        canvas.width = width;
        canvas.height = height;
        gl.viewport(0, 0, width, height);
      },
      render(state) {
        gl.viewport(0, 0, width, height);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

        gl.useProgram(pEarth);
        bindQuad(pEarth);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, textures.day);
        gl.uniform1i(U.earth.day, 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, textures.night);
        gl.uniform1i(U.earth.night, 1);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, textures.ocean);
        gl.uniform1i(U.earth.ocean, 2);
        gl.activeTexture(gl.TEXTURE3);
        gl.bindTexture(gl.TEXTURE_2D, textures.bloom);
        gl.uniform1i(U.earth.bloom, 3);
        gl.activeTexture(gl.TEXTURE4);
        gl.bindTexture(gl.TEXTURE_2D, textures.stars);
        gl.uniform1i(U.earth.starMap, 4);

        gl.uniformMatrix3fv(U.earth.rot, false, state.rot);
        gl.uniformMatrix3fv(U.earth.starInv, false, state.starRot || state.rot);
        gl.uniform3fv(U.earth.sun, state.sun);
        gl.uniform3f(U.earth.cam, 0, 0, state.dist);
        gl.uniform2f(U.earth.res, width, height);
        gl.uniform1f(U.earth.time, state.time);
        gl.uniform1f(U.earth.off, 0);
        gl.uniform1f(U.earth.offY, 0);
        gl.uniform1f(U.earth.lights, state.lights ?? 1);
        gl.uniform1f(U.earth.atmo, 1);
        gl.uniform1f(U.earth.spec, 1);
        gl.uniform1f(U.earth.stars, 1);
        gl.uniform1f(U.earth.starReady, starState.ready ? 1 : 0);

        gl.disable(gl.BLEND);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        const rNdc = Math.tan(Math.asin(Math.min(0.999, 1 / state.dist))) / FOV_TAN;
        const rPx = rNdc * (height * 0.5);

        gl.useProgram(pGlow);
        bindQuad(pGlow);
        gl.disable(gl.DEPTH_TEST);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE);
        gl.uniform2f(U.glow.res, width, height);
        gl.uniform3fv(U.glow.sun, state.sun);
        gl.uniform1f(U.glow.r, rPx);
        gl.uniform1f(U.glow.off, 0);
        gl.uniform1f(U.glow.offY, 0);
        gl.uniform1f(U.glow.atmo, 1);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.disable(gl.BLEND);
        gl.enable(gl.DEPTH_TEST);
      },
    };
  }

  // ------------------------------------------------------------------ //
  // Card
  // ------------------------------------------------------------------ //
  class HaOrbitCard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" });
      this._config = { ...DEFAULTS };
      this._sats = [];
      this._trackers = [];
      this._data = null;
      this._dataError = false;
      this._lock = null;
      this._lockTouched = false;
      this._zoom = 1;
      this._yaw = -1.95;
      this._pitch = FREE_PITCH;
      this._pitchTarget = null;
      this._spin = 0;
      this._yawVel = 0;
      this._pitchVel = 0;
      this._dist = 3;
      this._distTarget = 3;
      this._baseDist = 3;
      this._clock = 0;
      this._simT = 0;
      this._sunModel = [0.75, 0.2, -0.62];
      this._lastSuccess = 0;
      this._fetching = false;
      this._dragging = false;
      this._sprites = {};
      this._borders = null;
      this._countryLabels = [];
      this._countriesRequest = null;
      this._lockNadir = null;
      this._raf = 0;
      this._timer = 0;
      this._lastFrame = 0;
      this._chromeTimer = 0;
      this._lastChips = "";

      this._buildDom();
      this._bindPointer();
    }

    static getStubConfig() {
      return { title: "ORBIT", height: 460 };
    }

    getCardSize() {
      return Math.max(3, Math.ceil((this._config.height || 460) / 50));
    }

    setConfig(config) {
      if (!config) throw new Error("ha-orbit-card: 配置无效");
      const previousHeight = this._config.height;
      if (String(config.lock ?? "") !== String(this._config.lock ?? "")) {
        this._lockTouched = false;
      }
      this._config = { ...DEFAULTS, ...config };
      this._config.height = Math.max(220, Number(this._config.height) || 460);
      this._applyChrome();
      if (this._wrap) {
        this._wrap.style.setProperty("--orbit-h", `${this._config.height}px`);
      }
      if (this._renderer && previousHeight !== this._config.height) {
        window.requestAnimationFrame(() => this._resize());
      }
      if (this._data) {
        this._applySatFilter();
        if (!this._lockTouched) this._lock = this._resolveLock(this._config.lock);
        this._renderChips();
      }
    }

    set hass(hass) {
      this._hass = hass;
      this._maybeStart();
    }

    setDataProvider(provider) {
      this._dataProvider = provider;
    }

    connectedCallback() {
      this._maybeStart();
    }

    disconnectedCallback() {
      this._stopLoop();
    }

    // ---------------------------------------------------------------- //
    // DOM
    // ---------------------------------------------------------------- //
    _buildDom() {
      const style = document.createElement("style");
      style.textContent = `
:host { display:block; }
ha-card {
  display:block;
  background: var(--ha-card-background, var(--card-background-color, #05070c));
  border-radius: var(--ha-card-border-radius, 18px);
  border: 1px solid var(--ha-card-border-color, rgba(255,255,255,.06));
  overflow:hidden;
  color: #e9f2ff;
}
.wrap {
  position:relative;
  width:100%;
  height:var(--orbit-h, 460px);
  max-height:88vh;
  background: radial-gradient(circle at 50% 42%, #0a1424 0%, #05070c 68%);
  overflow:hidden;
}
canvas { position:absolute; inset:0; width:100%; height:100%; display:block; }
canvas.gl { z-index:0; }
canvas.ov { z-index:1; touch-action:none; cursor:grab; }
canvas.ov.drag { cursor:grabbing; }
.chrome {
  position:absolute; inset:0; z-index:2; pointer-events:none;
  display:flex; flex-direction:column; justify-content:space-between;
  padding:14px 16px 12px;
}
.top { display:flex; flex-direction:column; gap:9px; min-width:0; }
.title-row { display:flex; align-items:center; justify-content:space-between; gap:10px; }
.title {
  font-size:12px; font-weight:600; letter-spacing:.22em; text-transform:uppercase;
  color: #e9f2ff; opacity:.9;
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
}
.status {
  display:flex; align-items:center; gap:6px; flex:none;
  font:500 9.5px/1 ui-monospace, Menlo, Consolas, monospace;
  letter-spacing:.14em; color:#8b98ab;
}
.dot { width:6px; height:6px; border-radius:50%; background:#4ade80; box-shadow:0 0 9px #4ade80; }
.dot.stale { background:#fbbf24; box-shadow:0 0 9px #fbbf24; }
.dot.error { background:#f87171; box-shadow:0 0 9px #f87171; }
.dot.wait { background:#64748b; box-shadow:none; }
.chips { display:flex; flex-wrap:wrap; gap:6px; pointer-events:auto; }
.chip {
  display:flex; align-items:center; gap:6px;
  padding:4px 10px; border-radius:999px; cursor:pointer;
  border:1px solid rgba(255,255,255,.13);
  background:rgba(8,14,24,.55);
  color:#c3d1e2; font-size:10.5px; letter-spacing:.05em;
  backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
  transition: border-color .18s, background .18s, color .18s;
  font-family: inherit;
}
.chip:hover { border-color: rgba(255,255,255,.3); }
.chip.on { color:#fff; background:rgba(80,160,255,.15); border-color: var(--c, #5ad1ff); }
.chip .sd { width:6px; height:6px; border-radius:50%; background: var(--c, #8aa0b8); box-shadow:0 0 7px var(--c, transparent); }
.bottom { display:flex; align-items:flex-end; justify-content:space-between; gap:12px; }
.info {
  font:500 10.5px/1.55 ui-monospace, Menlo, Consolas, monospace;
  color:#9fb0c4; letter-spacing:.04em; min-height:16px;
}
.info b { color:#e9f2ff; font-weight:600; }
.legend { display:flex; flex-wrap:wrap; gap:10px; margin-top:5px; }
.legend span { display:flex; align-items:center; gap:5px; font-size:9.5px; color:#8b98ab; letter-spacing:.04em; }
.legend i { width:5px; height:5px; border-radius:50%; background: var(--c); box-shadow:0 0 6px var(--c); }
.hint { font-size:9.5px; color:#5d6b7d; text-align:right; letter-spacing:.05em; line-height:1.6; flex:none; }
.loading {
  position:absolute; inset:0; z-index:3; display:flex; align-items:center; justify-content:center;
  font-size:11px; letter-spacing:.14em; color:#7f8ea3;
  background:radial-gradient(circle at 50% 45%, rgba(6,10,18,.2), rgba(4,6,12,.78));
}
.loading[hidden] { display:none; }
@media (max-width: 560px) {
  .wrap { height: min(var(--orbit-h, 460px), 74vh); }
  .hint { display:none; }
}
`;

      const card = document.createElement("ha-card");
      card.innerHTML = `
<div class="wrap">
  <canvas class="gl"></canvas>
  <canvas class="ov"></canvas>
  <div class="chrome">
    <div class="top">
      <div class="title-row">
        <div class="title"></div>
        <div class="status"><span class="dot wait"></span><span class="stext">WAIT</span></div>
      </div>
      <div class="chips"></div>
    </div>
    <div class="bottom">
      <div>
        <div class="info"></div>
        <div class="legend"></div>
      </div>
      <div class="hint">拖拽旋转 · 滚轮缩放<br>双击复位视角</div>
    </div>
  </div>
  <div class="loading" hidden></div>
</div>`;

      this.shadowRoot.append(style, card);
      this._wrap = card.querySelector(".wrap");
      this._glCanvas = card.querySelector("canvas.gl");
      this._ovCanvas = card.querySelector("canvas.ov");
      this._ctx = this._ovCanvas.getContext("2d");
      this._titleEl = card.querySelector(".title");
      this._statusDot = card.querySelector(".dot");
      this._statusText = card.querySelector(".stext");
      this._chipsEl = card.querySelector(".chips");
      this._infoEl = card.querySelector(".info");
      this._legendEl = card.querySelector(".legend");
      this._loadingEl = card.querySelector(".loading");

      this._chipsEl.addEventListener("click", (event) => {
        const chip = event.target.closest("[data-lock]");
        if (!chip) return;
        const value = chip.getAttribute("data-lock");
        this._setLock(value === "0" ? null : Number(value));
      });
      this._applyChrome();
    }

    _applyChrome() {
      if (this._titleEl) this._titleEl.textContent = this._config.title;
      if (this._wrap) {
        this._wrap.style.setProperty("--orbit-h", `${this._config.height}px`);
      }
    }

    // ---------------------------------------------------------------- //
    // Lifecycle
    // ---------------------------------------------------------------- //
    _maybeStart() {
      if (!this.isConnected || !this._hass) return;
      if (!this._renderer) this._resize();
      this._loadCountries();
      if (!this._renderer) {
        if (this._loadingEl) {
          this._loadingEl.hidden = false;
          this._loadingEl.textContent = "当前环境不支持 WebGL，无法渲染 3D 地球";
        }
        return;
      }
      if (!this._resizeObserver) {
        this._resizeObserver = new ResizeObserver(() => this._resize());
        this._resizeObserver.observe(this._wrap);
      }
      if (!this._raf) {
        this._lastFrame = 0;
        this._raf = window.requestAnimationFrame(this._loop);
      }
      if (!this._timer) {
        this._fetchData();
        this._timer = window.setInterval(() => this._fetchData(), 20000);
      }
      if (!this._visibilityHandler) {
        this._visibilityHandler = () => {
          if (document.visibilityState === "visible") this._fetchData();
        };
        document.addEventListener("visibilitychange", this._visibilityHandler);
      }
    }

    _stopLoop() {
      if (this._raf) {
        window.cancelAnimationFrame(this._raf);
        this._raf = 0;
      }
      if (this._timer) {
        window.clearInterval(this._timer);
        this._timer = 0;
      }
      if (this._resizeObserver) {
        this._resizeObserver.disconnect();
        this._resizeObserver = null;
      }
      if (this._visibilityHandler) {
        document.removeEventListener("visibilitychange", this._visibilityHandler);
        this._visibilityHandler = null;
      }
    }

    _resize() {
      if (!this._wrap) return;
      const rect = this._wrap.getBoundingClientRect();
      const width = Math.max(1, Math.round(rect.width));
      const height = Math.max(1, Math.round(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      this._w = width;
      this._h = height;
      this._dpr = dpr;

      if (!this._ctx) this._ctx = this._ovCanvas.getContext("2d");

      if (!this._renderer) {
        this._renderer = createRenderer(this._glCanvas);
      }
      this._glCanvas.width = Math.round(width * dpr);
      this._glCanvas.height = Math.round(height * dpr);
      this._ovCanvas.width = Math.round(width * dpr);
      this._ovCanvas.height = Math.round(height * dpr);
      this._renderer?.resize(width * dpr, height * dpr);
      this._ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const target = Math.min(width, height) * 0.44;
      const rNdc = target / (height * 0.5);
      const x = Math.max(0.04, rNdc) * FOV_TAN;
      this._baseDist = Math.max(1.5, Math.sqrt(1 + x * x) / x);
      this._distTarget = this._baseDist * this._zoom;
      if (!Number.isFinite(this._dist) || this._dist <= 1) this._dist = this._distTarget;
    }

    // ---------------------------------------------------------------- //
    // Data
    // ---------------------------------------------------------------- //
    async _fetchData() {
      if (this._fetching) return;
      if (!this._hass && !this._dataProvider) return;
      this._fetching = true;
      if (!this._data) {
        this._loadingEl.hidden = false;
        this._loadingEl.textContent = "正在获取 TLE 轨道…";
      }
      try {
        const data = this._dataProvider
          ? await this._dataProvider()
          : await this._hass.callApi("GET", "ha_orbit/data");
        if (!data || !Array.isArray(data.sats)) throw new Error("bad payload");
        this._data = data;
        this._dataError = false;
        this._lastSuccess = performance.now();
        this._applyData(data);
        this._loadingEl.hidden = true;
      } catch (err) {
        this._dataError = true;
        if (!this._data) {
          this._loadingEl.hidden = false;
          this._loadingEl.textContent = "无法获取轨道数据 · 正在重试";
        }
      } finally {
        this._fetching = false;
        this._updateStatus();
      }
    }

    _applyData(data) {
      const skew = (Date.now() - Number(data.generated)) / 1000;
      this._simT = Number.isFinite(skew) && skew > -60 && skew < 600 ? skew : 0;
      const sun = Array.isArray(data.sun) ? data.sun : [0.75, 0.2, -0.62];
      this._sunModel = norm3([sun[0] || 0, sun[1] || 0, sun[2] || 0]);
      const samples = Math.max(8, Number(data.samples) || 220);

      this._allSats = (data.sats || []).map((sat) => {
        const period = Math.max(600, Number(sat.period) || 5400);
        const name = sat.name || `SAT ${sat.catnr}`;
        return {
          catnr: sat.catnr,
          name,
          label: sat.label || name,
          color: sat.color || "#59d2ff",
          rgb: hexRgb(sat.color),
          period,
          N: samples,
          dt: period / (samples - 1),
          past: toTrackArray(sat.past || []),
          future: toTrackArray(sat.future || []),
          now: sat.now || {},
          view: {
            past: { x: new Float32Array(samples), y: new Float32Array(samples), v: new Uint8Array(samples) },
            future: { x: new Float32Array(samples), y: new Float32Array(samples), v: new Uint8Array(samples) },
          },
        };
      });
      this._trackers = (data.trackers || []).map((tracker) => ({
        ...tracker,
        rgb: hexRgb(tracker.color),
      }));

      this._applySatFilter();
      if (!this._lockTouched) this._lock = this._resolveLock(this._config.lock);
      else if (this._lock && !this._sats.some((sat) => sat.catnr === this._lock)) this._lock = null;

      this._renderChips();
      this._renderLegend();
      this._updateStatus();
      this._loadingEl.hidden = true;
    }

    _applySatFilter() {
      const wanted = this._config.satellites;
      let sats = this._allSats || [];
      if (Array.isArray(wanted) && wanted.length) {
        const keys = wanted.map((item) => String(item).toLowerCase());
        sats = sats.filter((sat) =>
          keys.includes(String(sat.catnr)) ||
          keys.some((key) =>
            sat.name.toLowerCase().includes(key) || sat.label.toLowerCase().includes(key)
          )
        );
      }
      this._sats = sats;
    }

    // ---------------------------------------------------------------- //
    // Country borders (Natural Earth 1:110m, served by the integration)
    // ---------------------------------------------------------------- //
    _loadCountries() {
      if (this._countriesRequest) return this._countriesRequest;
      this._countriesRequest = (async () => {
        try {
          const response = await fetch(COUNTRIES_URL, { credentials: "same-origin" });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          this._buildBorderGeometry(await response.json());
        } catch (err) {
          this._countriesRequest = null;
          this._borders = null;
          console.warn("HA-ORBIT: 国界数据加载失败", err);
        }
      })();
      return this._countriesRequest;
    }

    _buildBorderGeometry(data) {
      const rings = [];
      const labels = [];
      const countries = data && Array.isArray(data.countries) ? data.countries : [];
      for (const country of countries) {
        for (const ring of country.polys || []) {
          const flat = ring.p || [];
          const count = Math.floor(flat.length / 2);
          if (count < 3) continue;
          const points = new Float32Array(count * 3);
          for (let i = 0; i < count; i += 1) {
            const lon = flat[i * 2] / DEG;
            const lat = flat[i * 2 + 1] / DEG;
            const cp = Math.cos(lat);
            points[i * 3] = BORDER_RADIUS * cp * Math.cos(lon);
            points[i * 3 + 1] = BORDER_RADIUS * Math.sin(lat);
            points[i * 3 + 2] = -BORDER_RADIUS * cp * Math.sin(lon);
          }
          rings.push(points);
        }
        if (Array.isArray(country.l) && country.l.length === 2) {
          const lon = country.l[0] / DEG;
          const lat = country.l[1] / DEG;
          const cp = Math.cos(lat);
          const box = country.b || [0, 0, 0, 0];
          labels.push({
            name: country.zh || country.en || "",
            area: Math.abs((box[2] - box[0]) * (box[3] - box[1])),
            x: BORDER_RADIUS * cp * Math.cos(lon),
            y: BORDER_RADIUS * Math.sin(lat),
            z: -BORDER_RADIUS * cp * Math.sin(lon),
          });
        }
      }
      labels.sort((a, b) => b.area - a.area);
      this._borders = rings;
      this._countryLabels = labels;
    }

    _drawBorders(ctx, R, d) {
      const rings = this._borders;
      if (!this._config.show_countries || !rings || !rings.length) return;
      const width = this._w;
      const height = this._h;
      const aspect = width / height;

      ctx.save();
      ctx.beginPath();
      for (const points of rings) {
        let pen = false;
        for (let i = 0; i < points.length; i += 3) {
          const x = points[i];
          const y = points[i + 1];
          const z = points[i + 2];
          const wx = R[0] * x + R[1] * y + R[2] * z;
          const wy = R[3] * x + R[4] * y + R[5] * z;
          const wz = R[6] * x + R[7] * y + R[8] * z;
          if (occluded(wx, wy, wz, d)) {
            pen = false;
            continue;
          }
          const zc = d - wz;
          if (zc <= 0.02) {
            pen = false;
            continue;
          }
          const nx = wx / zc / (FOV_TAN * aspect);
          const ny = wy / zc / FOV_TAN;
          const sx = (nx * 0.5 + 0.5) * width;
          const sy = (0.5 - ny * 0.5) * height;
          if (pen) ctx.lineTo(sx, sy);
          else {
            ctx.moveTo(sx, sy);
            pen = true;
          }
        }
      }
      const zoomIn = clamp((1.05 - this._zoom) / 0.5, 0, 1);
      ctx.lineWidth = 1 + zoomIn * 0.3;
      ctx.strokeStyle = `rgba(176,214,255,${(0.30 + 0.28 * zoomIn).toFixed(3)})`;
      ctx.stroke();
      ctx.restore();
    }

    _drawCountryLabels(ctx, R, d) {
      const labels = this._countryLabels;
      if (!this._config.show_countries || !labels || !labels.length) return;
      const alpha = clamp((0.95 - this._zoom) / 0.35, 0, 1);
      if (alpha <= 0.02) return;
      const width = this._w;
      const height = this._h;
      const size = clamp(13 - this._zoom * 3, 9, 13);

      ctx.save();
      ctx.font = `600 ${size.toFixed(1)}px system-ui, -apple-system, "Segoe UI", sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = `rgba(206,229,255,${(0.55 * alpha).toFixed(3)})`;
      ctx.shadowColor = `rgba(0,0,0,${(0.75 * alpha).toFixed(3)})`;
      ctx.shadowBlur = 3;
      const placed = this._lockNadir ? [[this._lockNadir[0], this._lockNadir[1], 84]] : [];
      for (const label of labels) {
        const world = mulR(R, [label.x, label.y, label.z]);
        if (occluded(world[0], world[1], world[2], d)) continue;
        const screen = project(world, d, width, height);
        if (!screen) continue;
        const sx = screen[0];
        const sy = screen[1];
        if (sx < 12 || sx > width - 12 || sy < 10 || sy > height - 10) continue;
        const textWidth = ctx.measureText(label.name).width;
        let clash = false;
        for (const other of placed) {
          if (Math.abs(other[1] - sy) < 15 &&
              Math.abs(other[0] - sx) < (other[2] + textWidth) * 0.5 + 6) {
            clash = true;
            break;
          }
        }
        if (clash) continue;
        ctx.fillText(label.name, sx, sy);
        placed.push([sx, sy, textWidth]);
      }
      ctx.restore();
    }

    _resolveLock(value) {
      if (value === null || value === undefined || value === "") return null;
      const text = String(value).trim();
      const list = this._sats || [];
      if (/^\d+$/.test(text)) {
        const catnr = Number(text);
        return list.some((sat) => sat.catnr === catnr) ? catnr : null;
      }
      const needle = text.toLowerCase();
      const hit = list.find(
        (sat) => sat.label.toLowerCase().includes(needle) ||
          sat.name.toLowerCase().includes(needle)
      );
      return hit ? hit.catnr : null;
    }

    _setLock(catnr) {
      this._lockTouched = true;
      this._lock = catnr;
      // Back to free view: level the camera so the Earth spins around an
      // upright polar axis instead of the tilted one used to follow a satellite.
      this._pitchTarget = catnr ? null : FREE_PITCH;
      this._renderChips();
      this._updateInfo(true);
    }

    _lockedSat() {
      return this._lock ? this._sats.find((sat) => sat.catnr === this._lock) : null;
    }

    _renderChips() {
      const lock = this._lock;
      const parts = [
        `<button class="chip ${lock ? "" : "on"}" data-lock="0" style="--c:#8aa0b8"><span class="sd"></span>自由视角</button>`,
      ];
      for (const sat of this._sats) {
        parts.push(
          `<button class="chip ${lock === sat.catnr ? "on" : ""}" data-lock="${sat.catnr}" style="--c:${sat.color}">` +
            `<span class="sd"></span>${escapeHtml(sat.label)}</button>`
        );
      }
      const html = parts.join("");
      if (html !== this._lastChips) {
        this._chipsEl.innerHTML = html;
        this._lastChips = html;
      }
    }

    _renderLegend() {
      const trackers = this._config.show_trackers ? this._trackers : [];
      this._legendEl.innerHTML = trackers
        .map(
          (tracker) =>
            `<span style="--c:${tracker.color}"><i></i>${escapeHtml(tracker.name)}</span>`
        )
        .join("");
    }

    _updateStatus() {
      if (!this._statusText) return;
      let cls = "wait";
      let text = "WAIT";
      if (!this._data || !this._sats.length) {
        cls = this._dataError ? "error" : "wait";
        text = this._dataError ? "OFFLINE" : "WAIT";
      } else {
        const age = (performance.now() - this._lastSuccess) / 1000;
        if (age < 50 && !this._dataError) {
          cls = "";
          text = "LIVE · CELESTRAK";
        } else {
          cls = "stale";
          text = `STALE ${Math.round(age)}S`;
        }
      }
      this._statusDot.className = `dot ${cls}`.trim();
      this._statusText.textContent = text;
    }

    // ---------------------------------------------------------------- //
    // Interaction
    // ---------------------------------------------------------------- //
    _bindPointer() {
      const canvas = this._ovCanvas;

      canvas.addEventListener("pointerdown", (event) => {
        this._dragging = true;
        this._lastX = event.clientX;
        this._lastY = event.clientY;
        this._yawVel = 0;
        this._pitchVel = 0;
        canvas.classList.add("drag");
        try {
          canvas.setPointerCapture(event.pointerId);
        } catch (_err) { /* ignore */ }
        if (this._lock) this._setLock(null);
      });

      canvas.addEventListener("pointermove", (event) => {
        if (!this._dragging) return;
        const dx = event.clientX - this._lastX;
        const dy = event.clientY - this._lastY;
        this._lastX = event.clientX;
        this._lastY = event.clientY;
        this._pitchTarget = null;
        this._yaw += dx * 0.0052;
        this._pitch = clamp(this._pitch + dy * 0.004, -1.42, 1.42);
        this._yawVel = dx * 0.0052;
        this._pitchVel = dy * 0.004;
      });

      const endDrag = (event) => {
        if (!this._dragging) return;
        this._dragging = false;
        canvas.classList.remove("drag");
        try {
          canvas.releasePointerCapture(event.pointerId);
        } catch (_err) { /* ignore */ }
      };
      canvas.addEventListener("pointerup", endDrag);
      canvas.addEventListener("pointercancel", endDrag);

      canvas.addEventListener("wheel", (event) => {
        event.preventDefault();
        this._zoom = clamp(this._zoom * (1 + Math.sign(event.deltaY) * 0.085), 0.55, 22);
      }, { passive: false });

      canvas.addEventListener("dblclick", () => {
        this._yaw = -1.95;
        this._pitch = FREE_PITCH;
        this._pitchTarget = null;
        this._zoom = 1;
        this._yawVel = 0;
        this._pitchVel = 0;
      });
    }

    // ---------------------------------------------------------------- //
    // Frame loop
    // ---------------------------------------------------------------- //
    _loop = (timestamp) => {
      this._raf = window.requestAnimationFrame(this._loop);
      if (!this._renderer || !this._w) return;

      if (!this._lastFrame) this._lastFrame = timestamp;
      const dt = clamp((timestamp - this._lastFrame) / 1000, 0, 0.1);
      this._lastFrame = timestamp;
      this._clock += dt;
      this._simT += dt;

      this._updateCamera(dt);
      this._draw(dt);
      this._updateInfo(false);
      this._updateStatusThrottled(dt);
    };

    _updateCamera(dt) {
      const locked = this._lockedSat();
      if (locked) {
        const point = posAt(locked, clamp(this._simT, 0, locked.period));
        const radius = point ? Math.hypot(point[0], point[1], point[2]) || 1 : 1.05;
        if (point) {
          // Aim the camera at the satellite: R = Rx(pitch) * Ry(yaw + spin)
          // must map the model point onto the +Z axis (towards the viewer).
          const mx = point[0] / radius;
          const my = clamp(point[1] / radius, -1, 1);
          const mz = point[2] / radius;
          const targetPitch = clamp(Math.asin(my), -1.38, 1.38);
          const targetYaw = Math.atan2(-mx, mz) - this._spin;
          this._yaw = approachAngle(this._yaw, targetYaw, dt * 4.5);
          this._pitch += (targetPitch - this._pitch) * Math.min(1, dt * 4.5);
        }
        this._distTarget = Math.max(this._baseDist * this._zoom, Math.max(1.5, radius * 2.2));
        this._yawVel = 0;
        this._pitchVel = 0;
      } else {
        if (!this._dragging) {
          this._yaw += this._yawVel * Math.min(1, dt * 60);
          this._pitch = clamp(this._pitch + this._pitchVel * Math.min(1, dt * 60), -1.42, 1.42);
          const decay = Math.pow(0.93, Math.min(1, dt * 60));
          this._yawVel *= decay;
          this._pitchVel *= decay;

          if (this._pitchTarget !== null) {
            const diff = this._pitchTarget - this._pitch;
            this._pitch += diff * Math.min(1, dt * 2.4);
            if (Math.abs(diff) < 0.004) {
              this._pitch = this._pitchTarget;
              this._pitchTarget = null;
            }
          }

          if (this._config.auto_rotate && this._pitchTarget === null) {
            this._spin = (this._spin + dt * 0.022) % (Math.PI * 2);
          }
        }
        this._distTarget = this._baseDist * this._zoom;
      }
      this._dist += (this._distTarget - this._dist) * Math.min(1, dt * 6);
    }

    _draw(dt) {
      const Rcam = rotMatrix(this._yaw, this._pitch);
      // The free spin is one more turn about the Earth's own axis, so it simply
      // adds to the yaw; the starfield and the sun keep using the same camera.
      const R = rotMatrix(this._yaw + this._spin, this._pitch);
      const sun = mulR(Rcam, this._sunModel);

      this._renderer.render({
        rot: R,
        starRot: R,
        sun,
        dist: this._dist,
        time: this._clock,
        lights: this._config.night_lights === false ? 0 : 1,
      });

      const ctx = this._ctx;
      const width = this._w;
      const height = this._h;
      ctx.clearRect(0, 0, width, height);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      this._lockNadir = this._computeNadir(this._lockedSat(), R, this._dist);
      this._drawBorders(ctx, R, this._dist);
      this._drawCountryLabels(ctx, R, this._dist);

      const list = this._sats.slice();
      list.sort((a, b) => {
        const aa = a.catnr === this._lock ? 1 : 0;
        const bb = b.catnr === this._lock ? 1 : 0;
        return aa - bb;
      });

      for (const sat of list) {
        if (this._config.show_past) this._drawTrack(ctx, sat, "past", R, this._dist);
        if (this._config.show_future) this._drawTrack(ctx, sat, "future", R, this._dist);
      }
      for (const sat of list) {
        this._drawTail(ctx, sat, R, this._dist);
      }
      for (const sat of list) {
        this._drawPhotons(ctx, sat, R, this._dist);
      }
      for (const sat of list) {
        this._drawSatellite(ctx, sat, R, this._dist);
      }
      if (this._config.show_trackers) {
        for (const tracker of this._trackers) this._drawTracker(ctx, tracker, R, this._dist);
      }

      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    }

    _projectModel(point, R, d) {
      const world = mulR(R, point);
      if (occluded(world[0], world[1], world[2], d)) return null;
      return project(world, d, this._w, this._h);
    }

    _computeNadir(sat, R, d) {
      if (!sat) return null;
      const point = posAt(sat, clamp(this._simT, 0, sat.period));
      if (!point) return null;
      const radius = Math.hypot(point[0], point[1], point[2]) || 1;
      return this._projectModel(
        [
          (point[0] / radius) * 1.0012,
          (point[1] / radius) * 1.0012,
          (point[2] / radius) * 1.0012,
        ],
        R,
        d
      );
    }

    _trackScreen(sat, which, R, d) {
      const array = sat[which];
      const view = sat.view[which];
      const N = sat.N;
      const aspect = this._w / this._h;
      for (let i = 0; i < N; i += 1) {
        const offset = i * 4;
        const x = array[offset + 1];
        const y = array[offset + 2];
        const z = array[offset + 3];
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
          view.v[i] = 0;
          continue;
        }
        const wx = R[0] * x + R[1] * y + R[2] * z;
        const wy = R[3] * x + R[4] * y + R[5] * z;
        const wz = R[6] * x + R[7] * y + R[8] * z;
        if (occluded(wx, wy, wz, d)) {
          view.v[i] = 0;
          continue;
        }
        const zc = d - wz;
        if (zc <= 0.02) {
          view.v[i] = 0;
          continue;
        }
        const nx = (wx / zc) / (FOV_TAN * aspect);
        const ny = (wy / zc) / FOV_TAN;
        const sx = (nx * 0.5 + 0.5) * this._w;
        const sy = (0.5 - ny * 0.5) * this._h;
        view.x[i] = sx;
        view.y[i] = sy;
        const margin = 3;
        view.v[i] =
          sx > -this._w * margin && sx < this._w * (margin + 1) &&
          sy > -this._h * margin && sy < this._h * (margin + 1)
            ? 1
            : 0;
      }
    }

    _drawTrack(ctx, sat, which, R, d) {
      this._trackScreen(sat, which, R, d);
      const view = sat.view[which];
      const N = sat.N;
      const selected = sat.catnr === this._lock;
      const boost = selected ? 1.2 : 1;
      const past = which === "past";

      ctx.strokeStyle = sat.color;
      let i = 0;
      while (i < N) {
        while (i < N && !view.v[i]) i += 1;
        let j = i;
        while (j < N && view.v[j]) j += 1;
        if (j - i >= 2) {
          this._strokeRun(ctx, view, i, j - 1, N, past, boost);
        }
        i = j;
      }
    }

    _strokeRun(ctx, view, from, to, N, past, boost) {
      const BAND = 8;
      for (let start = from; start < to; start += BAND) {
        const end = Math.min(start + BAND, to);
        const f = (start + end) / 2 / (N - 1);
        let alpha;
        let lineWidth;
        if (past) {
          alpha = (0.008 + 0.34 * Math.pow(f, 1.3)) * boost;
          lineWidth = (0.35 + 0.8 * f) * boost;
        } else {
          alpha = (0.52 + 0.44 * Math.pow(f, 0.9)) * boost;
          lineWidth = (1.15 + 1.7 * f) * boost;
        }

        ctx.beginPath();
        ctx.moveTo(view.x[start], view.y[start]);
        for (let k = start + 1; k <= end; k += 1) ctx.lineTo(view.x[k], view.y[k]);

        ctx.globalAlpha = Math.min(0.96, alpha);
        ctx.lineWidth = lineWidth;
        ctx.stroke();

        ctx.globalAlpha = Math.min(0.24, alpha * 0.2);
        ctx.lineWidth = lineWidth * 3.2;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    _drawTail(ctx, sat, R, d) {
      const head = clamp(this._simT, -sat.period * 0.92, sat.period * 0.92);
      const step = sat.period / 260;
      const points = [];
      for (let k = 0; k <= 26; k += 1) {
        const point = posAt(sat, head - k * step);
        const screen = point ? this._projectModel(point, R, d) : null;
        points.push(screen);
      }

      ctx.globalCompositeOperation = "lighter";
      ctx.strokeStyle = sat.color;
      for (let k = 0; k < points.length - 1; k += 1) {
        const a = points[k];
        const b = points[k + 1];
        if (!a || !b) continue;
        const fade = Math.pow(1 - k / (points.length - 1), 1.7) * (this._lock === sat.catnr ? 0.8 : 0.6);
        ctx.globalAlpha = fade;
        ctx.lineWidth = 4.4 * (1 - k / points.length) + 0.7;
        ctx.beginPath();
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
        ctx.stroke();
      }
      ctx.strokeStyle = "#ffffff";
      for (let k = 0; k < points.length - 1; k += 1) {
        const a = points[k];
        const b = points[k + 1];
        if (!a || !b) continue;
        const fade = Math.pow(1 - k / (points.length - 1), 2.0) * (this._lock === sat.catnr ? 0.65 : 0.4);
        ctx.globalAlpha = fade;
        ctx.lineWidth = 1.2 * (1 - k / points.length) + 0.4;
        ctx.beginPath();
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    }

    _sprite(color) {
      let sprite = this._sprites[color];
      if (sprite) return sprite;
      const size = 64;
      sprite = document.createElement("canvas");
      sprite.width = size;
      sprite.height = size;
      const ctx = sprite.getContext("2d");
      const [r, g, b] = hexRgb(color);
      const gradient = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
      gradient.addColorStop(0, "rgba(255,255,255,0.95)");
      gradient.addColorStop(0.16, `rgba(${r},${g},${b},0.9)`);
      gradient.addColorStop(0.42, `rgba(${r},${g},${b},0.26)`);
      gradient.addColorStop(1, `rgba(${r},${g},${b},0)`);
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, size, size);
      this._sprites[color] = sprite;
      return sprite;
    }

    _drawPhotons(ctx, sat, R, d) {
      // One photon per satellite: it walks the whole orbit in 12 s and shows
      // which way the spacecraft travels.
      const count = 1;
      ctx.globalCompositeOperation = "lighter";
      for (let k = 0; k < count; k += 1) {
        const fraction = ((this._clock / 12 + k / count) % 1 + 1) % 1;
        const t = fraction * sat.period;
        const point = posAt(sat, t);
        const screen = point ? this._projectModel(point, R, d) : null;
        if (!screen) continue;
        if (screen[0] < -30 || screen[0] > this._w + 30 || screen[1] < -30 || screen[1] > this._h + 30) continue;
        const size = (this._lock === sat.catnr ? 20 : 17) * (0.72 + 0.28 * Math.sin(this._clock * 3 + k));
        ctx.globalAlpha = 0.95;
        ctx.drawImage(this._sprite(sat.color), screen[0] - size, screen[1] - size, size * 2, size * 2);
        ctx.globalAlpha = 1;
        ctx.fillStyle = "rgba(255,255,255,.98)";
        ctx.beginPath();
        ctx.arc(screen[0], screen[1], 1.7, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    }

    _drawSatellite(ctx, sat, R, d) {
      const t = clamp(this._simT, 0, sat.period * 0.98);
      const point = posAt(sat, t);
      if (!point) return;
      const screen = this._projectModel(point, R, d);
      if (!screen) return;

      const [sx, sy] = screen;
      if (sx < -40 || sx > this._w + 40 || sy < -40 || sy > this._h + 40) return;
      const selected = sat.catnr === this._lock;
      const pulse = 0.7 + 0.3 * Math.sin(this._clock * 2.6);

      ctx.globalCompositeOperation = "lighter";
      const size = selected ? 24 : 18;
      ctx.globalAlpha = selected ? 0.95 : 0.8;
      ctx.drawImage(this._sprite(sat.color), sx - size, sy - size, size * 2, size * 2);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";

      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(sx, sy, selected ? 2.6 : 2.1, 0, Math.PI * 2);
      ctx.fill();

      if (selected) {
        ctx.strokeStyle = sat.color;
        ctx.globalAlpha = 0.5 * pulse;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(sx, sy, 11 + 3 * pulse, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;

        const radius = Math.hypot(point[0], point[1], point[2]) || 1;
        const groundPoint = [
          (point[0] / radius) * 1.0012,
          (point[1] / radius) * 1.0012,
          (point[2] / radius) * 1.0012,
        ];
        const ground = this._lockNadir || this._projectModel(groundPoint, R, d);
        if (ground) {
          ctx.save();
          ctx.strokeStyle = sat.color;
          ctx.globalAlpha = 0.4;
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 4]);
          ctx.beginPath();
          ctx.moveTo(ground[0], ground[1]);
          ctx.lineTo(sx, sy);
          ctx.stroke();
          ctx.restore();
          const country = sat.now && sat.now.country;
          const text = country ? country.name_zh || country.name : "";
          if (text) this._label(ctx, `${text}上空`, ground[0] + 9, ground[1] + 15, "#cfe6ff");
        }
      }

      this._label(ctx, sat.label, sx + 13, sy - 12, sat.color);
    }

    _drawTracker(ctx, tracker, R, d) {
      const lat = Number(tracker.lat);
      const lon = Number(tracker.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
      const phi = lat / DEG;
      const lam = lon / DEG;
      const radius = 1.004;
      const point = [
        radius * Math.cos(phi) * Math.cos(lam),
        radius * Math.sin(phi),
        -radius * Math.cos(phi) * Math.sin(lam),
      ];
      const screen = this._projectModel(point, R, d);
      if (!screen) return;

      const [sx, sy] = screen;
      if (sx < -40 || sx > this._w + 40 || sy < -40 || sy > this._h + 40) return;
      const pulse = 0.5 + 0.5 * Math.sin(this._clock * 1.8 + lam);
      const sprite = this._sprite(tracker.color);

      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = 0.75;
      ctx.drawImage(sprite, sx - 13, sy - 13, 26, 26);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";

      ctx.fillStyle = tracker.color;
      ctx.beginPath();
      ctx.arc(sx, sy, 2.2, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = tracker.color;
      ctx.globalAlpha = 0.28 + 0.25 * pulse;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(sx, sy, 6 + 4 * pulse, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;

      this._label(ctx, tracker.name, sx + 10, sy + 13, tracker.color);
    }

    _label(ctx, text, x, y, color) {
      const label = String(text || "");
      ctx.font = "500 10.5px ui-monospace, Menlo, Consolas, monospace";
      const width = ctx.measureText(label).width;
      let left = x;
      let top = y;
      if (left + width + 10 > this._w) left = Math.max(4, this._w - width - 14);
      if (top < 12) top = y + 24;
      ctx.fillStyle = "rgba(4,8,14,.55)";
      ctx.beginPath();
      const radius = 7;
      const boxWidth = width + 10;
      const boxHeight = 16;
      const bx = left - 5;
      const by = top - 11;
      ctx.moveTo(bx + radius, by);
      ctx.lineTo(bx + boxWidth - radius, by);
      ctx.quadraticCurveTo(bx + boxWidth, by, bx + boxWidth, by + radius);
      ctx.lineTo(bx + boxWidth, by + boxHeight - radius);
      ctx.quadraticCurveTo(bx + boxWidth, by + boxHeight, bx + boxWidth - radius, by + boxHeight);
      ctx.lineTo(bx + radius, by + boxHeight);
      ctx.quadraticCurveTo(bx, by + boxHeight, bx, by + boxHeight - radius);
      ctx.lineTo(bx, by + radius);
      ctx.quadraticCurveTo(bx, by, bx + radius, by);
      ctx.fill();

      ctx.fillStyle = color || "#dbe7f7";
      ctx.textBaseline = "alphabetic";
      ctx.fillText(label, left, top);
    }

    _updateStatusThrottled(dt) {
      this._chromeTimer += dt;
      if (this._chromeTimer < 0.5) return;
      this._chromeTimer = 0;
      this._updateStatus();
    }

    _updateInfo(force) {
      if (!this._infoEl) return;
      const now = performance.now();
      if (!force && this._infoAt && now - this._infoAt < 220) return;
      this._infoAt = now;

      const locked = this._lockedSat();
      if (locked) {
        const point = posAt(locked, clamp(this._simT, 0, locked.period));
        if (!point) {
          this._infoEl.innerHTML = `<b>${escapeHtml(locked.label)}</b>`;
          return;
        }
        const radius = Math.hypot(point[0], point[1], point[2]);
        const lat = Math.asin(clamp(point[1] / radius, -1, 1)) * DEG;
        const lon = Math.atan2(-point[2], point[0]) * DEG;
        const alt = (radius - 1) * EARTH_RADIUS_KM;
        const speed = locked.now && locked.now.speed_kms ? `${locked.now.speed_kms} km/s` : "";
        const country = locked.now && locked.now.country;
        const countryText = country ? `${country.name_zh || country.name}上空` : "";
        this._infoEl.innerHTML =
          `<b>${escapeHtml(locked.label)}</b> · ALT ${alt.toFixed(0)} km · ${coordLabel(lat, lon)}` +
          (speed ? ` · ${speed}` : "") +
          (countryText ? ` · ${escapeHtml(countryText)}` : "");
      } else {
        const count = this._sats.length;
        const trackerCount = this._config.show_trackers ? this._trackers.length : 0;
        this._infoEl.innerHTML =
          `<b>${count}</b> 个航天器` + (trackerCount ? ` · <b>${trackerCount}</b> 个位置` : "") +
          " · 实时太阳光照";
      }
    }
  }

  // ------------------------------------------------------------------ //
  // Registration
  // ------------------------------------------------------------------ //
  if (!customElements.get(CARD_TYPE)) {
    customElements.define(CARD_TYPE, HaOrbitCard);
  }

  window.customCards = window.customCards || [];
  if (!window.customCards.some((card) => card.type === CARD_TYPE)) {
    window.customCards.push({
      type: CARD_TYPE,
      name: "Orbit 3D 地球",
      description: "从 CelesTrak 获取 TLE，在真实光照的 3D 地球上显示轨道、光子与位置。",
      preview: false,
      documentationURL: "https://github.com/limengdi/ha-orbit",
    });
  }

  console.info(`%c HA-ORBIT %c ${VERSION} `, "background:#0b2a4a;color:#8fd0ff;font-weight:bold", "background:#11253a;color:#9fb0c4");
})();
