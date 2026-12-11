const canvas = document.getElementById('glCanvas');
const gl     = canvas.getContext('webgl', { preserveDrawingBuffer: true });

if (!gl) {
  document.getElementById('no-video').style.display   = 'none';
  document.getElementById('webgl-error').style.display = 'block';
  document.getElementById('chooseBtn').disabled = true;
} else {
  const rollingBarAtlas = new Image();
  rollingBarAtlas.onload = () => {
    rollingBarTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, rollingBarTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, rollingBarAtlas);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  };
  rollingBarAtlas.src = 'assets/rolling-bar-atlas.png';
}

const video = document.getElementById('srcVideo');
const reverseLayerVideo = document.createElement('video');
reverseLayerVideo.className = 'hidden-src-video';
reverseLayerVideo.playsInline = true;
reverseLayerVideo.muted = true;
reverseLayerVideo.preload = 'auto';
document.body.appendChild(reverseLayerVideo);

let layers    = [];
let programs  = {};
let invertLuminosityTexture = null;
let rollingBarTexture = null;
let framebuffers = [null, null];
let textures     = [null, null, null];
let opacityFramebuffer = null;
let opacityTexture = null;
let reverseFrameTexture = null;
let reverseFrameTextureReady = false;
let animFrame    = null;
let videoLoaded  = false;
let activeDropdownLayerIdx = null;
let layerCounter = 0;
let lastOutputBlobUrl = null;
let lastOutputBlob = null;

// How many times the full effects stack is applied per frame.
// 1 during preview and rep 1; N during export rep N.
let currentRepMultiplier = 1;

const tc = { cv: null, tex: null };

function makeTimecodeTexture(layer) {
  const W = canvas.width, H = canvas.height;
  if (!tc.cv || tc.cv.width !== W || tc.cv.height !== H) {
    tc.cv = document.createElement('canvas');
    tc.cv.width = W; tc.cv.height = H;
    if (tc.tex && gl) gl.deleteTexture(tc.tex);
    tc.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tc.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  }
  const ctx = tc.cv.getContext('2d');
  ctx.clearRect(0, 0, W, H);
  const t = video.currentTime || 0;
  const fps = Math.max(1, Math.round(getExportFps()));
  const totalF = Math.floor(t * fps);
  // Video-frame counter with a fixed three-digit fractional suffix.
  const str = `${totalF.toLocaleString('en-US')}.000`;
  const pos = (layer && layer.params && layer.params.pos) || 'bottom-right';
  ctx.font = `bold ${Math.max(12, Math.round(H * 0.052))}px Arial`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  const fontSize = Math.max(12, Math.round(H * 0.052));
  const padX = Math.round(fontSize * 0.42);
  const padY = Math.round(fontSize * 0.16);
  const bw = Math.ceil(ctx.measureText(str).width) + padX * 2;
  const bh = Math.ceil(fontSize * 1.35) + padY * 2;
  let bx, by;
  if (pos === 'bottom-right') { bx = W - bw - W * 0.02; by = H - bh - H * 0.04; }
  else if (pos === 'bottom-left') { bx = W * 0.02; by = H - bh - H * 0.04; }
  else if (pos === 'top-right') { bx = W - bw - W * 0.02; by = H * 0.04; }
  else { bx = W * 0.02; by = H * 0.04; }
  ctx.fillStyle = '#000000';
  ctx.fillRect(bx, by, bw, bh);
  ctx.fillStyle = '#ffffff';
  ctx.fillText(str, bx + bw / 2, by + bh / 2);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  gl.bindTexture(gl.TEXTURE_2D, tc.tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, tc.cv);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
}

const VERT_SRC = `
attribute vec2 a_position;
attribute vec2 a_texCoord;
varying vec2 v_texCoord;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
  v_texCoord  = a_texCoord;
}`;

const FRAG_PASSTHROUGH = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
void main() { gl_FragColor = texture2D(u_image, v_texCoord); }`;

const FRAG_DIFFERENCE_REVERSE = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform sampler2D u_source;
void main(){
  vec4 base = texture2D(u_image, v_texCoord);
  vec3 reversedLayer = texture2D(u_source, v_texCoord).rgb;
  gl_FragColor = vec4(abs(base.rgb - reversedLayer), base.a);
}`;

const FRAG_OVERLAY = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_alpha;
uniform float u_offsetX;
uniform float u_offsetY;
void main() {
  vec2 sourceUV = v_texCoord - vec2(u_offsetX, -u_offsetY);
  if (sourceUV.x < 0.0 || sourceUV.x > 1.0 || sourceUV.y < 0.0 || sourceUV.y > 1.0) { gl_FragColor = vec4(0.0); return; }
  vec4 c = texture2D(u_image, sourceUV);
  gl_FragColor = vec4(c.rgb, c.a * u_alpha);
}`;
const FRAG_POLAR_DISPLACEMENT = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_strength;
uniform float u_frequency;
uniform float u_speed;
uniform float u_time;
uniform float u_aspect;
void main() {
  vec2 p = (v_texCoord - vec2(0.5)) * vec2(u_aspect, 1.0);
  float radius = length(p);
  float angle = atan(p.y, p.x);
  float strength = clamp(u_strength, 0.0, 100.0);
  float radial = sin(angle * u_frequency + u_time * u_speed) * strength * 0.0017;
  float angular = sin(radius * u_frequency * 16.0 - u_time * u_speed) * strength * 0.0009 / max(radius, 0.12);
  float warpedRadius = max(0.0, radius + radial);
  float warpedAngle = angle + angular;
  vec2 warped = vec2(cos(warpedAngle), sin(warpedAngle)) * warpedRadius;
  vec2 uv = vec2(warped.x / max(u_aspect, 0.0001), warped.y) + vec2(0.5);
  gl_FragColor = texture2D(u_image, clamp(uv, 0.0, 1.0));
}
`;

const FRAG_POLAR_MAP = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform sampler2D u_lut;
uniform float u_strength;
uniform float u_aspect;
void main() {
  vec2 p = (v_texCoord - vec2(0.5)) * vec2(u_aspect, 1.0);
  float radius = length(p);
  float angle = atan(p.y, p.x);
  float maxRadius = length(vec2(u_aspect, 1.0) * 0.5);
  // Read the uploaded map in polar space: horizontal = angle, vertical = radius.
  vec2 mapUv = vec2(angle / 6.2831853 + 0.5, radius / max(maxRadius, 0.0001));
  vec2 map = texture2D(u_lut, clamp(mapUv, 0.0, 1.0)).rg - vec2(0.5);
  float amount = clamp(u_strength, 0.0, 100.0) / 100.0;
  float displacedRadius = max(0.0, radius + map.r * amount * 0.55);
  float displacedAngle = angle + map.g * amount * 1.25;
  vec2 displaced = vec2(cos(displacedAngle), sin(displacedAngle)) * displacedRadius;
  vec2 uv = vec2(displaced.x / max(u_aspect, 0.0001), displaced.y) + vec2(0.5);
  gl_FragColor = texture2D(u_image, clamp(uv, 0.0, 1.0));
}
`;

const FRAG_MESH_WARP = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform sampler2D u_lut;
uniform float u_strength;
uniform float u_edgeMode;
void main() {
  vec2 sourceUv = texture2D(u_lut, v_texCoord).rg;
  sourceUv = mix(v_texCoord, sourceUv, clamp(u_strength, 0.0, 1.0));
  if (u_edgeMode > 1.5) {
    sourceUv = fract(sourceUv);
  } else if (u_edgeMode > 0.5 && (sourceUv.x < 0.0 || sourceUv.x > 1.0 || sourceUv.y < 0.0 || sourceUv.y > 1.0)) {
    gl_FragColor = vec4(0.0);
    return;
  } else {
    sourceUv = clamp(sourceUv, 0.0, 1.0);
  }
  gl_FragColor = texture2D(u_image, sourceUv);
}`;

const FRAG_IMAGE_EFFECT = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform sampler2D u_overlay;
uniform vec4 u_rect; // top-left x/y, width/height in normalized screen coordinates
uniform float u_mode;
void main() {
  vec4 base = texture2D(u_image, v_texCoord);
  vec2 screen = vec2(v_texCoord.x, 1.0 - v_texCoord.y);
  vec2 local = (screen - u_rect.xy) / max(u_rect.zw, vec2(0.00001));
  if (local.x < 0.0 || local.x > 1.0 || local.y < 0.0 || local.y > 1.0) { gl_FragColor = base; return; }
  // The source texture is flipped on upload; sample its top row at v=1.
  vec4 over = texture2D(u_overlay, vec2(local.x, 1.0 - local.y));
  vec3 blended = over.rgb;
  if (u_mode < 0.5) blended = over.rgb;
  else if (u_mode < 1.5) blended = min(base.rgb + over.rgb, 1.0);
  else if (u_mode < 2.5) blended = base.rgb * over.rgb;
  else if (u_mode < 3.5) blended = mix(2.0 * base.rgb * over.rgb, 1.0 - 2.0 * (1.0 - base.rgb) * (1.0 - over.rgb), step(vec3(0.5), base.rgb));
  else blended = abs(base.rgb - over.rgb);
  gl_FragColor = vec4(mix(base.rgb, blended, over.a), base.a);
}`;

const FRAG_OPACITY = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform sampler2D u_source;
uniform float u_opacity;
uniform float u_offsetX;
uniform float u_offsetY;
void main() {
  vec4 base = texture2D(u_image, v_texCoord);
  vec2 sourceUV = v_texCoord - vec2(u_offsetX, -u_offsetY);
  vec4 effected = base;
  if (sourceUV.x >= 0.0 && sourceUV.x <= 1.0 && sourceUV.y >= 0.0 && sourceUV.y <= 1.0) effected = texture2D(u_source, sourceUV);
  gl_FragColor = mix(base, effected, clamp(u_opacity, 0.0, 1.0));
}`;
const FRAG_HUE = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_angle;
vec3 rgb2hsv(vec3 c){
  vec4 K=vec4(0.,-1./3.,2./3.,-1.);
  vec4 p=mix(vec4(c.bg,K.wz),vec4(c.gb,K.xy),step(c.b,c.g));
  vec4 q=mix(vec4(p.xyw,c.r),vec4(c.r,p.yzx),step(p.x,c.r));
  float d=q.x-min(q.w,q.y); float e=1e-10;
  return vec3(abs(q.z+(q.w-q.y)/(6.*d+e)),d/(q.x+e),q.x);
}
vec3 hsv2rgb(vec3 c){
  vec4 K=vec4(1.,2./3.,1./3.,3.);
  vec3 p=abs(fract(c.xxx+K.xyz)*6.-K.www);
  return c.z*mix(K.xxx,clamp(p-K.xxx,0.,1.),c.y);
}
void main(){
  vec4 col=texture2D(u_image,v_texCoord);
  vec3 hsv=rgb2hsv(col.rgb);
  hsv.x=fract(hsv.x+(u_angle/360.));
  gl_FragColor=vec4(hsv2rgb(hsv),col.a);
}`;

const FRAG_WAVE = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_xFreq;  uniform float u_yFreq;
uniform float u_xAmp;   uniform float u_yAmp;
uniform float u_xPhase; uniform float u_yPhase;
uniform float u_xSpeed; uniform float u_ySpeed;
uniform float u_angle;
uniform float u_warpAngle;
uniform float u_time;
uniform float u_trig;
uniform float u_edgeMode;

float trigVal(float a, float fn) {
  float s  = sin(a);
  float c  = cos(a);
  float sv = max(abs(s), 0.0001) * (s < 0.0 ? -1.0 : 1.0);
  float cv = max(abs(c), 0.0001) * (c < 0.0 ? -1.0 : 1.0);
  float t  = clamp(s / cv, -8.0, 8.0);
  float ct = clamp(c / sv, -8.0, 8.0);
  float sc = clamp(1.0 / sv, -8.0, 8.0);
  float se = clamp(1.0 / cv, -8.0, 8.0);
  float r  = s;
  r = mix(r, c,  step(0.5, fn));
  r = mix(r, t,  step(1.5, fn));
  r = mix(r, ct, step(2.5, fn));
  r = mix(r, sc, step(3.5, fn));
  r = mix(r, se, step(4.5, fn));
  return r;
}
void main(){
  vec2 uv = v_texCoord;
  float warp = radians(u_warpAngle), wc = cos(warp), ws = sin(warp);
  vec2 centered = uv - vec2(0.5);
  vec2 waveUV = vec2(wc * centered.x - ws * centered.y, ws * centered.x + wc * centered.y) + vec2(0.5);
  float phaseX = u_xPhase + u_time * u_xSpeed;
  float phaseY = u_yPhase + u_time * u_ySpeed;
  float dx = (u_xAmp * 0.01) * trigVal(waveUV.y * (u_xFreq * 0.5) * 6.28318 + phaseX, u_trig);
  float dy = (u_yAmp * 0.01) * trigVal(waveUV.x * (u_yFreq * 0.5) * 6.28318 + phaseY, u_trig);
  float a = radians(u_angle), c = cos(a), s = sin(a);
  vec2 displacement = vec2(c * dx - s * dy, s * dx + c * dy);
  vec2 warped = waveUV - displacement;
  vec2 warpedOffset = warped - vec2(0.5);
  uv = vec2(wc * warpedOffset.x + ws * warpedOffset.y, -ws * warpedOffset.x + wc * warpedOffset.y) + vec2(0.5);
  if (u_edgeMode > 1.5) {
    uv = fract(uv); // Tile wraps the displaced image continuously.
  } else if (u_edgeMode > 0.5 && (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0)) {
    gl_FragColor = vec4(0.0); // Transparent leaves the out-of-frame area clear.
    return;
  } else {
    uv = clamp(uv, 0.0, 1.0); // Default edge behavior.
  }
  gl_FragColor = texture2D(u_image, uv);
}`;

const FRAG_NBFX_WIGGLE = `precision highp float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_rate;
uniform float u_strength;
uniform float u_drift;
uniform float u_crop;
uniform float u_vertical;
uniform float u_mode;
uniform float u_time;
void main() {
  vec2 uv = v_texCoord;
  float rate = clamp(u_rate, 1.0, 100.0);
  float waveCount = rate / (10.0 * pow(2.0, log(25.0 / rate) / log(2.5)));
  float axis = u_vertical > 0.5 ? uv.y : uv.x;
  float wave = sin(u_time * u_drift + axis * waveCount * 3.14159265);
  float crop = clamp(u_crop / 100.0, 0.0, 0.9);
  if (u_vertical > 0.5) uv.x = (uv.x - 0.5) * (1.0 + crop) + 0.5;
  else uv.y = (uv.y - 0.5) * (1.0 + crop) + 0.5;
  if (u_mode < 0.5) {
    float offset = wave * (u_strength / 800.0);
    if (u_vertical > 0.5) uv.x -= offset;
    else uv.y -= offset;
  } else {
    float boundary = clamp(0.5 + wave * (u_strength / 400.0), 0.05, 0.95);
    if (u_vertical > 0.5) {
      uv.x = uv.x < boundary ? (uv.x / boundary) * 0.5 : 0.5 + ((uv.x - boundary) / (1.0 - boundary)) * 0.5;
    } else {
      uv.y = uv.y < boundary ? (uv.y / boundary) * 0.5 : 0.5 + ((uv.y - boundary) / (1.0 - boundary)) * 0.5;
    }
  }
  gl_FragColor = texture2D(u_image, clamp(uv, 0.0, 1.0));
}`;

const FRAG_TURBULENCE = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_octaves, u_phase, u_speed, u_strength, u_axis, u_time, u_detailZoom;
float turbulence(vec2 p) {
  float sum=0.0, weight=0.5, norm=0.0, frequency=1.0;
  for (int i=0;i<10;i++) {
    if (float(i)>=u_octaves) break;
    float t=u_time*u_speed*frequency;
    float a=sin((p.x*frequency+p.y*frequency*0.73)*6.28318+u_phase+t);
    float b=cos((p.y*frequency-p.x*frequency*0.61)*6.28318-u_phase*0.7+t*0.83);
    sum+=abs(a*b)*weight; norm+=weight; weight*=0.5; frequency*=2.0;
  }
  return norm>0.0 ? sum/norm : 0.0;
}
void main(){
  // Keep the turbulence fields axis-aligned: X displacement varies only across Y,
  // and Y displacement varies only across X (never a baked-in 45 degree vector).
  float tx=turbulence(vec2(2.17,v_texCoord.y*4.0*u_detailZoom))-0.5;
  float ty=turbulence(vec2(v_texCoord.x*4.0*u_detailZoom,1.91))-0.5;
  float amount=u_strength*0.01;
  vec2 offset;
  if(u_axis<0.5) offset=vec2(tx,ty)*amount;
  else if(u_axis<1.5) offset=vec2(tx*amount,0.0);
  else offset=vec2(0.0,ty*amount);
  gl_FragColor=texture2D(u_image,clamp(v_texCoord-offset,0.0,1.0));
}
`;
const FRAG_WAVE_INNER = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_freq;
uniform float u_amp;
uniform float u_speed;
uniform float u_angle;
uniform float u_warpAngle;
uniform float u_time;
uniform float u_trig;
float trigVal(float a, float fn) {
  float s  = sin(a);
  float c  = cos(a);
  float sv = max(abs(s), 0.0001) * (s < 0.0 ? -1.0 : 1.0);
  float cv = max(abs(c), 0.0001) * (c < 0.0 ? -1.0 : 1.0);
  float t  = clamp(s / cv, -8.0, 8.0);
  float ct = clamp(c / sv, -8.0, 8.0);
  float sc = clamp(1.0 / sv, -8.0, 8.0);
  float se = clamp(1.0 / cv, -8.0, 8.0);
  float r  = s;
  r = mix(r, c,  step(0.5, fn));
  r = mix(r, t,  step(1.5, fn));
  r = mix(r, ct, step(2.5, fn));
  r = mix(r, sc, step(3.5, fn));
  r = mix(r, se, step(4.5, fn));
  return r;
}
void main(){
  vec2 uv = v_texCoord;
  float warp = radians(u_warpAngle), wc = cos(warp), ws = sin(warp);
  vec2 centered = uv - vec2(0.5);
  vec2 waveUV = vec2(wc * centered.x - ws * centered.y, ws * centered.x + wc * centered.y) + vec2(0.5);
  float dist = length(uv - vec2(0.5));
  float radius = 0.5;
  float falloff = dist < radius ? (cos(dist / radius * 3.14159265) + 1.0) * 0.5 : 0.0;
  float phase = u_time * u_speed;
  float dx = u_amp * (trigVal(waveUV.y * u_freq * 6.28318 + phase, u_trig)
                    + 0.5 * trigVal(waveUV.x * u_freq * 3.14159 + phase * 0.7, u_trig)) * falloff;
  float dy = u_amp * (trigVal(waveUV.x * u_freq * 6.28318 + phase * 1.3, u_trig)
                    + 0.5 * trigVal(waveUV.y * u_freq * 3.14159 + phase, u_trig)) * falloff;
  float a = radians(u_angle), c = cos(a), s = sin(a);
  vec2 displacement = vec2(c * dx - s * dy, s * dx + c * dy);
  vec2 warped = waveUV - displacement;
  vec2 warpedOffset = warped - vec2(0.5);
  uv = vec2(wc * warpedOffset.x + ws * warpedOffset.y, -ws * warpedOffset.x + wc * warpedOffset.y) + vec2(0.5);
  uv = clamp(uv, 0.0, 1.0);
  gl_FragColor = texture2D(u_image, uv);
}`;

const FRAG_FISHEYE = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_amount;
uniform float u_centerX;
uniform float u_centerY;
uniform float u_radiusWidth;
uniform float u_radiusHeight;
void main(){
  vec2 center = vec2(u_centerX, u_centerY);
  vec2 radii = max(vec2(u_radiusWidth, u_radiusHeight), vec2(0.001));
  vec2 uv = v_texCoord - center;
  vec2 scaled = uv / radii;
  float dist = length(scaled);
  if(dist > 0.0 && dist < 1.0){
    float falloff = (cos(dist * 3.14159265) + 1.0) * 0.5;
    scaled -= normalize(scaled) * (u_amount / 100.0) * falloff * dist;
    uv = scaled * radii;
  }
  gl_FragColor = texture2D(u_image, clamp(uv + center, 0.0, 1.0));
}`;

const FRAG_SPHERE = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_amount;
uniform float u_centerX;
uniform float u_centerY;
uniform float u_radiusWidth;
uniform float u_radiusHeight;
void main(){
  vec2 center = vec2(u_centerX, u_centerY);
  vec2 radii = max(vec2(u_radiusWidth, u_radiusHeight), vec2(0.001));
  vec2 uv = v_texCoord - center;
  vec2 spherePos = uv / radii;
  float dist = length(spherePos);
  if(dist < 1.0 && dist > 0.0){
    float curved = sin(dist * 1.5707963);
    float strength = clamp(abs(u_amount) / 100.0, 0.0, 1.0);
    float targetRadius = u_amount < 0.0 ? (2.0 * dist - curved) : curved;
    float radius = mix(dist, targetRadius, strength);
    uv = spherePos * (radius / dist) * radii;
  }
  gl_FragColor = texture2D(u_image, clamp(center + uv, 0.0, 1.0));
}`;

const FRAG_CYLINDER = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_amount;
uniform float u_width;
uniform float u_angle;
void main(){
  float a = radians(u_angle), c = cos(a), s = sin(a);
  vec2 centered = v_texCoord - vec2(0.5);
  vec2 local = vec2(c * centered.x + s * centered.y, -s * centered.x + c * centered.y);
  float bend = clamp(u_amount / 100.0, 0.0, 1.0);
  float thetaMax = bend * 1.35;
  float regionWidth = max(u_width / 100.0, 0.01);
  float screenX = local.x * 2.0 / regionWidth;
  if (thetaMax > 0.001 && abs(screenX) <= 1.0) {
    float theta = asin(clamp(screenX * sin(thetaMax), -0.999, 0.999));
    local.x = 0.5 * regionWidth * theta / thetaMax;
  }
  vec2 warped = vec2(c * local.x - s * local.y, s * local.x + c * local.y) + vec2(0.5);
  gl_FragColor = texture2D(u_image, clamp(warped, 0.0, 1.0));
}`;

const FRAG_SWIRL = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_strength;
uniform float u_centerX;
uniform float u_centerY;
uniform float u_radiusWidth;
uniform float u_radiusHeight;
void main(){
  vec2 center = vec2(u_centerX, u_centerY);
  vec2 radii = max(vec2(u_radiusWidth, u_radiusHeight), vec2(0.001));
  vec2 uv = (v_texCoord - center) / radii;
  float dist = length(uv);
  if(dist < 1.0){
    float pct = 1.0 - dist;
    float angle = (u_strength / 100.0) * pct * pct * 6.28318;
    float s = sin(angle), c = cos(angle);
    uv = mat2(c, -s, s, c) * uv;
  }
  gl_FragColor = texture2D(u_image, clamp(uv * radii + center, 0.0, 1.0));
}`;

const FRAG_MIRROR = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_angle;
uniform float u_aspect;
uniform float u_x;
uniform float u_y;
void main(){
  vec2 uv = v_texCoord - vec2(u_x, u_y);
  uv.x *= u_aspect;
  float rad = radians(u_angle);
  float s = sin(rad), c = cos(rad);
  vec2 ruv = vec2(c*uv.x + s*uv.y, -s*uv.x + c*uv.y);
  ruv.x = -abs(ruv.x);
  vec2 back = vec2(c*ruv.x - s*ruv.y, s*ruv.x + c*ruv.y);
  back.x /= u_aspect;
  vec2 finalUv = back + vec2(u_x, u_y);
  if (finalUv.x < 0.0 || finalUv.x > 1.0 || finalUv.y < 0.0 || finalUv.y > 1.0) {
    gl_FragColor = vec4(0.0);
  } else {
    gl_FragColor = texture2D(u_image, finalUv);
  }
}`;

const FRAG_HFLIP = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_enabled;
void main(){
  vec2 uv = v_texCoord;
  if(u_enabled > 0.5) uv.x = 1.0 - uv.x;
  gl_FragColor = texture2D(u_image, uv);
}`;

const FRAG_VFLIP = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_enabled;
void main(){
  vec2 uv = v_texCoord;
  if(u_enabled > 0.5) uv.y = 1.0 - uv.y;
  gl_FragColor = texture2D(u_image, uv);
}`;

const FRAG_OFFSET = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_offsetX; uniform float u_offsetY;
void main(){
  vec2 uv = v_texCoord;
  uv.x = fract(uv.x - u_offsetX);
  uv.y = fract(uv.y - u_offsetY);
  gl_FragColor = texture2D(u_image, uv);
}`;

const FRAG_SCROLL = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_speedX; uniform float u_speedY; uniform float u_time;
void main(){
  vec2 uv = v_texCoord;
  uv.x = fract(uv.x - u_speedX * u_time);
  uv.y = fract(uv.y - u_speedY * u_time);
  gl_FragColor = texture2D(u_image, uv);
}`;

const FRAG_STRETCH = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_stretchX;
uniform float u_stretchY;
uniform float u_edgeMode;
void main(){
  vec2 uv = (v_texCoord - 0.5) / max(vec2(u_stretchX, u_stretchY), 0.001) + 0.5;
  if (u_edgeMode > 1.5) {
    uv = fract(uv);
  } else if (u_edgeMode > 0.5) {
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
      gl_FragColor = vec4(0.0);
      return;
    }
  } else {
    uv = clamp(uv, 0.0, 1.0);
  }
  gl_FragColor = texture2D(u_image, uv);
}`;

const FRAG_ROTATE = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_angle;
uniform float u_aspect;
void main(){
  vec2 uv = v_texCoord - 0.5;
  uv.x *= u_aspect;
  float rad = radians(u_angle);
  float s = sin(rad), c = cos(rad);
  vec2 ruv = vec2(c*uv.x - s*uv.y, s*uv.x + c*uv.y);
  ruv.x /= u_aspect;
  vec2 finalUv = ruv + 0.5;
  if (finalUv.x < 0.0 || finalUv.x > 1.0 || finalUv.y < 0.0 || finalUv.y > 1.0) {
    gl_FragColor = vec4(0.0);
  } else {
    gl_FragColor = texture2D(u_image, finalUv);
  }
}`;

const FRAG_AVS_ROTATION = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_angle;
uniform float u_aspect;
void main(){
  vec2 p = v_texCoord - 0.5;
  p.x *= u_aspect;
  float rad = radians(u_angle);
  float s = sin(rad), c = cos(rad);
  float boundsX = abs(c) * u_aspect + abs(s);
  float boundsY = abs(s) * u_aspect + abs(c);
  // Scale the rotated frame to the largest size that keeps every source edge visible.
  float fit = min(1.0, min(u_aspect / max(boundsX, 0.0001), 1.0 / max(boundsY, 0.0001)));
  vec2 rotated = vec2(c * p.x - s * p.y, s * p.x + c * p.y) / fit;
  rotated.x /= u_aspect;
  vec2 sourceUv = rotated + 0.5;
  if (sourceUv.x < 0.0 || sourceUv.x > 1.0 || sourceUv.y < 0.0 || sourceUv.y > 1.0) {
    gl_FragColor = vec4(0.0);
  } else {
    gl_FragColor = texture2D(u_image, sourceUv);
  }
}`;

const FRAG_INVERT = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_red; uniform float u_green; uniform float u_blue;
void main(){
  vec4 col = texture2D(u_image, v_texCoord);
  float r = u_red   > 0.5 ? 1.0 - col.r : col.r;
  float g = u_green > 0.5 ? 1.0 - col.g : col.g;
  float b = u_blue  > 0.5 ? 1.0 - col.b : col.b;
  gl_FragColor = vec4(r, g, b, col.a);
}`;

const FRAG_SOLARIZE = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_threshold;
uniform float u_red; uniform float u_green; uniform float u_blue;
void main(){
  vec4 col = texture2D(u_image, v_texCoord);
  float t = clamp(u_threshold, 0.0, 1.0);
  float r = (u_red   > 0.5 && col.r > t) ? 1.0 - col.r : col.r;
  float g = (u_green > 0.5 && col.g > t) ? 1.0 - col.g : col.g;
  float b = (u_blue  > 0.5 && col.b > t) ? 1.0 - col.b : col.b;
  gl_FragColor = vec4(r, g, b, col.a);
}`;

const FRAG_GRADIENTMAP = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform vec4 u_gmColors[8];
uniform float u_gmPos[8];
uniform float u_gmCount;
uniform float u_mix;
void main(){
  vec4 col = texture2D(u_image, v_texCoord);
  float lum = clamp(dot(col.rgb, vec3(0.299, 0.587, 0.114)), 0.0, 1.0);
  int n = int(u_gmCount + 0.5);
  vec4 mapped = u_gmColors[0];
  for (int i = 0; i < 7; i++) {
    if (i + 1 >= n) break;
    float p0 = u_gmPos[i];
    float p1 = u_gmPos[i + 1];
    if (lum >= p1) {
      mapped = u_gmColors[i + 1];
    } else if (lum > p0) {
      float t = (lum - p0) / max(p1 - p0, 0.0001);
      mapped = mix(u_gmColors[i], u_gmColors[i + 1], t);
    }
  }
  float effectAlpha = clamp(mapped.a * u_mix / 100.0, 0.0, 1.0);
  float outAlpha = effectAlpha + col.a * (1.0 - effectAlpha);
  vec3 outRgb = outAlpha > 0.0
    ? (mapped.rgb * effectAlpha + col.rgb * col.a * (1.0 - effectAlpha)) / outAlpha
    : vec3(0.0);
  gl_FragColor = vec4(outRgb, outAlpha);
}`;

const FRAG_REMAP = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform vec3 u_rMix;
uniform vec3 u_gMix;
uniform vec3 u_bMix;
void main(){
  vec4 col = texture2D(u_image, v_texCoord);
  float r = dot(col.rgb, u_rMix);
  float g = dot(col.rgb, u_gMix);
  float b = dot(col.rgb, u_bMix);
  gl_FragColor = vec4(r, g, b, col.a);
}`;

const FRAG_LUT = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform sampler2D u_lut;
uniform float u_lutSize;
void main(){
  vec4 col = texture2D(u_image, v_texCoord);
  float size = max(u_lutSize, 2.0);
  float sliceSize = 1.0 / size;
  float slicePixelSize = sliceSize / size;
  float sliceInnerSize = slicePixelSize * (size - 1.0);
  float zSlice0 = min(floor(col.b * (size - 1.0)), size - 1.0);
  float zSlice1 = min(zSlice0 + 1.0, size - 1.0);
  float xOffset = slicePixelSize * 0.5 + col.r * sliceInnerSize;
  float s0 = xOffset + zSlice0 * sliceSize;
  float s1 = xOffset + zSlice1 * sliceSize;
  float yOffset = (0.5 + col.g * (size - 1.0)) / size;
  vec4 c0 = texture2D(u_lut, vec2(s0, yOffset));
  vec4 c1 = texture2D(u_lut, vec2(s1, yOffset));
  float zBlend = fract(col.b * (size - 1.0));
  vec3 result = mix(c0.rgb, c1.rgb, zBlend);
  gl_FragColor = vec4(result, col.a);
}`;

const FRAG_SATURATION = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_amount;
void main(){
  vec4 col = texture2D(u_image, v_texCoord);
  float gray = dot(col.rgb, vec3(0.299, 0.587, 0.114));
  float factor = 1.0 + (u_amount / 100.0);
  vec3 result = mix(vec3(gray), col.rgb, factor);
  gl_FragColor = vec4(clamp(result, 0.0, 1.0), col.a);
}`;

const FRAG_HSL_ADJUST = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_amount;
vec3 rgb2hsv(vec3 c){
  vec4 K=vec4(0.,-1./3.,2./3.,-1.);
  vec4 p=mix(vec4(c.bg,K.wz),vec4(c.gb,K.xy),step(c.b,c.g));
  vec4 q=mix(vec4(p.xyw,c.r),vec4(c.r,p.yzx),step(p.x,c.r));
  float d=q.x-min(q.w,q.y); float e=1e-10;
  return vec3(abs(q.z+(q.w-q.y)/(6.*d+e)),d/(q.x+e),q.x);
}
vec3 hsv2rgb(vec3 c){
  vec4 K=vec4(1.,2./3.,1./3.,3.);
  vec3 p=abs(fract(c.xxx+K.xyz)*6.-K.www);
  return c.z*mix(K.xxx,clamp(p-K.xxx,0.,1.),c.y);
}
void main(){
  vec4 col = texture2D(u_image, v_texCoord);
  float amount = clamp(u_amount, 0.0, 1.0);
  float degrees = amount <= 0.5 ? amount * 360.0
    : (amount <= 0.64 ? 180.0 + (amount - 0.5) * (60.0 / 0.14)
    : 240.0 + (amount - 0.64) * (120.0 / 0.36));
  vec3 hsv = rgb2hsv(col.rgb);
  hsv.x = fract(hsv.x + degrees / 360.0);
  gl_FragColor = vec4(hsv2rgb(hsv), col.a);
}`;

const FRAG_CURVES = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform sampler2D u_lut;
void main(){
  vec4 c = texture2D(u_image, v_texCoord);
  float r = texture2D(u_lut, vec2(c.r, 0.5)).r;
  float g = texture2D(u_lut, vec2(c.g, 0.5)).g;
  float b = texture2D(u_lut, vec2(c.b, 0.5)).b;
  gl_FragColor = vec4(r, g, b, c.a);
}`;

const FRAG_HUE2 = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_angle;
void main(){
  vec4 col = texture2D(u_image, v_texCoord);
  float y = 0.299 * col.r + 0.587 * col.g + 0.114 * col.b;
  float u = -0.147 * col.r - 0.289 * col.g + 0.436 * col.b;
  float v =  0.615 * col.r - 0.515 * col.g - 0.100 * col.b;
  float rad = radians(u_angle);
  float c = cos(rad), s = sin(rad);
  float u2 = u * c - v * s;
  float v2 = u * s + v * c;
  float r = y + 1.140 * v2;
  float g = y - 0.395 * u2 - 0.581 * v2;
  float b = y + 2.032 * u2;
  gl_FragColor = vec4(clamp(vec3(r, g, b), 0.0, 1.0), col.a);
}`;

const FRAG_MEGA_HUE_CYCLE = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_time;
uniform float u_speed;
uniform float u_axis;
uniform float u_mode;
vec3 rgb2hsv(vec3 c){
  vec4 K=vec4(0.,-1./3.,2./3.,-1.);
  vec4 p=mix(vec4(c.bg,K.wz),vec4(c.gb,K.xy),step(c.b,c.g));
  vec4 q=mix(vec4(p.xyw,c.r),vec4(c.r,p.yzx),step(p.x,c.r));
  float d=q.x-min(q.w,q.y);
  return vec3(abs(q.z+(q.w-q.y)/(6.*d+1e-10)),d/(q.x+1e-10),q.x);
}
vec3 hsv2rgb(vec3 c){
  vec4 K=vec4(1.,2./3.,1./3.,3.);
  vec3 p=abs(fract(c.xxx+K.xyz)*6.-K.www);
  return c.z*mix(K.xxx,clamp(p-K.xxx,0.,1.),c.y);
}
void main(){
  vec4 col=texture2D(u_image,v_texCoord);
  float axisPosition=mix(v_texCoord.x,v_texCoord.y,u_axis);
  float radialPosition=length((v_texCoord-vec2(0.5))*2.0);
  float spatialShift=mix(axisPosition,radialPosition,step(0.5,u_mode));
  spatialShift*=1.0-step(1.5,u_mode);
  vec3 hsv=rgb2hsv(col.rgb);
  hsv.x=fract(hsv.x+spatialShift+u_time*u_speed);
  gl_FragColor=vec4(hsv2rgb(hsv),col.a);
}`;

const FRAG_BRIGHTNESS = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_amount;
void main(){
  vec4 col = texture2D(u_image, v_texCoord);
  vec3 result = col.rgb + (u_amount / 100.0);
  gl_FragColor = vec4(clamp(result, 0.0, 1.0), col.a);
}`;

const FRAG_THRESHOLD = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_strength;
void main(){
  vec4 col = texture2D(u_image, v_texCoord);
  float luminance = dot(col.rgb, vec3(0.299, 0.587, 0.114));
  vec3 thresholded = luminance >= 0.5 ? vec3(1.0) : vec3(0.0);
  vec3 result = mix(col.rgb, thresholded, clamp(u_strength / 100.0, 0.0, 1.0));
  gl_FragColor = vec4(result, col.a);
}`;

const FRAG_COLOR_EXCHANGE = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform vec3 u_fromColor;
uniform vec3 u_toColor;
uniform float u_threshold;
uniform float u_smoothness;
void main(){
  vec4 col = texture2D(u_image, v_texCoord);
  float distanceToTarget = distance(col.rgb, u_fromColor);
  float tolerance = clamp(u_threshold, 0.0, 100.0) / 100.0 * 1.7320508;
  float feather = clamp(u_smoothness, 0.0, 100.0) / 100.0 * 0.35;
  float mask = 1.0 - smoothstep(tolerance, tolerance + feather + 0.00001, distanceToTarget);
  vec3 result = mix(col.rgb, u_toColor, mask);
  gl_FragColor = vec4(result, col.a);
}`;

const FRAG_GAIN = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_gain;
void main(){
  vec4 col = texture2D(u_image, v_texCoord);
  gl_FragColor = vec4(clamp(col.rgb * max(u_gain, 0.0), 0.0, 1.0), col.a);
}`;

const FRAG_GAMMA = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_gamma;
void main(){
  vec4 col = texture2D(u_image, v_texCoord);
  vec3 corrected = pow(clamp(col.rgb, 0.0, 1.0), vec3(1.0 / max(u_gamma, 0.01)));
  gl_FragColor = vec4(corrected, col.a);
}`;

const FRAG_CONTRAST = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_amount;
void main(){
  vec4 col = texture2D(u_image, v_texCoord);
  float factor = 1.0 + (u_amount / 100.0);
  vec3 result = (col.rgb - vec3(0.5)) * factor + vec3(0.5);
  gl_FragColor = vec4(clamp(result, 0.0, 1.0), col.a);
}`;

const FRAG_LENSCORRECTION = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_k1;
uniform float u_k2;
void main(){
  vec2 center = vec2(0.5);
  vec2 uv = v_texCoord - center;
  float r2 = dot(uv, uv) * 4.0;
  float factor = 1.0 + u_k1 * r2 + u_k2 * r2 * r2;
  vec2 newUv = center + uv * factor;
  if (newUv.x < 0.0 || newUv.x > 1.0 || newUv.y < 0.0 || newUv.y > 1.0) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
  } else {
    gl_FragColor = texture2D(u_image, newUv);
  }
}`;

const FRAG_GM91DEFORM = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_aspect;
uniform float u_strength;
#define PI 3.14159265358979
void main(){
  vec2 uv   = v_texCoord;
  float u   = uv.x;
  float vf  = 1.0 - uv.y;
  float du  = u  - 0.5;
  float dv  = vf - 0.5;
  float lerpV = 0.836 - 0.164 * vf;
  float lerpU = 0.88 + 0.12 * sin(u * PI);
  float sx = 0.5
           + (du / lerpV) / 1.22
           + dv * (-0.136 / u_aspect)
           + 0.188 * dv * dv
           - 0.025;
  float sy = 0.5
           + (dv / 1.27) / lerpU
           - 0.056 * du * du
           + du * 0.12 * u_aspect;
  vec2 sampleUV = mix(v_texCoord, vec2(sx, 1.0 - sy), clamp(u_strength / 100.0, 0.0, 1.0));
  if (sampleUV.x < 0.0 || sampleUV.x > 1.0 ||
      sampleUV.y < 0.0 || sampleUV.y > 1.0) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 0.0);
  } else {
    gl_FragColor = texture2D(u_image, sampleUV);
  }
}`;

const FRAG_GM89DEFORM = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_aspect;
uniform float u_strength;
#define PI 3.14159265358979
void main(){
  vec2 uv = v_texCoord;
  // HFlip -> GM91Deform -> HFlip. Feed GM91 the horizontally flipped
  // coordinates, then flip its sampled source coordinates back.
  float u = 1.0 - uv.x;
  float vf = 1.0 - uv.y;
  float du = u - 0.5;
  float dv = vf - 0.5;
  float lerpV = 0.836 - 0.164 * vf;
  float lerpU = 0.88 + 0.12 * sin(u * PI);
  float sx = 0.5 + (du / lerpV) / 1.22 + dv * (-0.136 / u_aspect)
           + 0.188 * dv * dv - 0.025;
  float sy = 0.5 + (dv / 1.27) / lerpU - 0.056 * du * du
           + du * 0.12 * u_aspect;
  vec2 sampleUV = mix(v_texCoord, vec2(1.0 - sx, 1.0 - sy), clamp(u_strength / 100.0, 0.0, 1.0));
  if (sampleUV.x < 0.0 || sampleUV.x > 1.0 ||
      sampleUV.y < 0.0 || sampleUV.y > 1.0) {
    gl_FragColor = vec4(0.0);
  } else {
    gl_FragColor = texture2D(u_image, sampleUV);
  }
}
`;

const FRAG_DISPMAP = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform sampler2D u_lut;
uniform float u_scaleX;
uniform float u_scaleY;
uniform float u_edgeMode;
uniform float u_keepCenter;
void main(){
  vec2 uv  = v_texCoord;
  vec4 map = texture2D(u_lut, uv);
  float dx = map.r;
  float dy = map.g;
  if (u_keepCenter > 0.5) { dx -= 0.5; dy -= 0.5; }
  vec2 src = uv + vec2(dx * u_scaleX, dy * u_scaleY);
  if (u_edgeMode > 1.5) {
    src = fract(src);
  } else if (u_edgeMode > 0.5) {
    if (src.x < 0.0 || src.x > 1.0 || src.y < 0.0 || src.y > 1.0) {
      gl_FragColor = vec4(0.0); return;
    }
  } else {
    src = clamp(src, 0.0, 1.0);
  }
  gl_FragColor = texture2D(u_image, src);
}`;
const FRAG_HEIGHTMAP = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform sampler2D u_lut;
uniform float u_amplitude;
uniform float u_elevation;
uniform float u_heightScale;
uniform float u_smoothness;
float heightAt(vec2 uv, vec2 blur) {
  vec2 p = clamp(uv, 0.0, 1.0);
  float c = dot(texture2D(u_lut, p).rgb, vec3(0.299, 0.587, 0.114));
  if (u_smoothness < 0.001) return c;
  vec2 r = blur * u_smoothness;
  float n = dot(texture2D(u_lut, clamp(p + vec2(r.x,0.0),0.0,1.0)).rgb, vec3(0.299,0.587,0.114));
  float s = dot(texture2D(u_lut, clamp(p - vec2(r.x,0.0),0.0,1.0)).rgb, vec3(0.299,0.587,0.114));
  float e = dot(texture2D(u_lut, clamp(p + vec2(0.0,r.y),0.0,1.0)).rgb, vec3(0.299,0.587,0.114));
  float w = dot(texture2D(u_lut, clamp(p - vec2(0.0,r.y),0.0,1.0)).rgb, vec3(0.299,0.587,0.114));
  return (c*4.0+n+s+e+w)/8.0;
}
void main(){
  vec2 texel = vec2(1.0 / 1024.0);
  vec2 blurRadius = vec2(0.035);
  float hx = heightAt(v_texCoord + vec2(texel.x,0.0), blurRadius) - heightAt(v_texCoord - vec2(texel.x,0.0), blurRadius);
  float hy = heightAt(v_texCoord + vec2(0.0,texel.y), blurRadius) - heightAt(v_texCoord - vec2(0.0,texel.y), blurRadius);
  vec2 shift = vec2(hx, hy) * u_amplitude * u_heightScale * 0.025;
  vec4 col = texture2D(u_image, clamp(v_texCoord - shift, 0.0, 1.0));
  float angle = radians(u_elevation);
  vec3 normal = normalize(vec3(-hx * u_heightScale * 3.0, -hy * u_heightScale * 3.0, 1.0));
  vec3 light = normalize(vec3(cos(angle), sin(angle), 0.8));
  float shade = 0.72 + 0.42 * max(dot(normal, light), 0.0);
  gl_FragColor = vec4(clamp(col.rgb * shade, 0.0, 1.0), col.a);
}
`;

const FRAG_RIPPLE = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_amp;
uniform float u_freq;
uniform float u_phase;
uniform float u_x;
uniform float u_y;
uniform float u_speed;
uniform float u_time;
uniform float u_aspect;
void main(){
  vec2 center = vec2(u_x, u_y);
  vec2 p  = v_texCoord - center;
  vec2 ap = vec2(p.x * u_aspect, p.y);
  float dist = length(ap);
  float wave = sin(dist * u_freq * 6.28318 - u_time * u_speed + u_phase * 6.28318);
  vec2 dir = dist > 1e-5 ? ap / dist : vec2(0.0);
  vec2 displacement = vec2(dir.x / u_aspect, dir.y) * wave * u_amp;
  vec2 uv = v_texCoord + displacement;
  gl_FragColor = texture2D(u_image, clamp(uv, 0.0, 1.0));
}`;

const FRAG_SHAKE = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_strength;
uniform float u_rotate;
uniform float u_shakeX;
uniform float u_shakeY;
uniform float u_time;
float hash(float n){ return fract(sin(n) * 43758.5453123); }
void main(){
  float t = floor(u_time * 40.0);
  vec2 rnd = vec2(hash(t * 1.3), hash(t * 2.7));
  vec2 uv = v_texCoord;
  uv.x += (rnd.x - 0.5) * u_strength * 0.01 * u_shakeX;
  uv.y += (rnd.y - 0.5) * u_strength * 0.01 * u_shakeY;
  vec2 c = vec2(0.5);
  uv -= c;
  float ang = 0.0;
  if (u_rotate > 0.5) ang = (hash(t * 3.1) - 0.5) * u_strength * 0.01;
  float s = sin(ang), co = cos(ang);
  uv = mat2(co, -s, s, co) * uv;
  uv += c;
  gl_FragColor = texture2D(u_image, clamp(uv, 0.0, 1.0));
}`;

const FRAG_SPLIT = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;   // accumulated effect frame (base)
uniform sampler2D u_source;  // normal (unfiltered) video layer
uniform float u_dir;
void main(){
  vec2 uv = v_texCoord;
  bool normalSide;
  if (u_dir < 0.5) {              // Left: normal layer cut on the left 50%
    normalSide = uv.x < 0.5;
  } else if (u_dir < 1.5) {       // Right: normal layer cut on the right 50%
    normalSide = uv.x >= 0.5;
  } else if (u_dir < 2.5) {       // Up: normal layer cut on the top 50%
    normalSide = uv.y < 0.5;
  } else {                        // Down: normal layer cut on the bottom 50%
    normalSide = uv.y >= 0.5;
  }
  // Add the normal video layer on top, cut at the split position; the other
  // half keeps the effect.
  vec3 col = normalSide
    ? texture2D(u_source, uv).rgb
    : texture2D(u_image, uv).rgb;
  gl_FragColor = vec4(col, 1.0);
}`;

const FRAG_ZOOMBLUR = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_strength;
uniform float u_samples;
uniform float u_x;
uniform float u_y;
uniform float u_aspect;
void main(){
  vec2 center = vec2(u_x, u_y);
  vec2 p  = v_texCoord - center;
  vec2 ap = vec2(p.x * u_aspect, p.y);
  float r = length(ap);
  vec2 dir = r > 1e-5 ? vec2(p.x * u_aspect, p.y) / r / vec2(u_aspect, 1.0) : vec2(0.0);
  int N = int(clamp(u_samples, 1.0, 100.0) + 0.5);
  float denom = max(float(N - 1), 1.0);
  float maxR = clamp(u_strength / 100.0, 0.0, 0.95);
  vec4 acc = vec4(0.0);
  for (int i = 0; i < 100; i++) {
    if (i >= N) break;
    float k = float(i) / denom;
    vec2 sUv = center + dir * r * (1.0 - k * maxR);
    acc += texture2D(u_image, sUv);
  }
  gl_FragColor = acc / float(N);
}`;

const FRAG_INSECTVISION = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_rotation; // degrees
uniform float u_lensSize; // hex circumradius (fraction of image)
uniform float u_zoom;     // magnification inside each lens
uniform float u_bulge;    // iris bulge (convex lens curvature)
vec2 rotP(vec2 p, float a){
  float c = cos(a), s = sin(a);
  return vec2(p.x*c - p.y*s, p.x*s + p.y*c);
}
float rnd(float x){ return floor(x + 0.5); }
vec2 hexRound(vec2 h){
  float q = h.x, r = h.y;
  float rx = rnd(q), ry = rnd(r);
  float rz = rnd(-q - r);
  float xd = abs(rx - q), yd = abs(ry - r), zd = abs(rz - (-q - r));
  if (xd > yd && xd > zd) rx = -ry - rz;
  else if (yd > zd) ry = -rx - rz;
  return vec2(rx, ry);
}
void main(){
  float size = max(u_lensSize, 1e-4); // hex circumradius in UV
  float a = radians(u_rotation);
  vec2 p = v_texCoord - 0.5;
  vec2 g = rotP(p, a); // rotate the whole compound-eye grid

  // Axial -> find nearest hexagon center (pointy-top regular hex tiling).
  float r = g.y / (size * 1.5);
  float q = g.x / (size * 1.7320508) - r * 0.5;
  vec2 hr = hexRound(vec2(q, r));
  vec2 c  = vec2(size * 1.7320508 * (hr.x + hr.y * 0.5), size * 1.5 * hr.y);

  vec2 local = g - c;
  float d    = length(local);
  vec2 dir   = d > 1e-6 ? normalize(local) : vec2(0.0);
  float k    = clamp(d / size, 0.0, 1.0); // 1.0 = hex corner

  // Iris bulge: push outward toward the lens rim (hexagonal lens keeps its shape).
  float bl = max(u_bulge, 0.0) * size * k * k;
  vec2 sp  = c + local * max(u_zoom, 0.0) + dir * bl;

  vec2 out_p = rotP(sp, -a);
  vec2 uv    = out_p + 0.5;
  gl_FragColor = texture2D(u_image, uv);
}`;

const FRAG_TVSIM = `
precision mediump float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform sampler2D u_rollingBarImage;
uniform float u_amp;        // Line Sync Amp      0.0 - 2.0
uniform float u_octaves;    // Octaves            2 - 10
uniform float u_scanlines;  // 0 or 1 toggle (Scanlines)
uniform float u_edgeMode;  // 0 clamp, 1 transparent, 2 tile
uniform float u_rollingBar;
uniform float u_rollingOpacity;
uniform float u_rollingPhase;
uniform float u_aspect;
uniform float u_time;
uniform float u_height;
uniform float u_detailZoom;
uniform float u_scanlineZoom;

float hash(vec2 p){
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}
float vnoise(vec2 p){
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
float fbm(vec2 p){
  float v = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 5; i++) {
    v += amp * vnoise(p);
    p = p * 2.0 + vec2(13.7, 7.1);
    amp *= 0.5;
  }
  return v;
}
void main(){
  vec2 uv = v_texCoord;
  // --- Line Sync (Vegas Pro TV Simulator) ---
  // A natural, noise-driven tear across the FULL frame — heavy fractal
  // octaves dominate so each scan line distorts ragged and organic, with only
  // a faint sine glide keeping the whole thing from looking random static.
  float cy = uv.y - 0.5;                 // position above/below the frame center
  // Natural line noise: several octaves racing at different scales&speeds.
  // The number of octaves is user-controlled (Octaves slider, 2-10).
  float n = 0.0;
  float scale = 6.0 * u_detailZoom;
  float speed = 16.0;
  float amp   = 0.6;
  for (int i = 0; i < 10; i++) {
    if (float(i) >= u_octaves) break;
    n += amp * (vnoise(vec2(uv.y * scale, u_time * speed + 3.7 * float(i + 1))) - 0.5);
    scale *= 2.0;
    speed  *= 1.4 + 0.4 * vnoise(vec2(3.7, float(i)));
    amp *= 0.62;
  }
  float wave = n;
  float disp = wave * u_amp * 0.16;
  uv.x += disp;
  bool transparentSample = false;
  if (u_edgeMode < 0.5) {
    uv = clamp(uv, 0.0, 1.0);
  } else if (u_edgeMode < 1.5) {
    transparentSample = uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0;
  } else {
    uv = fract(uv);
  }
  vec4 col = transparentSample ? vec4(0.0) : texture2D(u_image, uv);
  // --- Scanlines toggle: darken alternate horizontal lines ---
  if (u_scanlines > 0.5) {
    float lines = max(u_height * 0.5 * u_scanlineZoom, 1.0);
    float scan  = 0.5 + 0.5 * sin(uv.y * 3.14159265 * lines);
    col.rgb *= 0.65 + 0.35 * scan;
  }
  if (u_rollingBar > 0.5) {
    // Select a real frame from the supplied GIF atlas; each frame is fit to frame height.
    float frameIndex = floor(u_rollingPhase * 80.0);
    float frameCol = mod(frameIndex, 8.0);
    float frameRow = 9.0 - floor(frameIndex / 8.0);
    float gifX = (v_texCoord.x - 0.5) * (u_aspect / (16.0 / 9.0)) + 0.5;
    vec3 bar = vec3(0.0);
    if (gifX >= 0.0 && gifX <= 1.0) {
      vec2 barUV = vec2((frameCol + gifX) / 8.0, (frameRow + v_texCoord.y) / 10.0);
      bar = texture2D(u_rollingBarImage, barUV).rgb;
    }
    float barOpacity = clamp(u_rollingOpacity, 0.0, 1.0);
    float mask = clamp(max(max(bar.r, bar.g), bar.b) * barOpacity, 0.0, 1.0);
    vec3 gainTwo = min(col.rgb * 2.0, vec3(1.0));
    col.rgb = mix(col.rgb, gainTwo, mask); // white mask doubles source brightness; black leaves it untouched
  }
  gl_FragColor = col;
}`;

function compileShader(src, type) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    console.error('Shader:', gl.getShaderInfoLog(s)); gl.deleteShader(s); return null;
  }
  return s;
}

function createProgram(vSrc, fSrc) {
  const v = compileShader(vSrc, gl.VERTEX_SHADER);
  const f = compileShader(fSrc, gl.FRAGMENT_SHADER);
  if (!v || !f) return null;
  const p = gl.createProgram();
  gl.attachShader(p, v); gl.attachShader(p, f); gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    console.error('Link:', gl.getProgramInfoLog(p)); gl.deleteProgram(p); return null;
  }
  return p;
}

let quadBuffer = null;
function initQuad() {
  quadBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
    -1,  -1,   0, 0,
     1,  -1,   1, 0,
    -1,   1,   0, 1,
     1,   1,   1, 1,
  ]), gl.STATIC_DRAW);
}

function bindQuad(prog) {
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
  const aPos = gl.getAttribLocation(prog, 'a_position');
  const aTex = gl.getAttribLocation(prog, 'a_texCoord');
  gl.enableVertexAttribArray(aPos); gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 16, 0);
  gl.enableVertexAttribArray(aTex); gl.vertexAttribPointer(aTex, 2, gl.FLOAT, false, 16, 8);
}

function initWebGL() {
  if (!gl) return;
  programs.passthrough = createProgram(VERT_SRC, FRAG_PASSTHROUGH);
  programs.differenceReverse = createProgram(VERT_SRC, FRAG_DIFFERENCE_REVERSE);
  programs.hue         = createProgram(VERT_SRC, FRAG_HUE);
  programs.wave        = createProgram(VERT_SRC, FRAG_WAVE);
  programs.nbfxWiggle = createProgram(VERT_SRC, FRAG_NBFX_WIGGLE);
  programs.turbulence = createProgram(VERT_SRC, FRAG_TURBULENCE);
  programs.waveInner   = createProgram(VERT_SRC, FRAG_WAVE_INNER);
  programs.fisheye     = createProgram(VERT_SRC, FRAG_FISHEYE);
  programs.sphere      = createProgram(VERT_SRC, FRAG_SPHERE);
  programs.cylinder     = createProgram(VERT_SRC, FRAG_CYLINDER);
  programs.swirl       = createProgram(VERT_SRC, FRAG_SWIRL);
  programs.invert      = createProgram(VERT_SRC, FRAG_INVERT);
  programs.mirror      = createProgram(VERT_SRC, FRAG_MIRROR);
  programs.hflip       = createProgram(VERT_SRC, FRAG_HFLIP);
  programs.vflip       = createProgram(VERT_SRC, FRAG_VFLIP);
  programs.remap       = createProgram(VERT_SRC, FRAG_REMAP);
  programs.solarize    = createProgram(VERT_SRC, FRAG_SOLARIZE);
  programs.gradientMap = createProgram(VERT_SRC, FRAG_GRADIENTMAP);
  programs.lutStealer  = createProgram(VERT_SRC, FRAG_LUT);
  programs.saturation  = createProgram(VERT_SRC, FRAG_SATURATION);
  programs.hslAdjust   = createProgram(VERT_SRC, FRAG_HSL_ADJUST);
  programs.curves      = createProgram(VERT_SRC, FRAG_CURVES);
  programs.hue2        = createProgram(VERT_SRC, FRAG_HUE2);
  programs.megaHueCycle = createProgram(VERT_SRC, FRAG_MEGA_HUE_CYCLE);
  programs.brightness  = createProgram(VERT_SRC, FRAG_BRIGHTNESS);
  programs.threshold   = createProgram(VERT_SRC, FRAG_THRESHOLD);
  programs.colorExchange = createProgram(VERT_SRC, FRAG_COLOR_EXCHANGE);
  programs.gain        = createProgram(VERT_SRC, FRAG_GAIN);
  programs.gamma       = createProgram(VERT_SRC, FRAG_GAMMA);
  programs.contrast    = createProgram(VERT_SRC, FRAG_CONTRAST);
  programs.lensCorrection = createProgram(VERT_SRC, FRAG_LENSCORRECTION);
  programs.offset      = createProgram(VERT_SRC, FRAG_OFFSET);
  programs.scroll      = createProgram(VERT_SRC, FRAG_SCROLL);
  programs.stretch     = createProgram(VERT_SRC, FRAG_STRETCH);
  programs.meshWarp    = createProgram(VERT_SRC, FRAG_MESH_WARP);
  programs.rotate       = createProgram(VERT_SRC, FRAG_ROTATE);
  programs.avsRotation = createProgram(VERT_SRC, FRAG_AVS_ROTATION);
  programs.gm91deform   = createProgram(VERT_SRC, FRAG_GM91DEFORM);
  programs.gm89deform   = createProgram(VERT_SRC, FRAG_GM89DEFORM);
  programs.dispmap      = createProgram(VERT_SRC, FRAG_DISPMAP);
  programs.polarDisplacement = createProgram(VERT_SRC, FRAG_POLAR_DISPLACEMENT);
  programs.polarMap = createProgram(VERT_SRC, FRAG_POLAR_MAP);
  programs.heightmap    = createProgram(VERT_SRC, FRAG_HEIGHTMAP);
  programs.ripple       = createProgram(VERT_SRC, FRAG_RIPPLE);
  programs.shake        = createProgram(VERT_SRC, FRAG_SHAKE);
  programs.split        = createProgram(VERT_SRC, FRAG_SPLIT);
  programs.zoombur      = createProgram(VERT_SRC, FRAG_ZOOMBLUR);
  programs.insectVision = createProgram(VERT_SRC, FRAG_INSECTVISION);
  programs.tvsim        = createProgram(VERT_SRC, FRAG_TVSIM);
  programs.overlay      = createProgram(VERT_SRC, FRAG_OVERLAY);
  programs.imageEffect   = createProgram(VERT_SRC, FRAG_IMAGE_EFFECT);
  programs.opacity      = createProgram(VERT_SRC, FRAG_OPACITY);
  initQuad();
  overlayQuadBuffer = gl.createBuffer();

  textures[0] = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, textures[0]);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
}

function createFBTex(w, h) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { fb, tex };
}

function setupFramebuffers(w, h) {
  if (framebuffers[0]) { gl.deleteFramebuffer(framebuffers[0]); gl.deleteFramebuffer(framebuffers[1]); }
  if (textures[1])     { gl.deleteTexture(textures[1]); gl.deleteTexture(textures[2]); }
  const a = createFBTex(w, h), b = createFBTex(w, h);
  framebuffers[0] = a.fb; textures[1] = a.tex;
  framebuffers[1] = b.fb; textures[2] = b.tex;
  if (opacityFramebuffer) gl.deleteFramebuffer(opacityFramebuffer);
  if (opacityTexture) gl.deleteTexture(opacityTexture);
  const opacityTarget = createFBTex(w, h);
  opacityFramebuffer = opacityTarget.fb;
  opacityTexture = opacityTarget.tex;
  if (reverseFrameTexture) gl.deleteTexture(reverseFrameTexture);
  reverseFrameTexture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, reverseFrameTexture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  reverseFrameTextureReady = false;
}

function setUniforms(prog, uniforms) {
  for (const [k, v] of Object.entries(uniforms)) {
    if (v && typeof v === 'object' && v.__fv === 4) {
      gl.uniform4fv(gl.getUniformLocation(prog, k), new Float32Array(v.data));
    } else if (v && typeof v === 'object' && v.__fv === 3) {
      gl.uniform3fv(gl.getUniformLocation(prog, k), new Float32Array(v.data));
    } else if (v && typeof v === 'object' && v.__fv === 1) {
      gl.uniform1fv(gl.getUniformLocation(prog, k), new Float32Array(v.data));
    } else if (Array.isArray(v)) {
      gl.uniform3fv(gl.getUniformLocation(prog, k), v);
    } else {
      const n = Number(v);
      gl.uniform1f(gl.getUniformLocation(prog, k), isNaN(n) ? 0 : n);
    }
  }
}

function drawWith(prog, uniforms, srcTex, dstFB, w, h, lutTex, src2Tex, rollingTex) {
  gl.bindFramebuffer(gl.FRAMEBUFFER, dstFB);
  gl.viewport(0, 0, w, h);
  gl.useProgram(prog);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, srcTex);
  gl.uniform1i(gl.getUniformLocation(prog, 'u_image'), 0);
  if (lutTex) {
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, lutTex);
    gl.uniform1i(gl.getUniformLocation(prog, 'u_lut'), 1);
  }
  if (src2Tex) {
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, src2Tex);
    gl.uniform1i(gl.getUniformLocation(prog, 'u_source'), 1);
  }
  if (rollingTex) {
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, rollingTex);
    gl.uniform1i(gl.getUniformLocation(prog, 'u_rollingBarImage'), 2);
  }
  setUniforms(prog, uniforms);
  bindQuad(prog);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}

function drawImageEffect(layer, srcTex, dstFB, w, h) {
  if (!layer.imageTex || !layer.imageReady) {
    drawWith(programs.passthrough, {}, srcTex, dstFB, w, h);
    return;
  }
  const xValue = Number(layer.params.x ?? 0);
  const yValue = Number(layer.params.y ?? 0);
  const sizeValue = Number(layer.params.size ?? 30);
  const width = Math.max(0.01, Number.isFinite(sizeValue) ? sizeValue / 100 : 0.30);
  const aspect = Number.isFinite(layer.imageAspect) && layer.imageAspect > 0 ? layer.imageAspect : 1;
  const height = width * (w / h) / aspect;
  // X/Y are offsets from center: (0, 0) centers the overlay.
  const x = 0.5 - width / 2 + (Number.isFinite(xValue) ? xValue / 100 : 0);
  const y = 0.5 - height / 2 + (Number.isFinite(yValue) ? yValue / 100 : 0);
  const modeNames = { none: 0, adding: 1, multiply: 2, overlay: 3, difference: 4 };
  const mode = modeNames[layer.params.blendMode || 'none'] ?? 0;
  gl.bindFramebuffer(gl.FRAMEBUFFER, dstFB);
  gl.viewport(0, 0, w, h);
  gl.useProgram(programs.imageEffect);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, srcTex);
  gl.uniform1i(gl.getUniformLocation(programs.imageEffect, 'u_image'), 0);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, layer.imageTex);
  gl.uniform1i(gl.getUniformLocation(programs.imageEffect, 'u_overlay'), 1);
  gl.uniform4f(gl.getUniformLocation(programs.imageEffect, 'u_rect'), x, y, width, height);
  gl.uniform1f(gl.getUniformLocation(programs.imageEffect, 'u_mode'), mode);
  bindQuad(programs.imageEffect);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}

let videoSources   = [];
let sourceCounter  = 0;
let overlayQuadBuffer = null;

const SOURCE_POSITIONS = {
  'top-left':     { label: 'Top Left — Size 50%',      rect: [-1,  0,  0,  1], alpha: 1   },
  'top-right':    { label: 'Top Right — Size 50%',     rect: [ 0,  0,  1,  1], alpha: 1   },
  'bottom-left':  { label: 'Bottom Left — Size 50%',   rect: [-1, -1,  0,  0], alpha: 1   },
  'bottom-right': { label: 'Bottom Right — Size 50%',  rect: [ 0, -1,  1,  0], alpha: 1   },
  'cover':        { label: 'Covering The Video — Opacity 50%', rect: [-1, -1, 1, 1], alpha: 0.5 }
};

function addVideoSource() {
  const el = document.createElement('video');
  el.className   = 'hidden-src-video';
  el.playsInline = true;
  el.muted       = true;
  el.loop        = true;
  document.body.appendChild(el);
  videoSources.push({
    id: ++sourceCounter, el, tex: null, url: null,
    fileName: '', exportNum: 1, position: 'top-left', ready: false, muteOthers: false
  });
  renderVideoSourceList();
}

function removeVideoSource(id) {
  const s = videoSources.find(x => x.id === id);
  if (s) {
    if (s.tex && gl) gl.deleteTexture(s.tex);
    if (s.url) URL.revokeObjectURL(s.url);
    s.el.pause(); s.el.src = ''; s.el.remove();
  }
  videoSources = videoSources.filter(x => x.id !== id);
  invalidateProcessedAudio();
  stopPitchSources();
  updateSourceGain();
  renderVideoSourceList();
}

function setVideoSourceFile(id, ev) {
  const file = ev.target.files && ev.target.files[0];
  if (!file) return;
  const s = videoSources.find(x => x.id === id);
  if (!s) return;
  if (s.url) URL.revokeObjectURL(s.url);
  s.url      = URL.createObjectURL(file);
  s.fileName = file.name;
  s.ready    = false;
  s.audioBuffer = null;
  s.el.src   = s.url;
  s.el.load();
  (async () => {
    try {
      ensureAudioCtx();
      if (!audioCtx) return;
      const ab = await file.arrayBuffer();
      s.audioBuffer = await audioCtx.decodeAudioData(ab);
      invalidateProcessedAudio();
      updateSourceGain();
      if (!video.paused && !isExporting) startPitchSources(video.currentTime, currentRepMultiplier);
    } catch (e) { console.warn('Source audio decode failed:', e); }
  })();
  s.el.onloadeddata = () => {
    s.ready = true;
    if (!s.tex && gl) {
      s.tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, s.tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    }
    renderVideoSourceList();
  };
  renderVideoSourceList();
}

function setVideoSourceExport(id, v) {
  const s = videoSources.find(x => x.id === id);
  if (!s) return;
  s.exportNum = Math.max(1, parseInt(v, 10) || 1);
  updateSourceGain();
  if (!video.paused && !isExporting) startPitchSources(video.currentTime, currentRepMultiplier);
}

function setVideoSourcePosition(id, v) {
  const s = videoSources.find(x => x.id === id);
  if (s && SOURCE_POSITIONS[v]) s.position = v;
}

function setVideoSourceMuteOthers(id, val) {
  const s = videoSources.find(x => x.id === id);
  if (!s) return;
  s.muteOthers = !!val;
  invalidateProcessedAudio();
  updateSourceGain();
  stopPitchSources();
  if (!video.paused && !isExporting) startPitchSources(video.currentTime, currentRepMultiplier);
  renderVideoSourceList();
}

function renderVideoSourceList() {
  const box = document.getElementById('video-sources-list');
  if (!box) return;
  box.innerHTML = '';
  videoSources.forEach((s, idx) => {
    const div = document.createElement('div');
    div.className = 'vs-item';
    div.innerHTML = `
      <span class="vs-title">Source ${idx + 1}</span>
      <input type="file" id="vsFile-${s.id}" accept="video/*"
        style="position:absolute;width:0;height:0;opacity:0;overflow:hidden"
        onchange="setVideoSourceFile(${s.id}, event)">
      <label for="vsFile-${s.id}" class="toolbar-btn">Choose Video</label>
      <span class="vs-file">${s.fileName ? s.fileName : 'no video chosen'}</span>
      <span class="vs-label">Appears from export #</span>
      <input type="number" class="vs-input" min="1" step="1" value="${s.exportNum}"
        onchange="setVideoSourceExport(${s.id}, this.value)">
      <span class="vs-label">Position</span>
      <select class="vs-select" onchange="setVideoSourcePosition(${s.id}, this.value)">
        ${Object.entries(SOURCE_POSITIONS).map(([k, v]) =>
          `<option value="${k}"${s.position === k ? ' selected' : ''}>${v.label}</option>`).join('')}
      </select>
      <label class="toggle-label" style="color:#f3e6ff">
        <input type="checkbox" ${s.muteOthers ? 'checked' : ''} onchange="setVideoSourceMuteOthers(${s.id}, this.checked)"
          title="Solo: hear only the sources with this checked — mutes the main video and every unchecked source">
        <span>Mute Others</span>
      </label>
      <button class="vs-del" onclick="removeVideoSource(${s.id})">✕</button>`;
    box.appendChild(div);
  });
}

function activeVideoSources() {
  return videoSources.filter(s => s.ready && s.tex && s.exportNum <= currentRepMultiplier);
}

// Sources that FIRST appear at exactly the given export number (their
// appearance rep). These are the ones to bake into the accumulated frame at
// that rep — once baked they are never re-added.
function sourcesAppearingAt(exportNum) {
  return videoSources.filter(s => s.ready && s.tex && s.exportNum === exportNum);
}

function activeAudioSources() {
  return videoSources.filter(s => s.ready && s.audioBuffer && s.muteOthers && s.exportNum <= currentRepMultiplier);
}

function activeAudioSource() {
  const a = activeAudioSources();
  return a.length ? a[a.length - 1] : null;
}

function currentAudioBases() {
  const solos = activeAudioSources();
  if (solos.length) return solos.map(s => ({ buffer: s.audioBuffer, key: 'src' + s.id, source: s }));
  return [{ buffer: audioBuffer, key: 'main', source: null }];
}

function currentAudioBase() {
  return currentAudioBases()[0];
}

// How many times a video source's audio effects must be re-applied for the
// current rep. A source first appears on the export number equal to its
// exportNum (≥1). From that export onward its pass count RESTARTS at 1 and
// grows on each later rep, so a source scheduled to appear from export N is
// processed ×1 on export N, ×2 on export N+1, … rather than inheriting the
// main clip's higher global count from export 1.
function sourceEffectMultiplier(s) {
  const from = Math.max(1, s.exportNum || 1);
  const glob = Math.max(1, currentRepMultiplier || 1);
  return Math.max(1, glob - from + 1);
}

function syncVideoSourcePlayback() {
  videoSources.forEach(s => {
    if (!s.ready) return;
    s.el.muted = true;
    if (isExporting) { if (!s.el.paused) s.el.pause(); return; }
    if (!video.paused && s.el.paused) s.el.play().catch(() => {});
    if (video.paused && !s.el.paused) s.el.pause();
    if (video.paused) {
      const d = s.el.duration;
      if (d && isFinite(d) && d > 0) {
        const want = (video.currentTime || 0) % d;
        if (Math.abs(s.el.currentTime - want) > 0.05) s.el.currentTime = want;
      }
    }
  });
  if (typeof updateSourceGain === 'function') updateSourceGain();
}

function seekVideoSources(t) {
  const jobs = videoSources.filter(s => s.ready).map(s => new Promise(res => {
    const d = s.el.duration;
    const want = (d && isFinite(d) && d > 0) ? (t % d) : 0;
    if (Math.abs(s.el.currentTime - want) < 1e-4) { res(); return; }
    let done = false;
    const finish = () => { if (done) return; done = true; s.el.removeEventListener('seeked', finish); res(); };
    s.el.addEventListener('seeked', finish);
    setTimeout(finish, 1500);
    try { s.el.currentTime = want; } catch (_) { finish(); }
  }));
  return Promise.all(jobs);
}

function drawVideoSources(targetFB, list) {
  const active = list || activeVideoSources();
  if (!active.length) return false;
  gl.bindFramebuffer(gl.FRAMEBUFFER, targetFB === undefined ? null : targetFB);
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  gl.useProgram(programs.overlay);
  active.forEach(s => {
    if (s.el.readyState < 2) return;
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.bindTexture(gl.TEXTURE_2D, s.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, s.el);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    const cfg = SOURCE_POSITIONS[s.position] || SOURCE_POSITIONS['top-left'];
    const [x0, y0, x1, y1] = cfg.rect;
    gl.bindBuffer(gl.ARRAY_BUFFER, overlayQuadBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      x0, y0, 0, 0,
      x1, y0, 1, 0,
      x0, y1, 0, 1,
      x1, y1, 1, 1,
    ]), gl.DYNAMIC_DRAW);
    const aPos = gl.getAttribLocation(programs.overlay, 'a_position');
    const aTex = gl.getAttribLocation(programs.overlay, 'a_texCoord');
    gl.enableVertexAttribArray(aPos); gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(aTex); gl.vertexAttribPointer(aTex, 2, gl.FLOAT, false, 16, 8);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, s.tex);
    gl.uniform1i(gl.getUniformLocation(programs.overlay, 'u_image'), 0);
    gl.uniform1f(gl.getUniformLocation(programs.overlay, 'u_alpha'), cfg.alpha);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  });
  gl.disable(gl.BLEND);
  return true;
}

function defaultRemapMatrix() {
  return [[1,0,0],[0,1,0],[0,0,1]];
}

const KEYFRAMEABLE_PARAMS = {
  'Hue': [['angle','Angle',0,1]],
  'HSL Adjust': [['amount','Hue',0,0.001]],
  'Image': [['x','Effect X',0,1],['y','Effect Y',0,1],['size','Size',30,1]],
  'Color Exchange': [['threshold','Threshold',15,1],['smoothness','Smoothness',25,1]],
  'GM91Deform': [['gmStrength','Strength',100,1]],
  'GM89Deform': [['gmStrength','Strength',100,1]],
  'Wave': [['angle','Angle',0,1],['warpAngle','Warp angle',0,1],['xFreq','X Freq',4,0.1],['xAmp','X Amp',5,0.1],['xPhase','X Phase',0.628,0.1],['xSpeed','X Speed',0,0.1],
           ['yFreq','Y Freq',4,0.1],['yAmp','Y Amp',5,0.1],['yPhase','Y Phase',0.628,0.1],['ySpeed','Y Speed',0,0.1]],
  'Kinemaster Wave Warp': [['xFreq','X Freq',4,0.1],['xAmp','X Amp',5,0.1],['xPhase','X Phase',0.628,0.1],['xSpeed','X Speed',0,0.1],
           ['yFreq','Y Freq',4,0.1],['yAmp','Y Amp',5,0.1],['yPhase','Y Phase',0.628,0.1],['ySpeed','Y Speed',0,0.1]],
  'Kinemaster Ripple': [['xFreq','X Freq',4,0.1],['xAmp','X Amp',5,0.1],['xPhase','X Phase',0.628,0.1],['xSpeed','X Speed',0,0.1],
           ['yFreq','Y Freq',4,0.1],['yAmp','Y Amp',5,0.1],['yPhase','Y Phase',0.628,0.1],['ySpeed','Y Speed',0,0.1]],
  'Wave-inner': [['angle','Angle',0,1],['warpAngle','Warp angle',0,1],['freq','Freq',2,0.1],['amp','Amp',0.01,0.001],['speed','Speed',0.5,0.1]],
  'Fisheye': [['amount','Amount',50,1],['radiusWidth','Radius Width',0.5,0.01],['radiusHeight','Radius Height',0.5,0.01],['centerX','Center X',0.5,0.01],['centerY','Center Y',0.5,0.01]],
  'Sphere': [['amount','Amount',70,1],['radiusWidth','Radius Width',0.35,0.01],['radiusHeight','Radius Height',0.35,0.01],['centerX','Center X',0.5,0.01],['centerY','Center Y',0.5,0.01]],
  'Cylinder': [['amount','Strength',50,1],['width','Width',100,1]],
  'Swirl': [['strength','Strength',50,1],['radiusWidth','Radius Width',0.5,0.01],['radiusHeight','Radius Height',0.5,0.01],['centerX','Center X',0.5,0.01],['centerY','Center Y',0.5,0.01]],
  'Mirror': [['angle','Angle',90,1],['x','X Position',0.5,0.01],['y','Y Position',0.5,0.01]],
  'Saturation': [['amount','Amount',0,1]],
  'Hue2': [['angle','Angle',0,1]],
  'MegaPhoto Hue Cycle': [['speed','Speed (cycles/sec)',0.25,0.05]],
  'Brightness': [['amount','Amount',0,1]],
  'Contrast': [['amount','Amount',0,1]],
  'Solarize': [['threshold','Threshold',0.5,0.01]],
  'Threshold': [['strength','Strength',100,1]],
  'Gain': [['gain','Gain',1,0.01]],
  'Gamma': [['gamma','Gamma',1,0.01]],
  'Speed': [['amount','Speed (×)',1,0.1]],
  'LensCorrection': [['k1','k1',0,0.01],['k2','k2',0,0.01]],
  'Offset': [['x','X',0,0.01],['y','Y',0,0.01]],
  'Scroll': [['speedX','Speed X',0,0.01],['speedY','Speed Y',0,0.01]],
  'Stretch': [['stretchX','X',1,0.05],['stretchY','Y',1,0.05]],
  'Rotate': [['angle','Angle',0,1]],
  'AVS Rotation': [['angle','Angle',0,1]],
  'Displacement Map': [['scaleX','X',1,0.05],['scaleY','Y',1,0.05]],
  'Polar Displace': [['strength','Strength',35,1],['frequency','Frequency',8,0.1],['speed','Speed',0.5,0.05]],
  'Polar Displacement Map': [['strength','Strength',50,1]],
  'Mesh Warp': [['strength','Strength (%)',100,1]],
  'Height Map': [['amplitude','Amplitude',30,1],['elevation','Elevation',45,1],['heightScale','Height Scale',1,0.05],['smoothness','Smoothness',0.25,0.01]],
  'Fat Height Map': [['amplitude','Amplitude',30,1],['elevation','Elevation',45,1],['heightScale','Height Scale',1,0.05],['smoothness','Smoothness',0.25,0.01]],
  'Gradient Map': [['mix','Mix',100,1]],
  'Turbulence': [['octaves','Octaves',4,1],['detailZoom','Detail Zoom',1,0.1],['phase','Phase',0,0.1],['speed','Speed',1,0.1],['strength','Strength',12,1],['axis','Axis (0=X&Y, 1=X, 2=Y)',0,1]],
  'Split Normal': [['dir','Direction (0-3)',0,1]],
  'Ripple': [['amp','Amplitude',0.02,0.001],['freq','Frequency',8,0.1],['phase','Phase',0,0.1],
             ['x','X Position',0.5,0.01],['y','Y Position',0.5,0.01],['speed','Speed',1,0.1]],
  'Shake': [['strength','Shake Strength',10,0.1]],
  'Zoom Blur': [['strength','Zoom Blur Strength',30,1],['samples','Samples',15,1],
                ['x','X Position',0.5,0.01],['y','Y Position',0.5,0.01]],
  'Insect Vision': [['rotation','Rotation',0,1],['lensSize','Lens Size',0.1,0.01],
                    ['zoom','Zoom',1.5,0.1],['bulge','Iris Bulge',0.5,0.1]],
  'TV Simulator': [['amp','Line Sync Amp',1.0,0.001],['octaves','Octaves',3,1],['detailZoom','TV Detail Zoom',1,0.1],['scanlineZoom','Scanline Detail Zoom',1,0.1],['rollingSpeed','Roll Speed',0.625,0.05],['rollingOpacity','Rolling Bar Opacity',100,1]]
};

function getClipProgress() {
  const trim = getTrimDuration();
  const dur = (trim !== null && trim > 0) ? trim : video.duration;
  if (!dur || !isFinite(dur) || dur <= 0) return 0;
  return Math.min(1, Math.max(0, (video.currentTime || 0) / dur));
}

function resolveKeyframes(layer) {
  if (!layer.kf) return layer;
  const active = Object.keys(layer.kf).filter(k => layer.kf[k] && layer.kf[k].on);
  if (!active.length) return layer;
  const t = getClipProgress();
  const params = { ...layer.params };
  active.forEach(k => {
    const kf = layer.kf[k];
    const a = Number(kf.start), b = Number(kf.end);
    if (!isNaN(a) && !isNaN(b)) params[k] = a + (b - a) * t;
  });
  return { ...layer, params };
}

function ensureKf(layer, key, def) {
  if (!layer.kf) layer.kf = {};
  if (!layer.kf[key]) layer.kf[key] = { on: false, start: def, end: def };
  return layer.kf[key];
}

function setKeyframe(id, key, field, val, def) {
  if (isExporting) return;
  const layer = layers.find(l => l.id === id);
  if (!layer) return;
  if (!layer.kf) layer.kf = {};
  if (!layer.kf[key]) {
    const current = layer.params[key] ?? def;
    layer.kf[key] = { on: false, start: current, end: current };
  }
  const kf = ensureKf(layer, key, def);
  if (field === 'on') {
    kf.on = !!val;
    if (kf.on && layer.params[key] !== undefined) {
      if (kf.start === undefined) kf.start = layer.params[key];
    }
    renderLayerList();
  } else {
    const n = parseFloat(val);
    if (isNaN(n)) return;
    kf[field] = n;
  }
}

function renderKeyframeSection(layer) {
  const specs = [...(KEYFRAMEABLE_PARAMS[layer.effect] || [])];
  if (!specs.some(([key]) => key === 'opacity')) specs.push(['opacity','Opacity',100,1]);
  const id = layer.id;
  const rows = specs.map(([key, label, def, step]) => {
    const kf = (layer.kf && layer.kf[key]) || { on: false, start: layer.params[key] ?? def, end: layer.params[key] ?? def };
    const chk = kf.on ? 'checked' : '';
    const inputs = kf.on ? `
      <span class="param-label">Start</span>
      <input class="param-input" type="number" value="${kf.start ?? def}" step="${step}"
        onchange="setKeyframe(${id},'${key}','start',this.value,${def})">
      <span class="param-label">End</span>
      <input class="param-input" type="number" value="${kf.end ?? def}" step="${step}"
        onchange="setKeyframe(${id},'${key}','end',this.value,${def})">` : '';
    return `<div class="param-group">
      <label class="toggle-label">
        <input type="checkbox" ${chk} onchange="setKeyframe(${id},'${key}','on',this.checked,${def})">
        <span>${label}</span>
      </label>${inputs}
    </div>`;
  }).join('');
  return `<div class="kf-section">
    <div class="param-label" style="letter-spacing:1px;font-weight:bold;color:#bbe">KEYFRAMES (start to end over clip)</div>
    ${rows}
  </div>`;
}

function defaultGradientStops() {
  return [{ color: '#000000', alpha: 1, pos: 0 }, { color: '#ffffff', alpha: 1, pos: 1 }];
}

function getGradientStops(layer) {
  if (!Array.isArray(layer.params.stops) || layer.params.stops.length < 2) {
    layer.params.stops = defaultGradientStops();
  }
  return layer.params.stops;
}

function hexToRgb(hex) {
  const h = /^#?([a-f\d]{6})$/i.exec(String(hex || '').trim());
  if (!h) return [0, 0, 0];
  const int = parseInt(h[1], 16);
  return [((int >> 16) & 255) / 255, ((int >> 8) & 255) / 255, (int & 255) / 255];
}

function addGradientStop(id) {
  if (isExporting) return;
  const layer = layers.find(l => l.id === id);
  if (!layer) return;
  const stops = getGradientStops(layer);
  if (stops.length >= 8) return;
  stops.push({ color: '#ff0080', alpha: 1, pos: 1 });
  renderLayerList();
}

function removeGradientStop(id, idx) {
  if (isExporting) return;
  const layer = layers.find(l => l.id === id);
  if (!layer) return;
  const stops = getGradientStops(layer);
  if (stops.length <= 2) return;
  stops.splice(idx, 1);
  renderLayerList();
}

function setGradientStop(id, idx, field, val) {
  if (isExporting) return;
  const layer = layers.find(l => l.id === id);
  if (!layer) return;
  const stops = getGradientStops(layer);
  if (!stops[idx]) return;
  if (field === 'color') stops[idx].color = String(val);
  else if (field === 'alpha') stops[idx].alpha = Number(val);
  else {
    const n = parseFloat(val);
    if (isNaN(n)) return;
    stops[idx].pos = n;
  }
  if (field === 'color' || field === 'alpha') { const sw = document.getElementById(`gm-sw-${id}-${idx}`); if (sw) sw.style.background = `rgba(${hexToRgb(stops[idx].color).map(v => Math.round(v * 255)).join(',')},${stops[idx].alpha ?? 1})`; const preview = document.getElementById(`gm-preview-${id}`); if (preview) preview.style.background = `linear-gradient(to right, ${stops.map(s => `rgba(${hexToRgb(s.color).map(v => Math.round(v * 255)).join(',')},${s.alpha ?? 1}) ${Math.round(s.pos * 100)}%`).join(', ')})`; }
}

function applyLayerUniforms(layer) {
  layer = resolveKeyframes(layer);
  let prog = programs.passthrough, uniforms = {}, lutTex = null, srcTex = null;
  switch (layer.effect) {
    case 'Hue':
      prog = programs.hue;
      uniforms.u_angle  = layer.params.angle  ?? 0;
      break;
    case 'HSL Adjust':
      prog = programs.hslAdjust;
      uniforms.u_amount = layer.params.amount ?? 0;
      break;
    case 'Wave':
    case 'Kinemaster Wave Warp':
    case 'Kinemaster Ripple':
      prog = programs.wave;
      uniforms.u_xFreq  = layer.params.xFreq  ?? 4;
      uniforms.u_yFreq  = layer.params.yFreq  ?? 4;
      uniforms.u_xAmp   = layer.params.xAmp   ?? 5;
      uniforms.u_yAmp   = layer.params.yAmp   ?? 5;
      uniforms.u_xPhase = layer.params.xPhase ?? 0.628;
      uniforms.u_yPhase = layer.params.yPhase ?? 0.628;
      uniforms.u_xSpeed = layer.params.xSpeed ?? 0;
      uniforms.u_ySpeed = layer.params.ySpeed ?? 0;
      uniforms.u_angle  = layer.effect === 'Kinemaster Ripple' ? 65 : (layer.effect === 'Kinemaster Wave Warp' ? 45 : (layer.params.angle ?? 0));
      uniforms.u_warpAngle = layer.effect === 'Kinemaster Ripple' ? 0 : (layer.effect === 'Kinemaster Wave Warp' ? -45 : (layer.params.warpAngle ?? 0));
      uniforms.u_time   = video.currentTime || 0;
      uniforms.u_trig   = layer.params.trigFunc ?? 0;
      uniforms.u_edgeMode = Number(layer.params.edgeMode ?? 0);

      break;
    case 'NBFX Wiggle':
      prog = programs.nbfxWiggle;
      uniforms.u_rate = layer.params.rate ?? 25;
      uniforms.u_strength = layer.params.strength ?? 50;
      uniforms.u_drift = layer.params.drift ?? 5;
      uniforms.u_crop = layer.params.crop ?? 0;
      uniforms.u_vertical = layer.params.vertical ? 1 : 0;
      uniforms.u_mode = layer.params.mode ?? 0;
      uniforms.u_time = video.currentTime || 0;
      break;
    case 'Turbulence':
      prog = programs.turbulence;
      uniforms.u_octaves = layer.params.octaves ?? 4;
      uniforms.u_phase = layer.params.phase ?? 0;
      uniforms.u_speed = layer.params.speed ?? 1;
      uniforms.u_strength = layer.params.strength ?? 12;
      uniforms.u_axis = layer.params.axis ?? 0;
      uniforms.u_detailZoom = layer.params.detailZoom ?? 1;
      uniforms.u_time = video.currentTime || 0;
      break;
    case 'Wave-inner':
      prog = programs.waveInner;
      uniforms.u_freq  = layer.params.freq  ?? 2;
      uniforms.u_amp   = layer.params.amp   ?? 0.01;
      uniforms.u_speed = layer.params.speed ?? 0.5;
      uniforms.u_angle = layer.params.angle ?? 0;
      uniforms.u_warpAngle = layer.params.warpAngle ?? 0;
      uniforms.u_time  = video.currentTime || 0;
      uniforms.u_trig  = layer.params.trigFunc ?? 0;
      break;
    case 'Fisheye':
      prog = programs.fisheye;
      uniforms.u_amount  = layer.params.amount  ?? 50;
      uniforms.u_centerX = layer.params.centerX ?? 0.5;
      uniforms.u_centerY = layer.params.centerY ?? 0.5;
      uniforms.u_radiusWidth = layer.params.radiusWidth ?? layer.params.radius ?? 0.5;
      uniforms.u_radiusHeight = layer.params.radiusHeight ?? layer.params.radius ?? 0.5;
      break;
    case 'Sphere':
      prog = programs.sphere;
      uniforms.u_amount = layer.params.amount ?? 70;
      uniforms.u_centerX = layer.params.centerX ?? 0.5;
      uniforms.u_centerY = layer.params.centerY ?? 0.5;
      uniforms.u_radiusWidth = layer.params.radiusWidth ?? 0.35;
      uniforms.u_radiusHeight = layer.params.radiusHeight ?? 0.35;
      break;
    case 'Cylinder':
      prog = programs.cylinder;
      uniforms.u_amount = layer.params.amount ?? 50;
      uniforms.u_width = layer.params.width ?? 100;
      uniforms.u_angle = layer.params.angle ?? 0;
      break;
    case 'Swirl':
      prog = programs.swirl;
      uniforms.u_strength = layer.params.strength ?? 50;
      uniforms.u_centerX  = layer.params.centerX  ?? 0.5;
      uniforms.u_centerY  = layer.params.centerY  ?? 0.5;
      uniforms.u_radiusWidth = layer.params.radiusWidth ?? layer.params.radius ?? 0.5;
      uniforms.u_radiusHeight = layer.params.radiusHeight ?? layer.params.radius ?? 0.5;
      break;
    case 'Mirror':
      prog = programs.mirror;
      uniforms.u_angle  = layer.params.angle ?? 90;
      uniforms.u_x = layer.params.x ?? 0.5;
      uniforms.u_y = layer.params.y ?? 0.5;
      uniforms.u_aspect = canvas.width / canvas.height;
      break;
    case 'HFlip':
      prog = programs.hflip;
      uniforms.u_enabled = layer.params.enabled !== false ? 1 : 0;
      break;
    case 'VFlip':
      prog = programs.vflip;
      uniforms.u_enabled = layer.params.enabled !== false ? 1 : 0;
      break;
    case 'Invert':
      prog = programs.invert;
      uniforms.u_red   = layer.params.red   !== false ? 1 : 0;
      uniforms.u_green = layer.params.green !== false ? 1 : 0;
      uniforms.u_blue  = layer.params.blue  !== false ? 1 : 0;
      break;
    case 'Solarize':
      prog = programs.solarize;
      uniforms.u_threshold = layer.params.threshold ?? 0.5;
      uniforms.u_red   = layer.params.red   !== false ? 1 : 0;
      uniforms.u_green = layer.params.green !== false ? 1 : 0;
      uniforms.u_blue  = layer.params.blue  !== false ? 1 : 0;
      break;
    case 'Gradient Map': {
      prog = programs.gradientMap;
      const stops = getGradientStops(layer)
        .map(s => ({ color: s.color, alpha: Number(s.alpha ?? 1), pos: Number(s.pos) || 0 }))
        .sort((a, b) => a.pos - b.pos)
        .slice(0, 8);
      const cols = [], pos = [];
      stops.forEach(s => { const c = hexToRgb(s.color); cols.push(c[0], c[1], c[2], Number(s.alpha ?? 1)); pos.push(s.pos); });
      while (pos.length < 8) { const last = cols.length - 4; cols.push(cols[last], cols[last + 1], cols[last + 2], cols[last + 3]); pos.push(1); }
      uniforms.u_gmColors = { __fv: 4, data: cols };
      uniforms.u_gmPos    = { __fv: 1, data: pos };
      uniforms.u_gmCount  = stops.length;
      uniforms.u_mix      = layer.params.mix ?? 100;
      break;
    }
    case 'Channel Remap': {
      prog = programs.remap;
      const m = layer.params.matrix || defaultRemapMatrix();
      uniforms.u_rMix = m[0];
      uniforms.u_gMix = m[1];
      uniforms.u_bMix = m[2];
      break;
    }
    case 'LUT Stealer':
      if (layer.lutTex) {
        prog = programs.lutStealer;
        uniforms.u_lutSize = layer.lutSize || 2;
        lutTex = layer.lutTex;
      } else {
        prog = programs.passthrough;
      }
      break;
    case 'Invert Luminosity':
      if (invertLuminosityTexture) {
        prog = programs.lutStealer;
        uniforms.u_lutSize = 64;
        lutTex = invertLuminosityTexture;
      } else prog = programs.passthrough;
      break;
    case 'Saturation':
      prog = programs.saturation;
      uniforms.u_amount = layer.params.amount ?? 0;
      break;
    case 'Color Curves': {
      prog = programs.curves;
      uploadCurveLut(layer);
      lutTex = layer.curveTex;
      break;
    }
    case 'Hue2':
      prog = programs.hue2;
      uniforms.u_angle = layer.params.angle ?? 0;
      break;
    case 'MegaPhoto Hue Cycle':
      prog = programs.megaHueCycle;
      uniforms.u_speed = layer.params.speed ?? 0.25;
      uniforms.u_axis = layer.params.orientation === 'vertical' ? 1 : 0;
      uniforms.u_mode = layer.params.cycleType === 'circular' ? 1 : (layer.params.cycleType === 'normal' ? 2 : 0);
      uniforms.u_time = video.currentTime || 0;
      break;
    case 'Brightness':
      prog = programs.brightness;
      uniforms.u_amount = layer.params.amount ?? 0;
      break;
    case 'Threshold':
      prog = programs.threshold;
      uniforms.u_strength = layer.params.strength ?? 100;
      break;
    case 'Color Exchange':
      prog = programs.colorExchange;
      uniforms.u_fromColor = hexToRgb(layer.params.fromColor || '#ff0000');
      uniforms.u_toColor = hexToRgb(layer.params.toColor || '#00ff00');
      uniforms.u_threshold = layer.params.threshold ?? 15;
      uniforms.u_smoothness = layer.params.smoothness ?? 25;
      break;
    case 'Gain':
      prog = programs.gain;
      uniforms.u_gain = layer.params.gain ?? 1;
      break;
    case 'Gamma':
      prog = programs.gamma;
      uniforms.u_gamma = layer.params.gamma ?? 1;
      break;
    case 'Contrast':
      prog = programs.contrast;
      uniforms.u_amount = layer.params.amount ?? 0;
      break;
    case 'Difference Reverse':
      if (reverseFrameTextureReady) { prog = programs.differenceReverse; srcTex = reverseFrameTexture; }
      break;
    case 'LensCorrection':
      prog = programs.lensCorrection;
      uniforms.u_k1 = layer.params.k1 ?? 0;
      uniforms.u_k2 = layer.params.k2 ?? 0;
      break;
    case 'Offset':
      prog = programs.offset;
      uniforms.u_offsetX = layer.params.x ?? 0;
      uniforms.u_offsetY = layer.params.y ?? 0;
      break;
    case 'Scroll':
      prog = programs.scroll;
      uniforms.u_speedX = layer.params.speedX ?? 0;
      uniforms.u_speedY = layer.params.speedY ?? 0;
      uniforms.u_time   = video.currentTime || 0;
      break;
    case 'Mesh Warp':
      prog = programs.meshWarp;
      uniforms.u_strength = (layer.params.strength ?? 100) / 100;
      uniforms.u_edgeMode = layer.params.edgeMode === 'transparent' ? 1 : layer.params.edgeMode === 'tile' ? 2 : 0;
      lutTex = ensureMeshTexture(layer);
      break;
    case 'Stretch':
      prog = programs.stretch;
      uniforms.u_stretchX  = layer.params.stretchX ?? 1;
      uniforms.u_stretchY  = layer.params.stretchY ?? 1;
      uniforms.u_edgeMode  = layer.params.edgeMode === 'transparent' ? 1
                           : layer.params.edgeMode === 'tile'        ? 2 : 0;
      break;
    case 'Rotate':
      prog = programs.rotate;
      uniforms.u_angle  = layer.params.angle ?? 0;
      uniforms.u_aspect = canvas.width / canvas.height;
      break;
    case 'AVS Rotation':
      prog = programs.avsRotation;
      uniforms.u_angle  = layer.params.angle ?? 0;
      uniforms.u_aspect = canvas.width / canvas.height;
      break;
    case 'GM91Deform':
      prog = programs.gm91deform;
      uniforms.u_aspect = canvas.width / canvas.height;
      uniforms.u_strength = layer.params.gmStrength ?? 100;
      break;
    case 'GM89Deform':
      prog = programs.gm89deform;
      uniforms.u_aspect = canvas.width / canvas.height;
      uniforms.u_strength = layer.params.gmStrength ?? 100;
      break;
    case 'Polar Displacement Map':
      if (layer.dispTex) {
        prog = programs.polarMap;
        uniforms.u_strength = layer.params.strength ?? 50;
        uniforms.u_aspect = canvas.width / Math.max(1, canvas.height);
        lutTex = layer.dispTex;
      } else {
        prog = programs.passthrough;
      }
      break;
    case 'Polar Displace':
      prog = programs.polarDisplacement;
      uniforms.u_strength = layer.params.strength ?? 35;
      uniforms.u_frequency = layer.params.frequency ?? 8;
      uniforms.u_speed = layer.params.speed ?? 0.5;
      uniforms.u_time = video.currentTime || 0;
      uniforms.u_aspect = canvas.width / Math.max(1, canvas.height);
      break;
    case 'Displacement Map':
      if (layer.dispTex) {
        prog = programs.dispmap;
        uniforms.u_scaleX      = layer.params.scaleX     ?? 1;
        uniforms.u_scaleY      = layer.params.scaleY     ?? 1;
        uniforms.u_edgeMode    = layer.params.edgeMode === 'transparent' ? 1
                               : layer.params.edgeMode === 'tile'        ? 2 : 0;
        uniforms.u_keepCenter  = layer.params.keepCenter !== false ? 1 : 0;
        lutTex = layer.dispTex;
      } else {
        prog = programs.passthrough;
      }
      break;
    case 'TV Simulator Displacement Map':
      if (layer.dispTex) {
        prog = programs.dispmap;
        uniforms.u_scaleX = lineSyncToScaleX(layer.params.lineSync ?? 1);
        uniforms.u_scaleY = 0;
        uniforms.u_edgeMode = 2;
        uniforms.u_keepCenter = 1;
        lutTex = layer.dispTex;
      } else {
        prog = programs.passthrough;
      }
      break;
    case 'Height Map':
      if (layer.dispTex) {
        prog = programs.heightmap;
        uniforms.u_amplitude = layer.params.amplitude ?? 30;
        uniforms.u_elevation = layer.params.elevation ?? 45;
        uniforms.u_heightScale = layer.params.heightScale ?? 1;
        uniforms.u_smoothness = layer.params.smoothness ?? 0.25;
        lutTex = layer.dispTex;
      } else { prog = programs.passthrough; }
      break;
    case 'Fat Height Map':
      prog = programs.heightmap;
      uniforms.u_amplitude = layer.params.amplitude ?? 30;
      uniforms.u_elevation = layer.params.elevation ?? 45;
      uniforms.u_heightScale = layer.params.heightScale ?? 1;
      uniforms.u_smoothness = layer.params.smoothness ?? 0.25;
      // The raw frame from the player's video is also the height map.
      lutTex = textures[0];
      break;
    case 'Ripple':
      prog = programs.ripple;
      uniforms.u_amp    = layer.params.amp   ?? 0.02;
      uniforms.u_freq   = layer.params.freq  ?? 8;
      uniforms.u_phase  = layer.params.phase ?? 0;
      uniforms.u_x      = layer.params.x     ?? 0.5;
      uniforms.u_y      = layer.params.y     ?? 0.5;
      uniforms.u_speed  = layer.params.speed ?? 1;
      uniforms.u_time   = video.currentTime || 0;
      uniforms.u_aspect = canvas.width / canvas.height;
      break;
    case 'Shake':
      prog = programs.shake;
      uniforms.u_strength = layer.params.strength ?? 10;
      uniforms.u_rotate   = (layer.params.rotate !== false) ? 1 : 0;
      uniforms.u_shakeX   = (layer.params.shakeX !== false) ? 1 : 0;
      uniforms.u_shakeY   = (layer.params.shakeY !== false) ? 1 : 0;
      uniforms.u_time     = video.currentTime || 0;
      break;
    case 'Split Normal':
      prog = programs.split;
      uniforms.u_dir = layer.params.dir ?? 0;
      srcTex = textures[0];
      break;
    case 'Zoom Blur':
      prog = programs.zoombur;
      uniforms.u_strength = layer.params.strength ?? 30;
      uniforms.u_samples  = layer.params.samples ?? 15;
      uniforms.u_x        = layer.params.x ?? 0.5;
      uniforms.u_y        = layer.params.y ?? 0.5;
      uniforms.u_aspect   = canvas.width / canvas.height;
      break;
    case 'Insect Vision':
      prog = programs.insectVision;
      uniforms.u_rotation = layer.params.rotation ?? 0;
      uniforms.u_lensSize = layer.params.lensSize ?? 0.1;
      uniforms.u_zoom     = layer.params.zoom     ?? 1.5;
      uniforms.u_bulge    = layer.params.bulge    ?? 0.5;
      break;
    case 'TV Simulator':
      prog = programs.tvsim;
      uniforms.u_strength  = 1.0;
      uniforms.u_amp       = layer.params.amp       ?? 1.0;
      uniforms.u_octaves   = layer.params.octaves   ?? 3;
      uniforms.u_scanlines = layer.params.scanlines !== false ? 1 : 0;
      uniforms.u_edgeMode  = layer.params.edgeMode === 'transparent' ? 1 : layer.params.edgeMode === 'tile' ? 2 : 0;
      uniforms.u_rollingBar = layer.params.rollingBar && rollingBarTexture ? 1 : 0;
      const rollSpeed = Number(layer.params.rollingSpeed ?? 0.625);
      const rollTime = isExporting ? (video.currentTime || 0) : performance.now() / 1000;
      uniforms.u_rollingPhase = ((rollTime * rollSpeed) % 1 + 1) % 1;
      uniforms.u_rollingOpacity = (layer.params.rollingOpacity ?? 100) / 100;
      uniforms.u_aspect     = canvas.width / Math.max(1, canvas.height);
      uniforms.u_time      = video.currentTime || 0;
      uniforms.u_height    = canvas.height;
      uniforms.u_detailZoom = layer.params.detailZoom ?? 1;
      uniforms.u_scanlineZoom = layer.params.scanlineZoom ?? 1;
      break;
  }
  return { prog, uniforms, lutTex, srcTex };
}

function hasReverseDifferenceLayer() {
  return layers.some(layer => layer.effect === 'Difference Reverse');
}

function reverseLayerTargetTime(sourceTime) {
  const duration = Number(video.duration) || 0;
  return Math.max(0, Math.min(duration, duration - Math.max(0, sourceTime) - 1 / getExportFps()));
}

function syncReverseLayerPreview() {
  if (!hasReverseDifferenceLayer() || !videoLoaded || reverseLayerVideo.readyState < 1 || reverseLayerVideo.seeking) return;
  const target = reverseLayerTargetTime(video.currentTime);
  if (Math.abs(reverseLayerVideo.currentTime - target) > 1 / 24) {
    try { reverseLayerVideo.currentTime = target; } catch (_) {}
  }
}

async function seekReverseLayerFrame(sourceTime, sessionId) {
  if (!hasReverseDifferenceLayer()) return;
  if (reverseLayerVideo.readyState < 2) {
    await new Promise(resolve => reverseLayerVideo.addEventListener('loadeddata', resolve, { once: true }));
  }
  if (sessionId !== exportSessionId || exportCancelled) return;
  const target = reverseLayerTargetTime(sourceTime);
  if (Math.abs(reverseLayerVideo.currentTime - target) < 0.0005 && reverseLayerVideo.readyState >= 2) return;
  await new Promise((resolve, reject) => {
    const onSeeked = () => { cleanup(); resolve(); };
    const cleanup = () => reverseLayerVideo.removeEventListener('seeked', onSeeked);
    reverseLayerVideo.addEventListener('seeked', onSeeked, { once: true });
    try { reverseLayerVideo.currentTime = target; } catch (error) { cleanup(); reject(error); }
  });
  if (sessionId !== exportSessionId || exportCancelled) return;
}

function uploadReverseLayerFrame() {
  reverseFrameTextureReady = false;
  if (!hasReverseDifferenceLayer() || !reverseFrameTexture || reverseLayerVideo.readyState < 2) return;
  try {
    gl.bindTexture(gl.TEXTURE_2D, reverseFrameTexture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, reverseLayerVideo);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    reverseFrameTextureReady = true;
  } catch (_) { reverseFrameTextureReady = false; }
}

function renderFrame() {
  if (!videoLoaded || !gl) return;
  if (video.readyState < 2) return;
  syncReverseLayerPreview();
  uploadReverseLayerFrame();
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  gl.bindTexture(gl.TEXTURE_2D, textures[0]);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

  layers.forEach(l => {
    if (l.effect === 'TV Simulator Displacement Map') ensureTVDisplacementMap(l);
    if ((l.effect === 'Displacement Map' || l.effect === 'Polar Displacement Map' || l.effect === 'Height Map' || l.effect === 'TV Simulator Displacement Map') && l.dispVideo && l.dispTex &&
        l.dispVideo.readyState >= 2) {
      gl.bindTexture(gl.TEXTURE_2D, l.dispTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, l.dispVideo);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    }
  });

  const W = canvas.width, H = canvas.height;
  const activeLayers = layers.filter(l => l.effect !== null && l.effect !== 'Timecode' && l.effect !== 'Speed');
  const timecodeLayer = layers.find(l => l.effect === 'Timecode');
  const reps = currentRepMultiplier;

  syncVideoSourcePlayback();

  // Save-and-reprocess model: we keep an ACCUMULATED frame in one of the two
  // framebuffers (index `acc`; its texture is textures[acc+1]). Each rep
  // applies the effect stack once to the accumulated frame. A source is baked
  // into it RAW (no effect) exactly once, at the export where it first
  // appears; from then on it is part of the frame and never re-added.

  // Init: accumulator = raw video (fb0 / textures[1]).
  drawWith(programs.passthrough, {}, textures[0], framebuffers[0], W, H);
  let acc = 0;   // accumulator framebuffer index (its texture = textures[acc+1])

  for (let r = 1; r <= reps; r++) {
    // 1) Bake any source that FIRST appears this rep, raw, before effects.
    const appearing = sourcesAppearingAt(r);
    if (appearing.length) drawVideoSources(framebuffers[acc], appearing);

    // 2) Apply the effect stack once to the accumulated frame. Ping-pong via
    //    the other framebuffer (never read + write the same buffer). After the
    //    stack the new accumulator is wherever the last write landed.
    if (activeLayers.length > 0) {
      let src = acc;
      for (let i = 0; i < activeLayers.length; i++) {
        const dst = 1 - src;
        const layer = activeLayers[i];
        const baseTex = textures[src + 1];
        if (layer.effect === 'Image') {
          drawImageEffect(resolveKeyframes(layer), baseTex, opacityFramebuffer, W, H);
        } else {
          const applied = applyLayerUniforms(layer);
          const rollingTex = layer.effect === 'TV Simulator' && layer.params.rollingBar ? rollingBarTexture : null;
          drawWith(applied.prog, applied.uniforms, baseTex, opacityFramebuffer, W, H, applied.lutTex, applied.srcTex, rollingTex);
        }
        drawWith(programs.opacity, {
          u_opacity: clamp01(Number(resolveKeyframes(layer).params.opacity ?? 100) / 100),
          u_offsetX: 0,
          u_offsetY: 0
        }, baseTex, framebuffers[dst], W, H, null, opacityTexture);
        src = dst;
      }
      acc = src;
    }
    // No effect layers: the baked accumulator stays put (acc unchanged).
  }

  // Composite the timecode overlay on top of the final accumulated frame.
  if (timecodeLayer && gl) {
    const resolvedTimecode = resolveKeyframes(timecodeLayer);
    makeTimecodeTexture(resolvedTimecode);
    const dst = 1 - acc;
    drawWith(programs.passthrough, {}, textures[acc + 1], framebuffers[dst], W, H);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    drawWith(programs.overlay, { u_image: 0, u_alpha: clamp01(Number(resolvedTimecode.params.opacity ?? 100) / 100), u_offsetX: 0, u_offsetY: 0 }, tc.tex, framebuffers[dst], W, H);
    gl.disable(gl.BLEND);
    acc = dst;
  }

  // Present the processed frame without layer-position translation, then composite the watermark last.
  drawWith(programs.passthrough, {}, textures[acc + 1], null, W, H);

  if (window.drawWatermarkOverlay) window.drawWatermarkOverlay(textures[acc + 1]);
}

function getVideoSpeed() {
  const rate = layers.reduce((value, layer) => {
    if (layer.effect !== 'Speed') return value;
    const amount = Number(resolveKeyframes(layer).params.amount ?? 1);
    const rate = Number.isFinite(amount) ? Math.max(0.1, Math.min(8, amount)) : 1;
    return value * rate;
  }, 1);
  return Math.max(0.1, Math.min(16, rate));
}

function syncVideoSpeed() {
  if (video) {
    const rate = Math.max(0.1, Math.min(16, getVideoSpeed()));
    if (Math.abs(video.playbackRate - rate) > 0.001) video.playbackRate = rate;
    video.preservesPitch = false;
    video.webkitPreservesPitch = false;
    video.mozPreservesPitch = false;
  }
}

function renderLoop() {
  syncVideoSpeed();
  if (!isExporting && !video.paused) {
    if (scenePlaybackActive) {
      checkScenePlaybackBoundary();
    } else {
      const trimSecs = getTrimDuration();
      if (trimSecs !== null && video.currentTime >= trimSecs) {
        video.pause();
        video.currentTime = trimSecs;
        document.getElementById('playBtn').textContent = 'Play';
      }
    }
  }
  syncPitchSources();
  renderFrame();
  animFrame = requestAnimationFrame(renderLoop);
}

let currentVideoUrl = null;
let scenes = [];
let sceneCounter = 0;
let scenePlaybackActive = false;
let currentSceneId = null;
let editingSceneId = null;
let scenePlaybackToken = 0;
let sceneExportMode = false;

function saveEditedSceneSettings() {
  const scene = scenes.find(item => item.id === editingSceneId);
  if (!scene) return;
  scene.layers = layers;
  scene.audioEffects = audioEffects;
  scene.pitchLayers = pitchLayers.filter(layer => !layer.scenePitch);
  scene.reverseAudio = reverseAudio;
  scene.reverseVideo = reverseVideo;
  scene.pitchEngine = pitchEngine;
}

function activateSceneSettings(scene) {
  if (!scene || editingSceneId === scene.id) return;
  saveEditedSceneSettings();
  editingSceneId = scene.id;
  layers = scene.layers || [];
  audioEffects = scene.audioEffects || [];
  pitchLayers = (scene.pitchLayers || []).filter(layer => !layer.scenePitch);
  const scenePitch = Number(scene.pitchValue) || 0;
  if (scenePitch) pitchLayers.unshift({ id: 'scene-pitch-' + scene.id, semitones: scenePitch, volume: 1, scenePitch: true });
  reverseAudio = !!scene.reverseAudio;
  reverseVideo = !!scene.reverseVideo;
  pitchEngine = scene.pitchEngine || 'default';
  const reverseAudioInput = document.getElementById('reverseAudioChk');
  const reverseVideoInput = document.getElementById('reverseVideoChk');
  const pitchEngineInput = document.getElementById('pitchEngineSelect');
  if (reverseAudioInput) reverseAudioInput.checked = reverseAudio;
  if (reverseVideoInput) reverseVideoInput.checked = reverseVideo;
  if (pitchEngineInput) pitchEngineInput.value = pitchEngine;
  invalidateProcessedAudio();
  stopPitchSources();
  renderLayerList();
  renderAudioEffectList();
  renderPitchLayerList();
  updateSourceGain();
  renderSceneList();
}

async function editScene(id) {
  if (isExporting) return;
  const scene = scenes.find(item => item.id === id);
  if (!scene) return;
  if (!scene.url) { setStatus('Choose a video for this scene first.'); return; }
  scenePlaybackToken++;
  scenePlaybackActive = false;
  currentSceneId = null;
  video.pause();
  activateSceneSettings(scene);
  try {
    await loadSceneIntoVideo(scene);
    setStatus('Editing Scene ' + (scenes.indexOf(scene) + 1) + '.');
  } catch (error) {
    setStatus('Could not open scene: ' + error.message);
  }
}

function addScene() {
  if (isExporting) return;
  scenes.push({ id: ++sceneCounter, fileName: '', url: null, startValue: '0', durationValue: '', pitchValue: 0, layers: [], audioEffects: [], pitchLayers: [], reverseAudio: false, reverseVideo: false, pitchEngine: 'default' });
  renderSceneList();
}

function removeScene(id) {
  if (isExporting) return;
  const scene = scenes.find(item => item.id === id);
  if (!scene) return;
  const wasEditing = editingSceneId === id;
  if (wasEditing) {
    saveEditedSceneSettings();
    scenePlaybackToken++; scenePlaybackActive = false; currentSceneId = null;
    video.pause();
  }
  if (scene.url) URL.revokeObjectURL(scene.url);
  if (currentSceneId === id) {
    scenePlaybackToken++;
    scenePlaybackActive = false;
    currentSceneId = null;
    video.pause();
    document.getElementById('playBtn').textContent = 'Play';
  }
  scenes = scenes.filter(item => item.id !== id);
  if (wasEditing) {
    editingSceneId = null;
    const nextScene = scenes.find(item => !!item.url);
    if (nextScene) editScene(nextScene.id);
    else {
      layers = []; audioEffects = []; pitchLayers = [];
      renderLayerList(); renderAudioEffectList(); renderPitchLayerList();
      updateSourceGain();
      videoLoaded = false;
      document.getElementById('no-video').style.display = 'block';
      canvas.style.display = 'none';
      document.getElementById('playBtn').disabled = true;
      document.getElementById('proExportBtn').disabled = true;
    }
  }
  renderSceneList();
}

function setSceneStart(id, value) {
  const scene = scenes.find(item => item.id === id);
  if (scene) scene.startValue = String(Math.max(0, Number(value) || 0));
}
function setScenePitch(id, value) {
  const scene = scenes.find(item => item.id === id);
  if (!scene || isExporting) return;
  scene.pitchValue = Math.max(-48, Math.min(48, Number(value) || 0));
  if (editingSceneId === id) {
    const layerId = 'scene-pitch-' + id;
    let layer = pitchLayers.find(item => item.scenePitch);
    if (scene.pitchValue) {
      if (!layer) { layer = { id: layerId, semitones: scene.pitchValue, volume: 1, scenePitch: true }; pitchLayers.unshift(layer); }
      else layer.semitones = scene.pitchValue;
    } else if (layer) pitchLayers = pitchLayers.filter(item => !item.scenePitch);
    invalidateProcessedAudio(); updateSourceGain(); renderPitchLayerList();
    if (!video.paused && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
  }
}
function getSceneStart(scene) {
  const value = Number(scene && scene.startValue);
  return Math.max(0, Number.isFinite(value) ? value : 0);
}
function setSceneDuration(id, value) {
  const scene = scenes.find(item => item.id === id);
  if (scene) scene.durationValue = value;
}

function assignSceneFile(id, file) {
  if (isExporting || !file) return;
  const scene = scenes.find(item => item.id === id);
  if (!scene) return;
  if (scene.url) URL.revokeObjectURL(scene.url);
  scene.url = URL.createObjectURL(file);
  scene.fileName = file.name;
  scene.startValue ??= '0'; scene.pitchValue ??= 0;
  scene.layers ||= []; scene.audioEffects ||= []; scene.pitchLayers ||= [];
  renderSceneList();
  if (editingSceneId === scene.id || (!videoLoaded && editingSceneId === null)) {
    activateSceneSettings(scene);
    loadSceneIntoVideo(scene).catch(error => setStatus('Could not load scene: ' + error.message));
  }
}

function renderSceneList() {
  const list = document.getElementById('scenes-list');
  if (!list) return;
  list.innerHTML = '';
  scenes.forEach((scene, index) => {
    const row = document.createElement('div');
    row.className = scene.id === editingSceneId ? 'scene-item scene-selected' : 'scene-item';
    const inputId = 'sceneFile-' + scene.id;
    row.innerHTML = '<span class="scene-title"></span>' +
      '<input class="scene-file-input" type="file" accept="video/*" id="' + inputId + '">' +
      '<label class="scene-choose" for="' + inputId + '">Choose Video</label>' +
      '<span class="scene-file-name"></span>' +
      '<label class="scene-duration-label">Start (sec) <input class="scene-start" type="number" min="0" step="0.01"></label>' +
      '<label class="scene-duration-label">Duration (sec) <input class="scene-duration" type="number" min="0.01" step="0.01" placeholder="full"></label>' +
      '<label class="scene-duration-label">Pitch (st) <input class="scene-pitch" type="number" min="-48" max="48" step="1"></label>' +
      '<button class="scene-edit" type="button">Edit Effects</button>' +
      '<button class="scene-remove" type="button" aria-label="Remove scene">×</button>';
    row.querySelector('.scene-title').textContent = 'Clip ' + (index + 1) + (index === 0 ? ' · Main' : '');
    row.querySelector('.scene-file-name').textContent = scene.fileName || 'No video chosen';
    const startInput = row.querySelector('.scene-start');
    startInput.value = scene.startValue ?? '0';
    startInput.addEventListener('change', () => setSceneStart(scene.id, startInput.value));
    const duration = row.querySelector('.scene-duration');
    duration.value = scene.durationValue;
    duration.addEventListener('change', () => setSceneDuration(scene.id, duration.value));
    const pitch = row.querySelector('.scene-pitch');
    pitch.value = scene.pitchValue ?? 0;
    pitch.addEventListener('change', () => setScenePitch(scene.id, pitch.value));
    row.querySelector('.scene-file-input').addEventListener('change', event => assignSceneFile(scene.id, event.target.files && event.target.files[0]));
    row.querySelector('.scene-edit').addEventListener('click', () => editScene(scene.id));
    row.querySelector('.scene-remove').addEventListener('click', () => removeScene(scene.id));
    list.appendChild(row);
  });
}

function playableScenes() { return scenes.filter(scene => !!scene.url); }

function getSceneDuration(scene) {
  const value = parseFloat(scene && scene.durationValue);
  return Number.isFinite(value) && value > 0 ? value : null;
}

let sceneTransitionPending = false;
function checkScenePlaybackBoundary(force = false) {
  if (isExporting || !scenePlaybackActive || sceneTransitionPending || (!force && video.paused)) return;
  const scene = scenes.find(item => item.id === currentSceneId);
  if (!scene) return;
  const sceneLimit = getSceneDuration(scene);
  const sceneEnd = getSceneStart(scene) + (sceneLimit === null ? video.duration : sceneLimit);
  if (video.currentTime >= Math.min(sceneEnd, video.duration)) {
    video.pause();
    advanceScenePlayback();
  }
}

async function loadSceneIntoVideo(scene) {
  if (!scene || !scene.url) throw new Error('Choose a video for this scene first.');
  const sameVideo = video.currentSrc === scene.url || video.src === scene.url;
  currentVideoUrl = scene.url;
  if (reverseLayerVideo.src !== scene.url) {
    reverseLayerVideo.pause();
    reverseLayerVideo.src = scene.url;
    reverseLayerVideo.load();
  }
  if (!sameVideo || video.readyState < 1) {
    video.pause();
    video.onloadedmetadata = null;
    videoLoaded = false;
    await new Promise((resolve, reject) => {
      const onReady = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error('The scene video could not be decoded.')); };
      const cleanup = () => { video.removeEventListener('loadedmetadata', onReady); video.removeEventListener('error', onError); };
      video.addEventListener('loadedmetadata', onReady, { once: true });
      video.addEventListener('error', onError, { once: true });
      video.src = scene.url;
      video.load();
    });
  }
  if (!sceneExportMode || !canvas.width || !canvas.height) {
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    setupFramebuffers(canvas.width, canvas.height);
  }
  document.getElementById('no-video').style.display = 'none';
  canvas.style.display = 'block';
  document.getElementById('playBtn').disabled = false;
  document.getElementById('proExportBtn').disabled = false;
  videoLoaded = true;
  video.currentTime = Math.min(getSceneStart(scene), Math.max(0, video.duration - 0.001));
  if (!animFrame) renderLoop();
  await decodeVideoAudio();
  return true;
}


document.getElementById('exampleVideoSelect').addEventListener('change', async function() {
  const select = this;
  const url = select.value;
  if (!url) return;
  const name = select.options[select.selectedIndex].text;
  select.disabled = true;
  setStatus('Loading example: ' + name + '…');
  try {
    scenePlaybackToken++; scenePlaybackActive = false; currentSceneId = null;
    saveEditedSceneSettings();
    let mainScene = scenes[0];
    if (!mainScene) {
      mainScene = { id: ++sceneCounter, fileName: name, url, durationValue: '', layers: [], audioEffects: [], pitchLayers: [], isMain: true };
      scenes.unshift(mainScene);
    } else {
      mainScene.url = url;
      mainScene.fileName = name;
      mainScene.isMain = true;
    }
    activateSceneSettings(mainScene);
    renderSceneList();
    currentVideoUrl = url;
    video.pause();
    videoLoaded = false;
    reverseLayerVideo.pause();
    reverseLayerVideo.src = url;
    reverseLayerVideo.load();
    video.onloadedmetadata = function() {
      const w = video.videoWidth, h = video.videoHeight;
      canvas.width = w; canvas.height = h;
      setupFramebuffers(w, h);
      document.getElementById('no-video').style.display = 'none';
      canvas.style.display = 'block';
      document.getElementById('playBtn').disabled = false;
      document.getElementById('proExportBtn').disabled = false;
      videoLoaded = true;
      setStatus('Loaded: ' + name + ' (' + w + '×' + h + ')');
      if (!animFrame) renderLoop();
      decodeVideoAudio().then(() => {
        if (audioBuffer) setStatus('Loaded: ' + name + ' (' + w + '×' + h + ') — audio decoded');
      });
      if (video.readyState >= 2) renderFrame();
      else video.addEventListener('loadeddata', () => renderFrame(), { once: true });
      video.currentTime = Math.max(getSceneStart(mainScene), getMainStartTime());
    };
    video.onerror = function() {
      videoLoaded = false;
      setStatus('Could not load example: ' + name);
    };
    video.src = url;
    video.load();
  } catch (error) {
    console.error('Example video load failed:', error);
    setStatus('Could not load example: ' + name);
  } finally {
    select.disabled = false;
    select.value = '';
  }
});

function loadMainVideoFile(file) {
  if (!file) return;
  scenePlaybackToken++; scenePlaybackActive = false; currentSceneId = null;
  saveEditedSceneSettings();
  const mainUrl = URL.createObjectURL(file);
  let mainScene = scenes[0];
  if (!mainScene) {
    mainScene = { id: ++sceneCounter, fileName: file.name, url: mainUrl, durationValue: '', layers: [], audioEffects: [], pitchLayers: [] };
    scenes.unshift(mainScene);
  } else {
    if (mainScene.url) URL.revokeObjectURL(mainScene.url);
    mainScene.url = mainUrl; mainScene.fileName = file.name; mainScene.isMain = true;
  }
  activateSceneSettings(mainScene);
  renderSceneList();
  currentVideoUrl = mainUrl;
  video.pause();
  videoLoaded = false;
  reverseLayerVideo.pause();
  reverseLayerVideo.src = currentVideoUrl;
  reverseLayerVideo.load();
  video.src = currentVideoUrl;
  video.load();
  video.onloadedmetadata = function() {
    const w = video.videoWidth, h = video.videoHeight;
    canvas.width = w; canvas.height = h;
    setupFramebuffers(w, h);
    document.getElementById('no-video').style.display = 'none';
    canvas.style.display = 'block';
    document.getElementById('playBtn').disabled     = false;
    document.getElementById('proExportBtn').disabled  = false;
    videoLoaded = true;
    setStatus(`Loaded: ${file.name} (${w}×${h})`);
    if (!animFrame) renderLoop();
    decodeVideoAudio().then(() => {
      if (audioBuffer) setStatus(`Loaded: ${file.name} (${w}×${h}) — audio decoded`);
    });
    if (video.readyState >= 2) {
      renderFrame();
    } else {
      video.addEventListener('loadeddata', () => renderFrame(), { once: true });
    }
    video.currentTime = Math.max(getSceneStart(mainScene), getMainStartTime());
  };
}
window.loadMainVideoFile = loadMainVideoFile;
window.applyVegEffectStack = function(entries) {
  saveEditedSceneSettings();
  layers.forEach(layer => {
    if (layer.lutTex) gl.deleteTexture(layer.lutTex);
    if (layer.curveTex) gl.deleteTexture(layer.curveTex);
    if (layer.dispTex) gl.deleteTexture(layer.dispTex);
    if (layer.imageTex) gl.deleteTexture(layer.imageTex);
    if (layer.meshTex) gl.deleteTexture(layer.meshTex);
    if (layer.dispVideo) { layer.dispVideo.pause(); layer.dispVideo.src = ''; }
    if (layer.dispUrl) URL.revokeObjectURL(layer.dispUrl);
  });
  layers = (entries || []).map(item => ({ id: ++layerCounter, effect: item.effect, params: { ...(item.params || {}) } }));
  const activeScene = scenes.find(scene => scene.id === editingSceneId) || scenes[0];
  if (activeScene) activeScene.layers = layers;
  renderLayerList();
  if (videoLoaded) renderFrame();
  return layers.length;
};
document.getElementById('fileInput').addEventListener('change', e => loadMainVideoFile(e.target.files[0]));

function togglePlay() {
  if (isExporting) return;
  if (!video.paused) {
    video.pause();
    document.getElementById('playBtn').textContent = 'Play';
    return;
  }
  if (scenePlaybackActive && currentSceneId !== null) {
    video.play().then(() => document.getElementById('playBtn').textContent = 'Pause').catch(() => {});
    return;
  }
  const queue = playableScenes();
  if (queue.length) {
    const token = ++scenePlaybackToken;
    scenePlaybackActive = true;
    startSceneAt(0, token);
    return;
  }
  if (!videoLoaded) return;
  video.play();
  document.getElementById('playBtn').textContent = 'Pause';
}

async function startSceneAt(index, token) {
  const queue = playableScenes();
  if (token !== scenePlaybackToken || index >= queue.length) { sceneTransitionPending = false; return; }
  const scene = queue[index];
  currentSceneId = scene.id;
  activateSceneSettings(scene);
  try {
    await loadSceneIntoVideo(scene);
    if (token !== scenePlaybackToken) { sceneTransitionPending = false; return; }
    if (!video.paused) video.pause();
    await video.play();
    sceneTransitionPending = false;
    document.getElementById('playBtn').textContent = 'Pause';
  } catch (error) {
    sceneTransitionPending = false;
    scenePlaybackActive = false;
    currentSceneId = null;
    document.getElementById('playBtn').textContent = 'Play';
    setStatus('Scene playback failed: ' + error.message);
  }
}

function advanceScenePlayback() {
  if (!scenePlaybackActive || isExporting || sceneTransitionPending) return;
  const queue = playableScenes();
  const index = queue.findIndex(scene => scene.id === currentSceneId);
  if (index < 0 || index + 1 >= queue.length) {
    sceneTransitionPending = false;
    scenePlaybackActive = false;
    currentSceneId = null;
    document.getElementById('playBtn').textContent = 'Play';
    return;
  }
  sceneTransitionPending = true;
  startSceneAt(index + 1, scenePlaybackToken);
}

video.addEventListener('timeupdate', () => checkScenePlaybackBoundary());
video.addEventListener('ended', () => {
  if (!isExporting && scenePlaybackActive) { checkScenePlaybackBoundary(true); return; }
  if (!isExporting) document.getElementById('playBtn').textContent = 'Play';
});

function addLayer() {
  layers.push({ id: ++layerCounter, effect: null, params: {} });
  renderLayerList();
}

const DESCRIBABLE_EFFECTS = ['Polar Displace','Wave','Ripple','Swirl','Fisheye','Sphere','Cylinder','Hue','Hue2','Brightness','Contrast','Saturation','Solarize','Threshold','Mirror','HFlip','VFlip','Invert','Offset','Scroll','Stretch','Rotate','LensCorrection','Shake','Zoom Blur','Turbulence'];

function describedEffectParams(effect, item) {
  const clamp = (v, lo, hi, fallback) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fallback; };
  const strength = clamp(item.strength, 0, 100, 45);
  const frequency = clamp(item.frequency, 0.2, 20, 6);
  const speed = clamp(item.speed, -5, 5, 0.5);
  const hue = clamp(item.hue, -180, 180, 45);
  const x = clamp(item.x, 0, 1, 0.5);
  const y = clamp(item.y, 0, 1, 0.5);
  const direction = ({horizontal:0, vertical:90, diagonal:45, radial:0})[item.direction] ?? 0;
  switch (effect) {
    case 'Polar Displace': return {strength, frequency, speed};
    case 'Wave': return {xFreq:frequency, yFreq:frequency * 0.72, xAmp:strength * 0.16, yAmp:strength * 0.12, xSpeed:speed, ySpeed:-speed * 0.7};
    case 'Ripple': return {amp:strength * 0.0008, freq:frequency, speed, x, y};
    case 'Swirl': return {strength, radiusWidth:0.5, radiusHeight:0.5, centerX:x, centerY:y};
    case 'Fisheye': case 'Sphere': return {amount:strength, radiusWidth:0.45, radiusHeight:0.45, centerX:x, centerY:y};
    case 'Cylinder': return {amount:strength, width:100};
    case 'Hue': case 'Hue2': return {angle:hue};
    case 'Brightness': case 'Contrast': case 'Saturation': return {amount:(strength - 50) * 2};
    case 'Solarize': return {threshold:1 - strength / 100};
    case 'Threshold': return {strength};
    case 'Mirror': return {angle:direction, x, y};
    case 'Offset': return {x:(x - 0.5) * strength / 100, y:(y - 0.5) * strength / 100};
    case 'Scroll': return {speedX:speed * (item.direction === 'vertical' ? 0 : 0.1), speedY:speed * (item.direction === 'vertical' ? 0.1 : 0)};
    case 'Stretch': return {stretchX:item.direction === 'vertical' ? 1 : 1 + strength / 100, stretchY:item.direction === 'vertical' ? 1 + strength / 100 : 1};
    case 'Rotate': return {angle:hue || direction};
    case 'LensCorrection': return {k1:(strength - 50) / 100, k2:(strength - 50) / 200};
    case 'Shake': return {strength:strength / 5};
    case 'Zoom Blur': return {strength, samples:18, x, y};
    case 'Turbulence': return {octaves:4, detailZoom:Math.max(0.2, frequency / 5), phase:0, speed, strength:strength * 0.25, axis:0};
    default: return {};
  }
}

async function buildDescribedEffect() {
  const input = document.getElementById('effectDescriptionInput');
  const button = document.getElementById('buildDescribedEffectBtn');
  const status = document.getElementById('effectDescriptionStatus');
  const description = String(input && input.value || '').trim();
  if (!description) { status.textContent = 'Describe an effect first.'; input && input.focus(); return; }
  if (isExporting) return;
  if (!window.websim || !window.websim.chat || !window.websim.chat.completions) { status.textContent = 'AI effect builder is unavailable.'; return; }
  button.disabled = true;
  button.textContent = 'Making…';
  status.textContent = '';
  const schema = {
    type:'object', additionalProperties:false, required:['effects'],
    properties:{effects:{type:'array', minItems:1, maxItems:3, items:{
      type:'object', additionalProperties:false,
      required:['effect','strength','frequency','speed','hue','x','y','direction'],
      properties:{
        effect:{type:'string', enum:DESCRIBABLE_EFFECTS},
        strength:{type:'number', minimum:0, maximum:100},
        frequency:{type:'number', minimum:0.2, maximum:20},
        speed:{type:'number', minimum:-5, maximum:5},
        hue:{type:'number', minimum:-180, maximum:180},
        x:{type:'number', minimum:0, maximum:1}, y:{type:'number', minimum:0, maximum:1},
        direction:{type:'string', enum:['horizontal','vertical','diagonal','radial']}
      }
    }}}
  };
  try {
    const completion = await window.websim.chat.completions.create({
      messages:[
        {role:'system', content:'Turn the user’s visual-effect description into one to three layers chosen ONLY from the supplied effect enum. Return practical settings in the schema. Strength is 0-100, frequency 0.2-20, speed -5 to 5, hue -180 to 180, center x/y 0-1. Strength 50 is neutral for brightness/contrast/saturation. Prefer Polar Displace for procedural radial/polar distortions. Never return code, prose, or effects outside the enum.'},
        {role:'user', content:description}
      ], schema
    });
    if (isExporting) return;
    const plan = JSON.parse(completion.content);
    const chosen = Array.isArray(plan.effects) ? plan.effects.slice(0,3).filter(row => row && DESCRIBABLE_EFFECTS.includes(row.effect)) : [];
    if (!chosen.length) throw new Error('No supported effect was returned. Try describing the look another way.');
    chosen.forEach(row => layers.push({id:++layerCounter, effect:row.effect, params:describedEffectParams(row.effect,row)}));
    renderLayerList();
    status.textContent = 'Added: ' + chosen.map(row => row.effect).join(' + ');
    input.value = '';
  } catch (error) {
    console.warn('Effect description failed:', error);
    status.textContent = error && error.message ? error.message : 'Could not make that effect.';
  } finally {
    button.disabled = false;
    button.textContent = 'Make';
  }
}

document.getElementById('buildDescribedEffectBtn').addEventListener('click', buildDescribedEffect);
document.getElementById('effectDescriptionInput').addEventListener('keydown', event => { if (event.key === 'Enter') buildDescribedEffect(); });

function setupPlaysMilestone() {
  const badge = document.getElementById('playsMilestone');
  const close = document.getElementById('closePlaysMilestone');
  try { if (localStorage.getItem('ihtx-300-plays-dismissed') === '1') badge.hidden = true; } catch (_) {}
  close.addEventListener('click', () => { badge.hidden = true; try { localStorage.setItem('ihtx-300-plays-dismissed','1'); } catch (_) {} });
}
setupPlaysMilestone();

function removeLayer(id) {
  const layer = layers.find(l => l.id === id);
  if (layer) {
    if (layer.lutTex)   gl.deleteTexture(layer.lutTex);
    if (layer.curveTex) gl.deleteTexture(layer.curveTex);
    if (layer.dispTex)  gl.deleteTexture(layer.dispTex);
    if (layer.imageTex) gl.deleteTexture(layer.imageTex);
    if (layer.meshTex) { gl.deleteTexture(layer.meshTex); layer.meshTex = null; }
    if (layer.dispVideo) { layer.dispVideo.pause(); layer.dispVideo.src = ''; }
    if (layer.dispUrl)   URL.revokeObjectURL(layer.dispUrl);
  }
  layers = layers.filter(l => l.id !== id);
  renderLayerList();
  updateSourceGain();
  stopPitchSources();
  if (!video.paused && !isExporting && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}

function moveLayer(id, dir) {
  const idx = layers.findIndex(l => l.id === id);
  const to = idx + dir;
  if (idx === -1 || to < 0 || to >= layers.length) return;
  const [layer] = layers.splice(idx, 1);
  layers.splice(to, 0, layer);
  renderLayerList();
}

function getVideoEffectCode(layer) {
  const shaderMap = {
    'Hue': FRAG_HUE, 'Wave': FRAG_WAVE, 'NBFX Wiggle': FRAG_NBFX_WIGGLE, 'Kinemaster Wave Warp': FRAG_WAVE, 'Kinemaster Ripple': FRAG_WAVE, 'Turbulence': FRAG_TURBULENCE, 'Wave-inner': FRAG_WAVE_INNER,
    'Fisheye': FRAG_FISHEYE, 'Sphere': FRAG_SPHERE, 'Cylinder': FRAG_CYLINDER, 'Swirl': FRAG_SWIRL,
    'Mirror': FRAG_MIRROR, 'HFlip': FRAG_HFLIP, 'VFlip': FRAG_VFLIP, 'Invert': FRAG_INVERT,
  'Solarize': FRAG_SOLARIZE, 'Gradient Map': FRAG_GRADIENTMAP, 'Channel Remap': FRAG_REMAP,
    'LUT Stealer': FRAG_LUT, 'Invert Luminosity': FRAG_LUT, 'Saturation': FRAG_SATURATION,
    'Color Curves': FRAG_CURVES, 'Hue2': FRAG_HUE2, 'MegaPhoto Hue Cycle': FRAG_MEGA_HUE_CYCLE, 'Brightness': FRAG_BRIGHTNESS,
    'Threshold': FRAG_THRESHOLD, 'Color Exchange': FRAG_COLOR_EXCHANGE, 'Gain': FRAG_GAIN, 'Gamma': FRAG_GAMMA, 'Contrast': FRAG_CONTRAST, 'Difference Reverse': FRAG_DIFFERENCE_REVERSE,
    'LensCorrection': FRAG_LENSCORRECTION, 'Offset': FRAG_OFFSET, 'Scroll': FRAG_SCROLL,
    'Rotate': FRAG_ROTATE, 'AVS Rotation': FRAG_AVS_ROTATION, 'Stretch': FRAG_STRETCH, 'Mesh Warp': FRAG_MESH_WARP, 'GM91Deform': FRAG_GM91DEFORM,
    'GM89Deform': FRAG_GM89DEFORM, 'Displacement Map': FRAG_DISPMAP, 'Polar Displace': FRAG_POLAR_DISPLACEMENT, 'Polar Displacement Map': FRAG_POLAR_MAP, 'Height Map': FRAG_HEIGHTMAP, 'Fat Height Map': FRAG_HEIGHTMAP, 'Ripple': FRAG_RIPPLE,
    'Shake': FRAG_SHAKE, 'Split Normal': FRAG_SPLIT, 'Zoom Blur': FRAG_ZOOMBLUR,
    'Insect Vision': FRAG_INSECTVISION, 'TV Simulator': FRAG_TVSIM, 'TV Simulator Displacement Map': FRAG_DISPMAP, 'Image': FRAG_IMAGE_EFFECT
  };
  const specialCode = {
    'Speed': typeof getVideoSpeed === 'function' ? getVideoSpeed.toString() : '',
    'Timecode': typeof makeTimecodeTexture === 'function' ? makeTimecodeTexture.toString() : '',
    'Image': typeof drawImageEffect === 'function' ? drawImageEffect.toString() : ''
  };
  const fragmentShader = shaderMap[layer.effect];
  const settings = serializeVideoEffect(layer);
  return {
    kind: 'websim-effect-code',
    effect: layer.effect,
    settings,
    code: {
      language: fragmentShader ? 'GLSL ES 1.00' : 'JavaScript',
      vertexShader: fragmentShader ? VERT_SRC : undefined,
      fragmentShader: fragmentShader || undefined,
      implementationCode: specialCode[layer.effect] || undefined,
      uniformSetupCode: typeof applyLayerUniforms === 'function' ? applyLayerUniforms.toString() : undefined
    }
  };
}

function getAudioEffectCode(fx) {
  const functionsByType = {
    'Wave Hammer': ['waveHammerChannel', 'applyWaveHammer'],
    'Vibrato': ['applyVibrato'],
    'Vocoder': ['getVocoderCarrier', 'makeVocoderBandpass', 'filterVocoderBand', 'applyVocoder'],
    'Second Vocoder': ['makeVocoderBandpass', 'filterVocoderBand', 'resampleCarrierChannel', 'applySecondVocoder'],
    'Audio Chord': ['makeVocoderBandpass', 'filterVocoderBand', 'makeVocoderLowpass', 'makeChordCarrier', 'parseAudioChordNotes', 'applyAudioChord'],
    'Bitcrusher': ['applyBitcrusher'],
    'Crazy Diamond': ['applyCrazyDiamond'],
    'Autotune': ['detectAutotunePitch', 'applyAutotune']
  };
  const sourceCode = (functionsByType[fx.type] || []).map(name => {
    const fn = globalThis[name];
    return typeof fn === 'function' ? fn.toString() : '';
  }).filter(Boolean).join('\n\n');
  return { kind: 'websim-audio-effect-code', effect: fx.type, params: JSON.parse(JSON.stringify(fx.params)), language: 'JavaScript', sourceCode };
}

async function copyEffectCode(kind, id) {
  const entry = kind === 'video' ? layers.find(item => item.id === id) : audioEffects.find(item => item.id === id);
  if (!entry) return;
  const payload = kind === 'video' ? getVideoEffectCode(entry) : getAudioEffectCode(entry);
  const json = JSON.stringify(payload, null, 2);
  try {
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(json);
    else throw new Error('Clipboard API unavailable');
  } catch (_) {
    const field = document.createElement('textarea');
    field.value = json; field.setAttribute('readonly', '');
    field.style.position = 'fixed'; field.style.opacity = '0';
    document.body.appendChild(field); field.select();
    const copied = document.execCommand('copy'); field.remove();
    if (!copied) { setStatus('Could not copy effect code. Please select and copy manually.'); return; }
  }
  setStatus('Copied ' + payload.effect + ' effect code to clipboard.');
}

const MESH_COLS = 5, MESH_ROWS = 5, MESH_MAP_SIZE = 256;
function meshGridCols(layer) { return Math.max(2, Math.min(16, Math.round(Number(layer.params.gridCols) || MESH_COLS))); }
function meshGridRows(layer) { return Math.max(2, Math.min(16, Math.round(Number(layer.params.gridRows) || MESH_ROWS))); }
function meshDefaultPoints(cols = MESH_COLS, rows = MESH_ROWS) {
  return Array.from({ length: cols * rows }, (_, i) => ({ x: (i % cols) / (cols - 1), y: Math.floor(i / cols) / (rows - 1) }));
}
function ensureMeshPoints(layer) {
  const cols = meshGridCols(layer), rows = meshGridRows(layer);
  layer.params.gridCols = cols; layer.params.gridRows = rows;
  if (!Array.isArray(layer.params.points) || layer.params.points.length !== cols * rows) layer.params.points = meshDefaultPoints(cols, rows);
  layer.params.points = layer.params.points.map((point, i) => ({
    x: Math.max(0, Math.min(1, Number.isFinite(Number(point && point.x)) ? Number(point.x) : (i % cols) / (cols - 1))),
    y: Math.max(0, Math.min(1, Number.isFinite(Number(point && point.y)) ? Number(point.y) : Math.floor(i / cols) / (rows - 1)))
  }));
  return layer.params.points;
}
function meshCatmull(a, b, c, d, t) {
  return 0.5 * ((2 * b) + (-a + c) * t + (2*a - 5*b + 4*c - d) * t*t + (-a + 3*b - 3*c + d) * t*t*t);
}
function meshSample(points, u, v, curves, cols = MESH_COLS, rows = MESH_ROWS) {
  const gx = Math.max(0, Math.min(cols - 1, u * (cols - 1)));
  const gy = Math.max(0, Math.min(rows - 1, v * (rows - 1)));
  const ix = Math.min(cols - 2, Math.floor(gx)), iy = Math.min(rows - 2, Math.floor(gy));
  const tx = gx - ix, ty = gy - iy;
  const get = (x, y) => points[Math.max(0, Math.min(rows - 1, y)) * cols + Math.max(0, Math.min(cols - 1, x))];
  const coord = key => {
    if (!curves) {
      const a = get(ix, iy)[key], b = get(ix + 1, iy)[key], c = get(ix, iy + 1)[key], d = get(ix + 1, iy + 1)[key];
      return (a * (1-tx) + b * tx) * (1-ty) + (c * (1-tx) + d * tx) * ty;
    }
    const sampledRows = [];
    for (let row = iy - 1; row <= iy + 2; row++) sampledRows.push(meshCatmull(get(ix-1,row)[key], get(ix,row)[key], get(ix+1,row)[key], get(ix+2,row)[key], tx));
    return Math.max(0, Math.min(1, meshCatmull(sampledRows[0], sampledRows[1], sampledRows[2], sampledRows[3], ty)));
  };
  return { x: coord('x'), y: coord('y') };
}
function ensureMeshTexture(layer) {
  const points = ensureMeshPoints(layer), cols = meshGridCols(layer), rows = meshGridRows(layer);
  if (!layer.meshTex) {
    layer.meshTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, layer.meshTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    layer.meshTextureVersion = -1;
  }
  if (layer.meshTextureVersion !== (layer.meshVersion || 0)) {
    if (!layer.meshMapCanvas) { layer.meshMapCanvas = document.createElement('canvas'); layer.meshMapCanvas.width = layer.meshMapCanvas.height = MESH_MAP_SIZE; }
    const ctx = layer.meshMapCanvas.getContext('2d');
    const image = ctx.createImageData(MESH_MAP_SIZE, MESH_MAP_SIZE);
    const curves = !!layer.params.curves;
    for (let y = 0; y < MESH_MAP_SIZE; y++) for (let x = 0; x < MESH_MAP_SIZE; x++) {
      const u = x / (MESH_MAP_SIZE - 1), v = y / (MESH_MAP_SIZE - 1);
      const warped = meshSample(points, u, v, curves, cols, rows);
      const point = warped;
      const offset = (y * MESH_MAP_SIZE + x) * 4;
      image.data[offset] = Math.round(point.x * 255); image.data[offset+1] = Math.round((1 - point.y) * 255);
      image.data[offset+2] = 0; image.data[offset+3] = 255;
    }
    ctx.putImageData(image, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, layer.meshTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, layer.meshMapCanvas);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    layer.meshTextureVersion = layer.meshVersion || 0;
  }
  return layer.meshTex;
}
function drawMeshEditor(layer, canvasEl) {
  if (!canvasEl) return;
  const ctx = canvasEl.getContext('2d'), points = ensureMeshPoints(layer), cols = meshGridCols(layer), rows = meshGridRows(layer), w = canvasEl.width, h = canvasEl.height;
  ctx.clearRect(0, 0, w, h); ctx.fillStyle = '#101827'; ctx.fillRect(0, 0, w, h);
  const px = p => ({ x: p.x * w, y: p.y * h });
  ctx.lineWidth = 1.2; ctx.strokeStyle = 'rgba(134,210,255,.72)';
  const drawCurve = arr => {
    ctx.beginPath();
    for (let i = 0; i < arr.length - 1; i++) {
      const p0 = arr[Math.max(0, i-1)], p1 = arr[i], p2 = arr[i+1], p3 = arr[Math.min(arr.length-1, i+2)];
      const steps = layer.params.curves ? 12 : 1;
      for (let s = 0; s <= steps; s++) {
        if (i > 0 && s === 0) continue;
        const t = s / steps, a = px(p1), b = px(p2);
        const q = layer.params.curves ? { x: meshCatmull(p0.x,p1.x,p2.x,p3.x,t)*w, y: meshCatmull(p0.y,p1.y,p2.y,p3.y,t)*h } : { x: a.x*(1-t)+b.x*t, y: a.y*(1-t)+b.y*t };
        if (i === 0 && s === 0) ctx.moveTo(q.x,q.y); else ctx.lineTo(q.x,q.y);
      }
    }
    ctx.stroke();
  };
  for (let row = 0; row < rows; row++) drawCurve(points.slice(row*cols, (row+1)*cols));
  for (let col = 0; col < cols; col++) drawCurve(Array.from({length:rows}, (_,row) => points[row*cols+col]));
  points.forEach(p => { const q=px(p); ctx.beginPath(); ctx.arc(q.x,q.y,6.5,0,Math.PI*2); ctx.fillStyle='#f4fbff'; ctx.fill(); ctx.lineWidth=2; ctx.strokeStyle='#168ed0'; ctx.stroke(); });
}
function renderMeshEditor(id) {
  const layer = layers.find(item => item.id === id), editor = document.getElementById(`mesh-editor-${id}`);
  if (!layer || !editor) return;
  ensureMeshPoints(layer); drawMeshEditor(layer, editor);
  if (editor.dataset.bound) return; editor.dataset.bound = '1';
  let dragging = -1;
  const getPoint = event => { const rect=editor.getBoundingClientRect(); return {x:Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width)), y:Math.max(0,Math.min(1,(event.clientY-rect.top)/rect.height))}; };
  editor.addEventListener('pointerdown', event => {
    const p=getPoint(event), pts=ensureMeshPoints(layer); let best=0, distance=Infinity;
    pts.forEach((q,i)=>{const d=Math.hypot((q.x-p.x)*editor.width,(q.y-p.y)*editor.height);if(d<distance){distance=d;best=i;}});
    if(distance>28) return; dragging=best; editor.setPointerCapture(event.pointerId); event.preventDefault();
  });
  editor.addEventListener('pointermove', event => {
    if(dragging<0) return; const p=getPoint(event); layer.params.points[dragging]=p; layer.meshVersion=(layer.meshVersion||0)+1;
    drawMeshEditor(layer, editor); ensureMeshTexture(layer); if(videoLoaded) renderFrame(); event.preventDefault();
  });
  const stop = () => { dragging=-1; }; editor.addEventListener('pointerup',stop); editor.addEventListener('pointercancel',stop);
}
function resizeMeshGrid(id, axis, value) {
  const layer=layers.find(item=>item.id===id); if(!layer) return;
  const oldCols=meshGridCols(layer), oldRows=meshGridRows(layer), oldPoints=ensureMeshPoints(layer).map(p=>({x:p.x,y:p.y}));
  const next=Math.max(2,Math.min(16,Math.round(Number(value)||5)));
  const cols=axis==='cols'?next:oldCols, rows=axis==='rows'?next:oldRows;
  if(cols===oldCols && rows===oldRows) return;
  layer.params.gridCols=cols; layer.params.gridRows=rows;
  layer.params.points=Array.from({length:cols*rows},(_,i)=>meshSample(oldPoints,(i%cols)/(cols-1),Math.floor(i/cols)/(rows-1),!!layer.params.curves,oldCols,oldRows));
  layer.meshVersion=(layer.meshVersion||0)+1;
  const colsInput=document.getElementById(`mesh-cols-${id}`), rowsInput=document.getElementById(`mesh-rows-${id}`);
  if(colsInput) colsInput.value=cols; if(rowsInput) rowsInput.value=rows;
  const count=document.getElementById(`mesh-grid-count-${id}`); if(count) count.textContent=`${cols} × ${rows} grid · drag points`;
  drawMeshEditor(layer,document.getElementById(`mesh-editor-${id}`)); ensureMeshTexture(layer); if(videoLoaded) renderFrame();
}
function setMeshCurves(id, enabled) {
  const layer=layers.find(item=>item.id===id); if(!layer) return; layer.params.curves=!!enabled; layer.meshVersion=(layer.meshVersion||0)+1;
  renderMeshEditor(id); ensureMeshTexture(layer); if(videoLoaded) renderFrame();
}function renderLayerList() {
  const container = document.getElementById('layers-list');
  container.innerHTML = '';
  layers.forEach((layer, idx) => {
    const div = document.createElement('div');
    div.className = 'layer-item';
    div.innerHTML = `
      <div class="layer-header">
        <span class="layer-title">Layer ${idx + 1}</span>
        <button class="effect-copy-json" type="button" onclick="copyEffectCode('video',${layer.id})" title="Copy this effect code as JSON">Copy Code</button>
        <button class="layer-move" onclick="moveLayer(${layer.id},-1)" ${idx === 0 ? 'disabled' : ''} title="Move up">▲</button>
        <button class="layer-move" onclick="moveLayer(${layer.id},1)" ${idx === layers.length - 1 ? 'disabled' : ''} title="Move down">▼</button>
        <button class="layer-del" onclick="removeLayer(${layer.id})">✕</button>
      </div>
      <div class="layer-body">${renderLayerBody(layer)}</div>`;
    div.querySelectorAll('.layer-body input[type="number"], .layer-body input[type="range"]').forEach(input => {
      input.removeAttribute('min');
      input.removeAttribute('max');
      if (input.type === 'range') input.type = 'number';
    });
    container.appendChild(div);
    if (layer.effect === 'Color Curves') renderCurveGraph(layer.id);
    if (layer.effect === 'Mesh Warp') renderMeshEditor(layer.id);
  });
}

function renderLayerBody(layer) {
  const id = layer.id;
  const effBtn = `<button class="effect-type-btn" onclick="openEffectDropdown(event,${id})">${layer.effect || 'None ▾'}</button>`;
  let p = '';

  if (layer.effect === 'NBFX Wiggle') {
    p = `
      <div class="param-group">
        <span class="param-label">Rate</span><input class="param-input" type="number" min="1" max="100" step="1" value="${layer.params.rate ?? 25}" onchange="setParam(${id},'rate',this.value)">
        <span class="param-label">Strength</span><input class="param-input" type="number" min="0" max="400" step="1" value="${layer.params.strength ?? 50}" onchange="setParam(${id},'strength',this.value)">
        <span class="param-label">Drift</span><input class="param-input" type="number" min="0" max="100" step="0.1" value="${layer.params.drift ?? 5}" onchange="setParam(${id},'drift',this.value)">
        <span class="param-label">Crop</span><input class="param-input" type="number" min="0" max="90" step="1" value="${layer.params.crop ?? 0}" onchange="setParam(${id},'crop',this.value)">
      </div>
      <div class="param-group">
        <label class="toggle-label"><input type="checkbox" ${layer.params.vertical ? 'checked' : ''} onchange="setParamBool(${id},'vertical',this.checked)"><span>Vertical</span></label>
        <span class="param-label">Mode</span><select class="param-input" onchange="setParam(${id},'mode',this.value)"><option value="0" ${Number(layer.params.mode ?? 0) === 0 ? 'selected' : ''}>Wiggle</option><option value="1" ${Number(layer.params.mode) === 1 ? 'selected' : ''}>Split</option></select>
      </div>
      <div class="effect-credit">Credits to TheReal534</div>`;
  } else if (layer.effect === 'Mesh Warp') {
    ensureMeshPoints(layer);
    p = `<canvas id="mesh-editor-${id}" class="mesh-editor" width="480" height="270" aria-label="Drag mesh points to warp the image"></canvas>
      <div class="param-group mesh-options">
        <label class="mesh-size"><span>Columns</span><input id="mesh-cols-${id}" class="param-input" type="number" min="2" max="16" step="1" value="${layer.params.gridCols}" onchange="resizeMeshGrid(${id},'cols',this.value)"></label>
        <label class="mesh-size"><span>Rows</span><input id="mesh-rows-${id}" class="param-input" type="number" min="2" max="16" step="1" value="${layer.params.gridRows}" onchange="resizeMeshGrid(${id},'rows',this.value)"></label>
        <label class="mesh-size"><span>Strength (%)</span><input class="param-input" type="number" min="0" max="100" step="1" value="${layer.params.strength ?? 100}" onchange="setParam(${id},'strength',this.value)"></label>
        <label class="mesh-size"><span>Edges</span><select class="param-input" aria-label="Mesh Warp edge behavior" onchange="setParamString(${id},'edgeMode',this.value);renderFrame()"><option value="default" ${(layer.params.edgeMode || 'default') === 'default' ? 'selected' : ''}>Default</option><option value="transparent" ${layer.params.edgeMode === 'transparent' ? 'selected' : ''}>Transparent</option><option value="tile" ${layer.params.edgeMode === 'tile' ? 'selected' : ''}>Tile</option></select></label>
        <label class="toggle-label"><input type="checkbox" ${layer.params.curves ? 'checked' : ''} onchange="setMeshCurves(${id},this.checked)"><span>Curves</span></label>
        <span id="mesh-grid-count-${id}" class="param-label">${layer.params.gridCols} × ${layer.params.gridRows} grid · drag points</span>
      </div>`;
    } else if (layer.effect === 'Image') {
    p = `<div class="param-group">
      <input type="file" id="imageInput-${id}" accept="image/*" style="position:absolute;width:0;height:0;opacity:0;overflow:hidden" onchange="handleImageEffectFile(event,${id})">
      <label for="imageInput-${id}" class="toolbar-btn">Choose Image</label>
      <span class="param-label">${layer.imageName || 'No image chosen'}</span>
    </div>
    <div class="param-group">
      <span class="param-label">Effect X (%)</span>
      <input class="param-input" type="number" value="${layer.params.x ?? 0}" step="1" min="-100" max="100" title="Move the image effect horizontally; the video stays fixed" onchange="setParam(${id},'x',this.value)">
      <span class="param-label">Effect Y (%)</span>
      <input class="param-input" type="number" value="${layer.params.y ?? 0}" step="1" min="-100" max="100" title="Move the image effect vertically; the video stays fixed" onchange="setParam(${id},'y',this.value)">
      <span class="param-label">Size (%)</span>
      <input class="param-input" type="number" value="${layer.params.size ?? 30}" step="1" min="1" max="300" onchange="setParam(${id},'size',this.value)">
    </div>
    <div class="param-group">
      <span class="param-label">Blend</span>
      <select class="param-input" onchange="setImageBlendMode(${id},this.value)">
        <option value="none" ${(layer.params.blendMode || 'none') === 'none' ? 'selected' : ''}>None</option>
        <option value="adding" ${layer.params.blendMode === 'adding' ? 'selected' : ''}>Adding</option>
        <option value="multiply" ${layer.params.blendMode === 'multiply' ? 'selected' : ''}>Multiply</option>
        <option value="overlay" ${layer.params.blendMode === 'overlay' ? 'selected' : ''}>Overlay</option>
        <option value="difference" ${layer.params.blendMode === 'difference' ? 'selected' : ''}>Difference</option>
      </select>
    </div>`;
  } else if (layer.effect === 'Hue') {
    p = `<div class="param-group">
      <span class="param-label">Angle</span>
      <input class="param-input" type="number" value="${layer.params.angle ?? 0}" step="1"
        onchange="setParam(${id},'angle',this.value)">
    </div>`;
  } else if (layer.effect === 'HSL Adjust') {
    p = `<div class="param-group">
      <span class="param-label">Hue</span>
      <input class="param-input" type="number" value="${layer.params.amount ?? 0}" min="0" max="1" step="0.001"
        title="0.000 = 0°, 0.500 = 180°, 0.640 = 240°, 1.000 = 360°"
        onchange="setParam(${id},'amount',this.value)">
    </div>`;
  } else if (layer.effect === 'Wave' || layer.effect === 'Kinemaster Wave Warp' || layer.effect === 'Kinemaster Ripple') {
    const isKinemasterWaveWarp = layer.effect === 'Kinemaster Wave Warp';
    const isKinemasterRipple = layer.effect === 'Kinemaster Ripple';
    const fixedWaveAngle = isKinemasterRipple ? 65 : 45;
    const fixedWarpAngle = isKinemasterRipple ? 0 : -45;
    const waveTrigNames = ['sine','cosine','tangent','cotangent','cosecant','secant'];
    const waveTrigCur = layer.params.trigFunc ?? 0;
    const waveEdgeMode = layer.params.edgeMode ?? 0;
    p = `
      <div class="param-group">
        <span class="param-label">Angle (°)</span>
        <input class="param-input" type="number" value="${isKinemasterWaveWarp || isKinemasterRipple ? fixedWaveAngle : (layer.params.angle ?? 0)}" step="1" onchange="setParam(${id},'angle',this.value)" ${isKinemasterWaveWarp || isKinemasterRipple ? 'disabled' : ''}>
        <span class="param-label">Warp angle (°)</span>
        <input class="param-input" type="number" value="${isKinemasterWaveWarp || isKinemasterRipple ? fixedWarpAngle : (layer.params.warpAngle ?? 0)}" step="1" onchange="setParam(${id},'warpAngle',this.value)" ${isKinemasterWaveWarp || isKinemasterRipple ? 'disabled' : ''}>
        <span class="param-label">Trig</span>
        ${waveTrigNames.map((n,i) => `<button class="effect-type-btn${waveTrigCur===i?' trig-active':''}" onclick="setParam(${id},'trigFunc',${i});renderLayerList()">${n}</button>`).join('')}
        ${['Wave', 'Kinemaster Wave Warp', 'Kinemaster Ripple'].includes(layer.effect) ? `<span class="param-label">Edges</span><select class="param-input" aria-label="Wave edge behavior" onchange="setParam(${id},'edgeMode',this.value);renderFrame()"><option value="0" ${Number(waveEdgeMode) === 0 ? 'selected' : ''}>Default</option><option value="1" ${Number(waveEdgeMode) === 1 ? 'selected' : ''}>Transparent</option><option value="2" ${Number(waveEdgeMode) === 2 ? 'selected' : ''}>Tile</option></select>` : ''}
      </div>
      <div class="param-group">
        <span class="param-label">X Freq</span>
        <input class="param-input" type="number" value="${layer.params.xFreq ?? 4}" step="0.1" onchange="setParam(${id},'xFreq',this.value)">
        <span class="param-label">X Amp</span>
        <input class="param-input" type="number" value="${layer.params.xAmp ?? 5}" step="0.1" onchange="setParam(${id},'xAmp',this.value)">
        <span class="param-label">X Phase</span>
        <input class="param-input" type="number" value="${layer.params.xPhase ?? 0.628}" step="0.1" onchange="setParam(${id},'xPhase',this.value)">
        <span class="param-label">X Speed</span>
        <input class="param-input" type="number" value="${layer.params.xSpeed ?? 0}" step="0.1" onchange="setParam(${id},'xSpeed',this.value)">
      </div>
      <div class="param-group">
        <span class="param-label">Y Freq</span>
        <input class="param-input" type="number" value="${layer.params.yFreq ?? 4}" step="0.1" onchange="setParam(${id},'yFreq',this.value)">
        <span class="param-label">Y Amp</span>
        <input class="param-input" type="number" value="${layer.params.yAmp ?? 5}" step="0.1" onchange="setParam(${id},'yAmp',this.value)">
        <span class="param-label">Y Phase</span>
        <input class="param-input" type="number" value="${layer.params.yPhase ?? 0.628}" step="0.1" onchange="setParam(${id},'yPhase',this.value)">
        <span class="param-label">Y Speed</span>
        <input class="param-input" type="number" value="${layer.params.ySpeed ?? 0}" step="0.1" onchange="setParam(${id},'ySpeed',this.value)">
      </div>
      `;
  } else if (layer.effect === 'Wave-inner') {
    const innerTrigNames = ['sine','cosine','tangent','cotangent','cosecant','secant'];
    const innerTrigCur = layer.params.trigFunc ?? 0;
    p = `
      <div class="param-group">
        <span class="param-label">Angle (°)</span>
        <input class="param-input" type="number" value="${layer.params.angle ?? 0}" step="1" onchange="setParam(${id},'angle',this.value)">
        <span class="param-label">Warp angle (°)</span>
        <input class="param-input" type="number" value="${layer.params.warpAngle ?? 0}" step="1" onchange="setParam(${id},'warpAngle',this.value)">
        <span class="param-label">Trig</span>
        ${innerTrigNames.map((n,i) => `<button class="effect-type-btn${innerTrigCur===i?' trig-active':''}" onclick="setParam(${id},'trigFunc',${i});renderLayerList()">${n}</button>`).join('')}
      </div>
      <div class="param-group">
        <span class="param-label">Freq</span>
        <input class="param-input" type="number" value="${layer.params.freq ?? 2}" step="0.1" onchange="setParam(${id},'freq',this.value)">
        <span class="param-label">Amp</span>
        <input class="param-input" type="number" value="${layer.params.amp ?? 0.01}" step="0.001" onchange="setParam(${id},'amp',this.value)">
        <span class="param-label">Speed</span>
        <input class="param-input" type="number" value="${layer.params.speed ?? 0.5}" step="0.1" onchange="setParam(${id},'speed',this.value)">
      </div>`;
  } else if (layer.effect === 'Fisheye') {
    p = `
      <div class="param-group">
        <span class="param-label">Amount</span>
        <input class="param-input" type="number" value="${layer.params.amount ?? 50}" step="1" onchange="setParam(${id},'amount',this.value)">
        <span class="param-label">Radius Width</span>
        <input class="param-input" type="number" value="${layer.params.radiusWidth ?? layer.params.radius ?? 0.5}" step="0.01" min="0.01" onchange="setParam(${id},'radiusWidth',this.value)">
        <span class="param-label">Radius Height</span>
        <input class="param-input" type="number" value="${layer.params.radiusHeight ?? layer.params.radius ?? 0.5}" step="0.01" min="0.01" onchange="setParam(${id},'radiusHeight',this.value)">
      </div>
      <div class="param-group">
        <span class="param-label">Center X</span>
        <input class="param-input" type="number" value="${layer.params.centerX ?? 0.5}" step="0.01" onchange="setParam(${id},'centerX',this.value)">
        <span class="param-label">Center Y</span>
        <input class="param-input" type="number" value="${layer.params.centerY ?? 0.5}" step="0.01" onchange="setParam(${id},'centerY',this.value)">
      </div>`;
  } else if (layer.effect === 'Sphere') {
    p = `
      <div class="param-group">
        <span class="param-label">Sphere (±)</span>
        <input class="param-input" type="number" value="${layer.params.amount ?? 70}" step="1" onchange="setParam(${id},'amount',this.value)">
        <span class="param-label">Radius Width</span>
        <input class="param-input" type="number" value="${layer.params.radiusWidth ?? 0.35}" step="0.01" min="0.01" onchange="setParam(${id},'radiusWidth',this.value)">
        <span class="param-label">Radius Height</span>
        <input class="param-input" type="number" value="${layer.params.radiusHeight ?? 0.35}" step="0.01" min="0.01" onchange="setParam(${id},'radiusHeight',this.value)">
      </div>
      <div class="param-group">
        <span class="param-label">Center X</span>
        <input class="param-input" type="number" value="${layer.params.centerX ?? 0.5}" step="0.01" onchange="setParam(${id},'centerX',this.value)">
        <span class="param-label">Center Y</span>
        <input class="param-input" type="number" value="${layer.params.centerY ?? 0.5}" step="0.01" onchange="setParam(${id},'centerY',this.value)">
      </div>`;
  } else if (layer.effect === 'Cylinder') {
    p = `<div class="param-group">
      <span class="param-label">Strength</span>
      <input class="param-input" type="number" value="${layer.params.amount ?? 50}" step="1" min="0" max="100" onchange="setParam(${id},'amount',this.value)">
      <span class="param-label">Width (%)</span>
      <input class="param-input" type="number" value="${layer.params.width ?? 100}" step="1" min="25" max="300" onchange="setParam(${id},'width',this.value)">
      <span class="param-label">Angle (°)</span>
      <input class="param-input" type="number" value="${layer.params.angle ?? 0}" step="1" onchange="setParam(${id},'angle',this.value)">
    </div>`;
  } else if (layer.effect === 'Swirl') {
    p = `
      <div class="param-group">
        <span class="param-label">Strength</span>
        <input class="param-input" type="number" value="${layer.params.strength ?? 50}" step="1" onchange="setParam(${id},'strength',this.value)">
        <span class="param-label">Radius Width</span>
        <input class="param-input" type="number" value="${layer.params.radiusWidth ?? layer.params.radius ?? 0.5}" step="0.01" min="0.01" onchange="setParam(${id},'radiusWidth',this.value)">
        <span class="param-label">Radius Height</span>
        <input class="param-input" type="number" value="${layer.params.radiusHeight ?? layer.params.radius ?? 0.5}" step="0.01" min="0.01" onchange="setParam(${id},'radiusHeight',this.value)">
      </div>
      <div class="param-group">
        <span class="param-label">Center X</span>
        <input class="param-input" type="number" value="${layer.params.centerX ?? 0.5}" step="0.01" onchange="setParam(${id},'centerX',this.value)">
        <span class="param-label">Center Y</span>
        <input class="param-input" type="number" value="${layer.params.centerY ?? 0.5}" step="0.01" onchange="setParam(${id},'centerY',this.value)">
      </div>`;
  } else if (layer.effect === 'Mirror') {
    p = `<div class="param-group">
      <span class="param-label">Angle</span>
      <input class="param-input" type="number" value="${layer.params.angle ?? 90}" step="1" onchange="setParam(${id},'angle',this.value)">
      <span class="param-label">X Position</span>
      <input class="param-input" type="number" value="${layer.params.x ?? 0.5}" step="0.01" min="0" max="1" onchange="setParam(${id},'x',this.value)">
      <span class="param-label">Y Position</span>
      <input class="param-input" type="number" value="${layer.params.y ?? 0.5}" step="0.01" min="0" max="1" onchange="setParam(${id},'y',this.value)">
    </div>`;
  } else if (layer.effect === 'HFlip') {
    const chk = layer.params.enabled !== false ? 'checked' : '';
    p = `<div class="toggle-row">
      <label class="toggle-label">
        <input type="checkbox" ${chk} onchange="setParamBool(${id},'enabled',this.checked)">
        <span>Flip horizontal</span>
      </label>
    </div>`;
  } else if (layer.effect === 'VFlip') {
    const chk = layer.params.enabled !== false ? 'checked' : '';
    p = `<div class="toggle-row">
      <label class="toggle-label">
        <input type="checkbox" ${chk} onchange="setParamBool(${id},'enabled',this.checked)">
        <span>Flip vertical</span>
      </label>
    </div>`;
  } else if (layer.effect === 'Invert') {
    const rChk = layer.params.red   !== false ? 'checked' : '';
    const gChk = layer.params.green !== false ? 'checked' : '';
    const bChk = layer.params.blue  !== false ? 'checked' : '';
    p = `<div class="toggle-row">
      <label class="toggle-label"><input type="checkbox" ${rChk} onchange="setParamBool(${id},'red',this.checked)"><span>Red</span></label>
      <label class="toggle-label"><input type="checkbox" ${gChk} onchange="setParamBool(${id},'green',this.checked)"><span>Green</span></label>
      <label class="toggle-label"><input type="checkbox" ${bChk} onchange="setParamBool(${id},'blue',this.checked)"><span>Blue</span></label>
    </div>`;
  } else if (layer.effect === 'Channel Remap') {
    p = renderRemapBody(layer);
  } else if (layer.effect === 'LUT Stealer') {
    const lutLabel = layer.lutName ? layer.lutName : 'No .cube file chosen';
    p = `<div class="param-group">
      <input type="file" id="lutInput-${id}" accept=".cube" style="position:absolute;width:0;height:0;opacity:0;overflow:hidden" onchange="handleLutFile(event,${id})">
      <label for="lutInput-${id}" class="toolbar-btn">Choose .cube file</label>
      <span class="param-label">${lutLabel}</span>
    </div>`;
  } else if (layer.effect === 'Saturation') {
    p = `<div class="param-group">
      <span class="param-label">Amount</span>
      <input class="param-input" type="number" value="${layer.params.amount ?? 0}" step="1" onchange="setParam(${id},'amount',this.value)">
    </div>`;
  } else if (layer.effect === 'Hue2') {
    p = `<div class="param-group">
      <span class="param-label">Angle</span>
      <input class="param-input" type="number" value="${layer.params.angle ?? 0}" step="1" onchange="setParam(${id},'angle',this.value)">
    </div>`;
  } else if (layer.effect === 'MegaPhoto Hue Cycle') {
    const orientation = layer.params.orientation ?? 'horizontal';
    const cycleType = layer.params.cycleType ?? 'linear';
    p = `<div class="param-group">
      <label class="param-label">Cycle
        <select class="param-input" onchange="setParamString(${id},'cycleType',this.value)">
          <option value="linear" ${cycleType === 'linear' ? 'selected' : ''}>Linear</option>
          <option value="circular" ${cycleType === 'circular' ? 'selected' : ''}>Circular</option>
          <option value="normal" ${cycleType === 'normal' ? 'selected' : ''}>Normal hue cycle</option>
        </select>
      </label>
      <label class="param-label">Direction
        <select class="param-input" onchange="setParamString(${id},'orientation',this.value)">
          <option value="horizontal" ${orientation === 'horizontal' ? 'selected' : ''}>Horizontal</option>
          <option value="vertical" ${orientation === 'vertical' ? 'selected' : ''}>Vertical</option>
        </select>
      </label>
      <label class="param-label">Speed (cycles/sec)
        <input class="param-input" type="number" value="${layer.params.speed ?? 0.25}" step="0.05" min="0" max="5" onchange="setParam(${id},'speed',this.value)">
      </label>
    </div>`;
  } else if (layer.effect === 'Speed') {
    p = `<div class="param-group">
      <span class="param-label">Speed (×)</span>
      <input class="param-input" type="number" value="${layer.params.amount ?? 1}" step="0.1" min="0.1" max="8" onchange="setParam(${id},'amount',this.value)">
    </div>`;
  } else if (layer.effect === 'Color Exchange') {
    p = `<div class="param-group color-exchange-controls">
      <label class="param-label">Replace <input type="color" value="${layer.params.fromColor || '#ff0000'}" aria-label="Color to exchange" onchange="setParamString(${id},'fromColor',this.value)"></label>
      <span class="param-label">with</span>
      <input type="color" value="${layer.params.toColor || '#00ff00'}" aria-label="Replacement color" onchange="setParamString(${id},'toColor',this.value)">
      <label class="param-label">Threshold (%)
        <input class="param-input" type="number" value="${layer.params.threshold ?? 15}" step="1" min="0" max="100" onchange="setParam(${id},'threshold',this.value)">
      </label>
      <label class="param-label color-smoothness-label">Smoothness
        <input class="color-smoothness" type="range" min="0" max="100" step="1" value="${layer.params.smoothness ?? 25}" oninput="setParam(${id},'smoothness',this.value);this.nextElementSibling.value=this.value+'%'">
        <output>${layer.params.smoothness ?? 25}%</output>
      </label>
    </div>`;
  } else if (layer.effect === 'Threshold') {
    p = `<div class="param-group">
      <span class="param-label">Strength (%)</span>
      <input class="param-input" type="number" value="${layer.params.strength ?? 100}" step="1" min="0" max="100" onchange="setParam(${id},'strength',this.value)">
    </div>`;
  } else if (layer.effect === 'Gain') {
    p = `<div class="param-group">
      <span class="param-label">Gain (×)</span>
      <input class="param-input" type="number" value="${layer.params.gain ?? 1}" step="0.05" min="0" max="8" onchange="setParam(${id},'gain',this.value)">
    </div>`;
  } else if (layer.effect === 'Gamma') {
    p = `<div class="param-group">
      <span class="param-label">Gamma</span>
      <input class="param-input" type="number" value="${layer.params.gamma ?? 1}" step="0.05" min="0.1" max="4" onchange="setParam(${id},'gamma',this.value)">
    </div>`;
  } else if (layer.effect === 'Brightness' || layer.effect === 'Contrast') {
    p = `<div class="param-group">
      <span class="param-label">Amount</span>
      <input class="param-input" type="number" value="${layer.params.amount ?? 0}" step="1" onchange="setParam(${id},'amount',this.value)">
    </div>`;
  } else if (layer.effect === 'LensCorrection') {
    p = `<div class="param-group">
      <span class="param-label">K1</span>
      <input class="param-input" type="number" value="${layer.params.k1 ?? 0}" step="0.05" onchange="setParam(${id},'k1',this.value)">
      <span class="param-label">K2</span>
      <input class="param-input" type="number" value="${layer.params.k2 ?? 0}" step="0.05" onchange="setParam(${id},'k2',this.value)">
    </div>`;
  } else if (layer.effect === 'Offset') {
    p = `<div class="param-group">
      <span class="param-label">X</span>
      <input class="param-input" type="number" value="${layer.params.x ?? 0}" step="0.01" onchange="setParam(${id},'x',this.value)">
      <span class="param-label">Y</span>
      <input class="param-input" type="number" value="${layer.params.y ?? 0}" step="0.01" onchange="setParam(${id},'y',this.value)">
    </div>`;
  } else if (layer.effect === 'Scroll') {
    p = `<div class="param-group">
      <span class="param-label">Speed X</span>
      <input class="param-input" type="number" value="${layer.params.speedX ?? 0}" step="0.01" onchange="setParam(${id},'speedX',this.value)">
      <span class="param-label">Speed Y</span>
      <input class="param-input" type="number" value="${layer.params.speedY ?? 0}" step="0.01" onchange="setParam(${id},'speedY',this.value)">
    </div>`;
  } else if (layer.effect === 'Rotate' || layer.effect === 'AVS Rotation') {
    p = `<div class="param-group">
      <span class="param-label">Angle</span>
      <input class="param-input" type="number" value="${layer.params.angle ?? 0}" step="1" onchange="setParam(${id},'angle',this.value)">
    </div>`;
  } else if (layer.effect === 'Stretch') {
    const edgeMode = layer.params.edgeMode ?? 'default';
    const edgeBtnStyle = (val) =>
      `style="margin:0 1px;padding:2px 7px;font-family:'TikTokDisplay',Arial,sans-serif;font-weight:bold;font-size:11px;border-radius:4px;cursor:pointer;background:${edgeMode===val?'#448':'#001'};color:#fff;border:2px solid ${edgeMode===val?'#88f':'#000'}"`;
    p = `<div class="param-group">
      <span class="param-label">X</span>
      <input class="param-input" type="number" value="${layer.params.stretchX ?? 1}" step="0.05" min="0.01" onchange="setParam(${id},'stretchX',this.value)">
      <span class="param-label">Y</span>
      <input class="param-input" type="number" value="${layer.params.stretchY ?? 1}" step="0.05" min="0.01" onchange="setParam(${id},'stretchY',this.value)">
    </div>
    <div class="param-group">
      <span class="param-label">Edges</span>
      <button ${edgeBtnStyle('default')}     onclick="setParamBool(${id},'edgeMode','default');     renderLayerList()">Default</button>
      <button ${edgeBtnStyle('transparent')} onclick="setParamBool(${id},'edgeMode','transparent'); renderLayerList()">Transparent</button>
      <button ${edgeBtnStyle('tile')}        onclick="setParamBool(${id},'edgeMode','tile');        renderLayerList()">Tile</button>
    </div>`;
  } else if (layer.effect === 'Solarize') {
    const sRed   = layer.params.red   !== false ? 'checked' : '';
    const sGreen = layer.params.green !== false ? 'checked' : '';
    const sBlue  = layer.params.blue  !== false ? 'checked' : '';
    p = `
      <div class="param-group">
        <span class="param-label">Threshold</span>
        <input class="param-input" type="number" value="${layer.params.threshold ?? 0.5}" step="0.01" min="0" max="1" onchange="setParam(${id},'threshold',this.value)">
      </div>
      <div class="toggle-row">
        <label class="toggle-label"><input type="checkbox" ${sRed}   onchange="setParamBool(${id},'red',this.checked)"><span>R</span></label>
        <label class="toggle-label"><input type="checkbox" ${sGreen} onchange="setParamBool(${id},'green',this.checked)"><span>G</span></label>
        <label class="toggle-label"><input type="checkbox" ${sBlue}  onchange="setParamBool(${id},'blue',this.checked)"><span>B</span></label>
      </div>`;
  } else if (layer.effect === 'Gradient Map') {
    const stops = getGradientStops(layer);
    const sorted = [...stops].sort((a, b) => a.pos - b.pos);
    const preview = `linear-gradient(to right, ${sorted.map(s => `rgba(${hexToRgb(s.color).map(v => Math.round(v * 255)).join(',')},${s.alpha ?? 1}) ${Math.round(s.pos * 100)}%`).join(', ')})`;
    const rows = stops.map((s, i) => `
      <div class="param-group">
        <span id="gm-sw-${id}-${i}" class="gm-swatch" style="background:rgba(${hexToRgb(s.color).map(v => Math.round(v * 255)).join(',')},${s.alpha ?? 1})"></span>
        <input type="color" class="gm-color" value="${s.color}" oninput="setGradientStop(${id},${i},'color',this.value)">
        <span class="param-label">Alpha</span>
        <input class="param-input" type="number" value="${s.alpha ?? 1}" step="0.01" min="0" max="1" onchange="setGradientStop(${id},${i},'alpha',this.value)">
        <span class="param-label">Pos</span>
        <input class="param-input" type="number" value="${s.pos}" step="0.01" min="0" max="1" onchange="setGradientStop(${id},${i},'pos',this.value)">
        <button class="effect-type-btn" ${stops.length <= 2 ? 'disabled' : ''} onclick="removeGradientStop(${id},${i})">✕</button>
      </div>`).join('');
    p = `
      <div id="gm-preview-${id}" class="gm-preview" style="background:${preview}"></div>
      ${rows}
      <div class="param-group">
        <button class="effect-type-btn" ${stops.length >= 8 ? 'disabled' : ''} onclick="addGradientStop(${id})">+ Add colour</button>
        <span class="param-label">Mix</span>
        <input class="param-input" type="number" value="${layer.params.mix ?? 100}" step="1" min="0" max="100" onchange="setParam(${id},'mix',this.value)">
      </div>`;
  } else if (layer.effect === 'Polar Displacement Map') {
    p = `<div class="param-group">
      <input type="file" id="polarMapInput-${id}" accept="video/*" style="position:absolute;width:0;height:0;opacity:0;overflow:hidden" onchange="handleDispMapFile(event,${id})">
      <label for="polarMapInput-${id}" class="toolbar-btn">Choose displacement video</label>
      <span class="param-label">${layer.dispName || 'No video chosen'}</span>
      <label class="param-label">Strength <input class="param-input" type="number" min="0" max="100" step="1" value="${layer.params.strength ?? 50}" onchange="setParam(${id},'strength',this.value)"></label>
    </div>`;
  } else if (layer.effect === 'Polar Displace') {
    p = `<div class="param-group">
      <label class="param-label">Strength <input class="param-input" type="number" min="0" max="100" step="1" value="${layer.params.strength ?? 35}" onchange="setParam(${id},'strength',this.value)"></label>
      <label class="param-label">Frequency <input class="param-input" type="number" min="0.2" max="20" step="0.1" value="${layer.params.frequency ?? 8}" onchange="setParam(${id},'frequency',this.value)"></label>
      <label class="param-label">Speed <input class="param-input" type="number" min="-5" max="5" step="0.05" value="${layer.params.speed ?? 0.5}" onchange="setParam(${id},'speed',this.value)"></label>
    </div>`;
  } else if (layer.effect === 'Displacement Map') {
    const dispLabel   = layer.dispName ? layer.dispName : 'No file chosen';
    const dmEdge      = layer.params.edgeMode ?? 'default';
    const dmEdgeBtn   = (val) =>
      `style="margin:0 1px;padding:2px 7px;font-family:'TikTokDisplay',Arial,sans-serif;font-weight:bold;font-size:11px;border-radius:4px;cursor:pointer;background:${dmEdge===val?'#448':'#001'};color:#fff;border:2px solid ${dmEdge===val?'#88f':'#000'}"`;
    const kcChk       = layer.params.keepCenter !== false ? 'checked' : '';
    p = `
      <div class="param-group">
        <input type="file" id="dispInput-${id}" accept="image/*,video/*" style="position:absolute;width:0;height:0;opacity:0;overflow:hidden" onchange="handleDispMapFile(event,${id})">
        <label for="dispInput-${id}" class="toolbar-btn">Choose image or video</label>
        <span class="param-label">${dispLabel}</span>
      </div>
      <div class="param-group">
        <span class="param-label">X</span>
        <input class="param-input" type="number" value="${layer.params.scaleX ?? 1}" step="0.05" onchange="setParam(${id},'scaleX',this.value)">
        <span class="param-label">Y</span>
        <input class="param-input" type="number" value="${layer.params.scaleY ?? 1}" step="0.05" onchange="setParam(${id},'scaleY',this.value)">
      </div>
      <div class="param-group">
        <span class="param-label">Edges</span>
        <button ${dmEdgeBtn('default')}     onclick="setParamBool(${id},'edgeMode','default');     renderLayerList()">Default</button>
        <button ${dmEdgeBtn('transparent')} onclick="setParamBool(${id},'edgeMode','transparent'); renderLayerList()">Transparent</button>
        <button ${dmEdgeBtn('tile')}        onclick="setParamBool(${id},'edgeMode','tile');        renderLayerList()">Tile</button>
      </div>
      <div class="toggle-row">
        <label class="toggle-label">
          <input type="checkbox" ${kcChk} onchange="setParamBool(${id},'keepCenter',this.checked)">
          <span>Keep center (0.5 gray = no displacement)</span>
        </label>
      </div>`;
  } else if (layer.effect === 'Height Map' || layer.effect === 'Fat Height Map') {
    const mapSourceControl = layer.effect === 'Fat Height Map'
      ? '<div class="param-group"><span class="param-label">Height source: current player video (locked)</span></div>'
      : `<div class="param-group">
        <input type="file" id="heightInput-${id}" accept="image/*,video/*" style="position:absolute;width:0;height:0;opacity:0;overflow:hidden" onchange="handleDispMapFile(event,${id})">
        <label for="heightInput-${id}" class="toolbar-btn">Choose image or video</label>
        <span class="param-label">${layer.dispName || 'No image or video chosen'}</span>
      </div>`;
    p = `
      ${mapSourceControl}
      <div class="param-group">
        <span class="param-label">Amplitude</span><input class="param-input" type="number" value="${layer.params.amplitude ?? 30}" step="1" min="0" max="200" onchange="setParam(${id},'amplitude',this.value)">
        <span class="param-label">Elevation (°)</span><input class="param-input" type="number" value="${layer.params.elevation ?? 45}" step="1" min="0" max="90" onchange="setParam(${id},'elevation',this.value)">
      </div>
      <div class="param-group">
        <span class="param-label">Height scale</span><input class="param-input" type="number" value="${layer.params.heightScale ?? 1}" step="0.05" min="0" max="10" onchange="setParam(${id},'heightScale',this.value)">
        <span class="param-label">Smoothness</span><input class="param-input" type="number" value="${layer.params.smoothness ?? 0.25}" step="0.01" min="0" max="1" onchange="setParam(${id},'smoothness',this.value)">
      </div>`;
  } else if (layer.effect === 'Turbulence') {
    p = `
      <div class="param-group">
        <span class="param-label">Octaves</span><input class="param-input" type="number" min="1" max="10" step="1" value="${layer.params.octaves ?? 4}" onchange="setParam(${id},'octaves',this.value)">
        <span class="param-label">Detail Zoom</span><input class="param-input" type="number" min="0.1" max="20" step="0.1" value="${layer.params.detailZoom ?? 1}" onchange="setParam(${id},'detailZoom',this.value)">
        <span class="param-label">Phase</span><input class="param-input" type="number" step="0.1" value="${layer.params.phase ?? 0}" onchange="setParam(${id},'phase',this.value)">
        <span class="param-label">Speed</span><input class="param-input" type="number" step="0.1" value="${layer.params.speed ?? 1}" onchange="setParam(${id},'speed',this.value)">
        <span class="param-label">Strength</span><input class="param-input" type="number" min="0" max="100" step="1" value="${layer.params.strength ?? 12}" onchange="setParam(${id},'strength',this.value)">
        <span class="param-label">Axis</span><select class="param-input" onchange="setParam(${id},'axis',this.value)">
          <option value="0" ${(layer.params.axis ?? 0)===0?'selected':''}>X &amp; Y</option>
          <option value="1" ${layer.params.axis===1?'selected':''}>X only</option>
          <option value="2" ${layer.params.axis===2?'selected':''}>Y only</option>
        </select>
      </div>`;
  } else if (layer.effect === 'Ripple') {
    p = `
      <div class="param-group">
        <span class="param-label">Amplitude</span>
        <input class="param-input" type="number" value="${layer.params.amp ?? 0.02}" step="0.001" onchange="setParam(${id},'amp',this.value)">
        <span class="param-label">Frequency</span>
        <input class="param-input" type="number" value="${layer.params.freq ?? 8}" step="0.1" onchange="setParam(${id},'freq',this.value)">
      </div>
      <div class="param-group">
        <span class="param-label">Phase</span>
        <input class="param-input" type="number" value="${layer.params.phase ?? 0}" step="0.1" onchange="setParam(${id},'phase',this.value)">
        <span class="param-label">Speed</span>
        <input class="param-input" type="number" value="${layer.params.speed ?? 1}" step="0.1" onchange="setParam(${id},'speed',this.value)">
      </div>
      <div class="param-group">
        <span class="param-label">X Position</span>
        <input class="param-input" type="number" value="${layer.params.x ?? 0.5}" step="0.01" onchange="setParam(${id},'x',this.value)">
        <span class="param-label">Y Position</span>
        <input class="param-input" type="number" value="${layer.params.y ?? 0.5}" step="0.01" onchange="setParam(${id},'y',this.value)">
      </div>`;
  } else if (layer.effect === 'Shake') {
    const rotChk   = layer.params.rotate !== false ? 'checked' : '';
    const shakeXChk = layer.params.shakeX !== false ? 'checked' : '';
    const shakeYChk = layer.params.shakeY !== false ? 'checked' : '';
    p = `
      <div class="param-group">
        <span class="param-label">Shake Strength</span>
        <input class="param-input" type="number" value="${layer.params.strength ?? 10}" step="0.1" onchange="setParam(${id},'strength',this.value)">
      </div>
      <div class="toggle-row">
        <label class="toggle-label">
          <input type="checkbox" ${shakeXChk} onchange="setParamBool(${id},'shakeX',this.checked)">
          <span>Horizontal shake</span>
        </label>
        <label class="toggle-label">
          <input type="checkbox" ${shakeYChk} onchange="setParamBool(${id},'shakeY',this.checked)">
          <span>Vertical shake</span>
        </label>
      </div>
      <div class="toggle-row">
        <label class="toggle-label">
          <input type="checkbox" ${rotChk} onchange="setParamBool(${id},'rotate',this.checked)">
          <span>Rotate shake</span>
        </label>
      </div>`;
  } else if (layer.effect === 'Split Normal') {
    const dir      = layer.params.dir ?? 0;
    p = `
      <div class="param-group">
        <span class="param-label">Split</span>
        <select class="param-input" onchange="setParam(${id},'dir',parseFloat(this.value))">
          <option value="0" ${dir === 0 ? 'selected' : ''}>Left</option>
          <option value="1" ${dir === 1 ? 'selected' : ''}>Right</option>
          <option value="2" ${dir === 2 ? 'selected' : ''}>Up</option>
          <option value="3" ${dir === 3 ? 'selected' : ''}>Down</option>
        </select>
      </div>`;
  } else if (layer.effect === 'Zoom Blur') {
    p = `
      <div class="param-group">
        <span class="param-label">Zoom Blur Strength</span>
        <input class="param-input" type="number" value="${layer.params.strength ?? 30}" step="1" min="0" onchange="setParam(${id},'strength',this.value)">
        <span class="param-label">Samples</span>
        <input class="param-input" type="number" value="${layer.params.samples ?? 15}" step="1" min="0" max="100" onchange="setParam(${id},'samples',this.value)">
      </div>
      <div class="param-group">
        <span class="param-label">X Position</span>
        <input class="param-input" type="number" value="${layer.params.x ?? 0.5}" step="0.01" onchange="setParam(${id},'x',this.value)">
        <span class="param-label">Y Position</span>
        <input class="param-input" type="number" value="${layer.params.y ?? 0.5}" step="0.01" onchange="setParam(${id},'y',this.value)">
      </div>`;
  } else if (layer.effect === 'Insect Vision') {
    p = `
      <div class="param-group">
        <span class="param-label">Rotation</span>
        <input class="param-input" type="number" value="${layer.params.rotation ?? 0}" step="1" onchange="setParam(${id},'rotation',this.value)"><span class="param-label">°</span>
      </div>
      <div class="param-group">
        <span class="param-label">Lens Size</span>
        <input class="param-input" type="number" value="${layer.params.lensSize ?? 0.1}" step="0.01" min="0.001" onchange="setParam(${id},'lensSize',this.value)">
      </div>
      <div class="param-group">
        <span class="param-label">Zoom</span>
        <input class="param-input" type="number" value="${layer.params.zoom ?? 1.5}" step="0.1" min="0" onchange="setParam(${id},'zoom',this.value)">
      </div>
      <div class="param-group">
        <span class="param-label">Iris Bulge</span>
        <input class="param-input" type="number" value="${layer.params.bulge ?? 0.5}" step="0.1" min="0" onchange="setParam(${id},'bulge',this.value)">
      </div>`;
  } else if (layer.effect === 'TV Simulator Displacement Map') {
    const lineSync = Math.max(0, Math.min(1, Number(layer.params.lineSync ?? 1)));
    p = `<div class="param-group">
      <span class="param-label">Line Sync</span>
      <input class="param-input" type="number" value="${lineSync.toFixed(3)}" step="0.001" min="0" max="1" title="1.000 = X 0 · 0.750 = X 0.2 · 0.000 = X 1" onchange="setParam(${id},'lineSync',this.value)">
    </div>`;
  } else if (layer.effect === 'TV Simulator') {
    const scanChk = layer.params.scanlines !== false ? 'checked' : '';
    const edgeMode = layer.params.edgeMode ?? 'default';
    p = `
      <div class="param-group">
        <span class="param-label">Line Sync Amp</span>
        <input class="param-input" type="number" value="${layer.params.amp ?? 1.0}" step="0.001" min="0" max="2" onchange="setParam(${id},'amp',this.value)">
      </div>
      <div class="param-group">
        <span class="param-label">Octaves</span>
        <input class="param-input" type="number" value="${layer.params.octaves ?? 3}" step="1" min="2" max="10" onchange="setParam(${id},'octaves',this.value)">
        <span class="param-label">TV Detail Zoom</span><input class="param-input" type="number" min="0.1" max="20" step="0.1" value="${layer.params.detailZoom ?? 1}" onchange="setParam(${id},'detailZoom',this.value)">
      </div>
      <div class="param-group">
        <span class="param-label">Scanline Detail Zoom</span><input class="param-input" type="number" min="0.1" max="20" step="0.1" value="${layer.params.scanlineZoom ?? 1}" onchange="setParam(${id},'scanlineZoom',this.value)">
      </div>
      <div class="param-group">
        <span class="param-label">Edges</span>
        <select class="param-input" onchange="setParamString(${id},'edgeMode',this.value)">
          <option value="default" ${edgeMode === 'default' ? 'selected' : ''}>Default</option>
          <option value="transparent" ${edgeMode === 'transparent' ? 'selected' : ''}>Transparent</option>
          <option value="tile" ${edgeMode === 'tile' ? 'selected' : ''}>Tile</option>
        </select>
      </div>
      <div class="param-group">
        <span class="param-label">Roll Speed (heights/sec)</span>
        <input class="param-input" type="number" value="${layer.params.rollingSpeed ?? 0.625}" min="0" max="5" step="0.05" onchange="setParam(${id},'rollingSpeed',this.value)" ${layer.params.rollingBar ? '' : 'disabled'}>
        <span class="param-label">Rolling Bar Opacity (%)</span>
        <input class="param-input" type="number" value="${layer.params.rollingOpacity ?? 100}" min="0" max="100" step="1" onchange="setParam(${id},'rollingOpacity',this.value)" ${layer.params.rollingBar ? '' : 'disabled'}>
      </div>
      <div class="toggle-row">
        <label class="toggle-label">
          <input type="checkbox" ${scanChk} onchange="setParamBool(${id},'scanlines',this.checked)">
          <span>Scanlines</span>
        </label>
        <label class="toggle-label">
          <input type="checkbox" ${layer.params.rollingBar ? 'checked' : ''} onchange="setParamBool(${id},'rollingBar',this.checked);renderLayerList()">
          <span>Rolling Bar</span>
        </label>
      </div>`;
  } else if (layer.effect === 'Timecode') {
    const pos = layer.params.pos ?? 'bottom-right';
    const posBtn = (val) =>
      `style="margin:0 1px;padding:2px 7px;font-family:'TikTokDisplay',Arial,sans-serif;font-weight:bold;font-size:11px;border-radius:4px;cursor:pointer;background:${pos===val?'#448':'#001'};color:#fff;border:2px solid ${pos===val?'#88f':'#000'}"`;
    p = `
      <div class="param-group">
        <span class="param-label">Position</span>
        <button ${posBtn('bottom-right')} onclick="setParamBool(${id},'pos','bottom-right'); renderLayerList()">Bottom-right</button>
        <button ${posBtn('top-left')}     onclick="setParamBool(${id},'pos','top-left');     renderLayerList()">Top-left</button>
        <button ${posBtn('top-right')}    onclick="setParamBool(${id},'pos','top-right');    renderLayerList()">Top-right</button>
        <button ${posBtn('bottom-left')}  onclick="setParamBool(${id},'pos','bottom-left');  renderLayerList()">Bottom-left</button>
      </div>
      <div class="param-group">
        <span class="param-label">Video frame number with .000 suffix (uses export FPS).</span>
      </div>`;
  } else if (layer.effect === 'Color Curves') {
    ensureCurves(layer);
    const ch = layer.params.channel || 'rgb';
    const auto = layer.params.autoMode || 'Color Balance';
    const autoOptions = ['Color Balance', 'Color Levels', 'Contrast', 'Histogram', 'Equalization'];
    p = `
      <div class="param-group">
        <span class="param-label">Channel</span>
        <select class="param-input" onchange="setCurveChannel(${id},this.value)">
          <option value="rgb"    ${ch === 'rgb'    ? 'selected' : ''}>RGB</option>
          <option value="red"    ${ch === 'red'    ? 'selected' : ''}>Red</option>
          <option value="green"  ${ch === 'green'  ? 'selected' : ''}>Green</option>
          <option value="blue"   ${ch === 'blue'   ? 'selected' : ''}>Blue</option>
        </select>
      </div>
      <div id="curve-graph-${id}" class="curve-graph"></div>
      <div class="param-group">
        <span class="param-label">Auto Mode</span>
        <select class="param-input" style="width:auto" onchange="setCurveAutoMode(${id},this.value)">
          ${autoOptions.map(o => `<option value="${o}" ${auto === o ? 'selected' : ''}>${o}</option>`).join('')}
        </select>
        <button class="effect-type-btn" onclick="calculateAutoCurve(${id})" title="Calculate auto curve from the current frame">Calculate</button>
      </div>
      <div class="param-group">
        <span class="param-label">Color</span>
        <button class="effect-type-btn" onclick="setAllChannelsTo(${id},'red')">Set All To Red</button>
        <button class="effect-type-btn" onclick="setAllChannelsTo(${id},'green')">Set All To Green</button>
        <button class="effect-type-btn" onclick="setAllChannelsTo(${id},'blue')">Set All To Blue</button>
      </div>`;
  }
  if (layer.effect === 'GM91Deform' || layer.effect === 'GM89Deform') p += `<div class="param-group opacity-control">
    <label class="param-label" for="gm-strength-${id}">Strength (%)</label>
    <input id="gm-strength-${id}" class="effect-strength" type="range" min="0" max="100" step="1" value="${layer.params.gmStrength ?? 100}" oninput="setParam(${id},'gmStrength',this.value);this.nextElementSibling.value=this.value+'%'">
    <output class="effect-strength-value">${layer.params.gmStrength ?? 100}%</output>
  </div>`;
  if (layer.effect) p += `<div class="param-group opacity-control">
    <span class="param-label">Opacity (%)</span>
    <input class="param-input" type="number" value="${layer.params.opacity ?? 100}" step="1" min="0" max="100" onchange="setParam(${id},'opacity',this.value)">
  </div>`;
  return `<div class="effect-row">${effBtn}</div>${p}${renderKeyframeSection(layer)}`;
}

function renderRemapBody(layer) {
  if (!layer.params.matrix) layer.params.matrix = defaultRemapMatrix();
  const m = layer.params.matrix;
  const labels = ['R', 'G', 'B'];
  let rows = '';
  for (let out = 0; out < 3; out++) {
    let cells = '';
    for (let inp = 0; inp < 3; inp++) {
      const checked = m[out][inp] === 1 ? 'checked' : '';
      cells += `<td><input class="remap-radio" type="radio" name="remap-${layer.id}-${out}" ${checked}
        onchange="setRemapChannel(${layer.id},${out},${inp})"></td>`;
    }
    rows += `<tr><th class="remap-row-label">${labels[out]}</th>${cells}</tr>`;
  }
  return `
    <table class="remap-table">
      <tr><th></th><th class="remap-col-label">R</th><th class="remap-col-label">G</th><th class="remap-col-label">B</th></tr>
      ${rows}
    </table>
    <div class="remap-hint">rows = output channel / columns = source channel</div>`;
}

function setRemapChannel(id, outIdx, inIdx) {
  if (isExporting) return;
  const layer = layers.find(l => l.id === id);
  if (!layer) return;
  if (!layer.params.matrix) layer.params.matrix = defaultRemapMatrix();
  const row = [0, 0, 0];
  row[inIdx] = 1;
  layer.params.matrix[outIdx] = row;
}

// ── Color Curves ─────────────────────────────────────────────────────────────
function clamp01(v) { return Math.min(1, Math.max(0, v)); }

function defaultCurve() { return [{ x: 0, y: 0 }, { x: 1, y: 1 }]; }

const CURVE_CH_KEYS = ['red', 'green', 'blue'];

function ensureCurves(layer) {
  if (!layer.params) layer.params = {};
  if (!['rgb', 'red', 'green', 'blue'].includes(layer.params.channel)) layer.params.channel = 'rgb';
  if (!layer.params.curve || typeof layer.params.curve !== 'object' || Array.isArray(layer.params.curve)) {
    layer.params.curve = {};
  }
  CURVE_CH_KEYS.forEach(ck => {
    if (!Array.isArray(layer.params.curve[ck]) || layer.params.curve[ck].length === 0) {
      layer.params.curve[ck] = defaultCurve();
    }
  });
}

function canonicalCurveKey(layer) {
  const ch = layer.params.channel || 'rgb';
  return ch === 'rgb' ? 'red' : ch;
}

function replicateCurve(layer, key) {
  const ch = layer.params.channel || 'rgb';
  if (ch !== 'rgb') return;
  const keys = ['red', 'green', 'blue'];
  const src = layer.params.curve[key] || defaultCurve();
  keys.forEach(ck => {
    if (ck !== key) layer.params.curve[ck] = src.map(p => ({ x: p.x, y: p.y }));
  });
}

function sortCurvePoints(arr) {
  arr.sort((a, b) => a.x - b.x);
}

function setCurveChannel(id, val) {
  if (isExporting) return;
  const layer = layers.find(l => l.id === id);
  if (!layer) return;
  layer.params.channel = val;
  renderLayerList();
}

function setCurveAutoMode(id, val) {
  if (isExporting) return;
  const layer = layers.find(l => l.id === id);
  if (!layer) return;
  layer.params.autoMode = val;
}

function evalCurve(pts, v) {
  if (!pts || pts.length === 0) return v;
  if (pts.length === 1) return clamp01(pts[0].y);
  if (v <= pts[0].x) return clamp01(pts[0].y);
  const last = pts[pts.length - 1];
  if (v >= last.x) return clamp01(last.y);
  for (let i = 1; i < pts.length; i++) {
    if (v <= pts[i].x) {
      const a = pts[i - 1], b = pts[i];
      const t = (b.x > a.x) ? (v - a.x) / (b.x - a.x) : 0;
      return clamp01(a.y + (b.y - a.y) * t);
    }
  }
  return clamp01(last.y);
}

function curveLutArray(layer) {
  const arr = new Uint8Array(256 * 4);
  const chIdx = { red: 0, green: 1, blue: 2 };
  CURVE_CH_KEYS.forEach(ck => {
    const pts = layer.params.curve[ck];
    const vi = chIdx[ck];
    for (let i = 0; i < 256; i++) {
      arr[i * 4 + vi] = Math.max(0, Math.min(255, Math.round(evalCurve(pts, i / 255) * 255)));
    }
  });
  return arr;
}

function uploadCurveLut(layer) {
  if (!gl) return;
  ensureCurves(layer);
  if (!layer.curveTex) layer.curveTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, layer.curveTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, curveLutArray(layer));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.bindTexture(gl.TEXTURE_2D, null);
}

const CURVE_COLOR = { red: '#ff7b72', green: '#7bffa3', blue: '#74b9ff' };

function renderCurveGraph(id) {
  const layer = layers.find(l => l.id === id);
  if (!layer) return;
  ensureCurves(layer);
  const div = document.getElementById('curve-graph-' + id);
  if (!div) return;
  const ch = layer.params.channel || 'rgb';
  const drawChs = ch === 'rgb' ? CURVE_CH_KEYS : [ch];
  const S = 300;
  let inner = '';
  inner += `<div class="param-label" style="width:100%">Curves — ${ch === 'rgb' ? 'RGB (drag edits RGB)' : ch}</div>`;
  let grid = '';
  for (let i = 0; i <= S; i += 50) {
    grid += `<line x1="${i}" y1="0" x2="${i}" y2="${S}" stroke="rgba(255,255,255,.08)"/>`;
    grid += `<line x1="0" y1="${i}" x2="${S}" y2="${i}" stroke="rgba(255,255,255,.08)"/>`;
  }
  grid += `<line x1="0" y1="150" x2="${S}" y2="150" stroke="rgba(255,255,255,.04)"/>`;
  grid += `<line x1="150" y1="0" x2="150" y2="${S}" stroke="rgba(255,255,255,.04)"/>`;
  const diag = `<line x1="0" y1="${S}" x2="${S}" y2="0" stroke="rgba(255,255,255,.22)" stroke-dasharray="4 4"/>`;
  let curves = '';
  drawChs.forEach(ck => {
    const pts = layer.params.curve[ck];
    const d = pts.map(p => `${(p.x * S).toFixed(1)},${(S - p.y * S).toFixed(1)}`).join(' ');
    curves += `<polyline points="${d}" fill="none" stroke="${CURVE_COLOR[ck]}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>`;
  });
  const handleChs = [(ch === 'rgb') ? 'red' : ch];
  const handles = handleChs.map(handleCh => layer.params.curve[handleCh].map((p, i) => {
    const cx = (p.x * S).toFixed(1), cy = (S - p.y * S).toFixed(1);
    return `<g class="curve-point" data-xi="${i}" data-ch="${handleCh}">
      <circle cx="${cx}" cy="${cy}" r="12" fill="transparent"/>
      <circle cx="${cx}" cy="${cy}" r="7" fill="${CURVE_COLOR[handleCh]}" stroke="#000" stroke-width="1.5"/>
    </g>`;
  }).join('')).join('');
  div.innerHTML = inner +
    `<svg id="curve-svg-${id}" class="curve-svg" viewBox="0 0 ${S} ${S}" preserveAspectRatio="none" data-id="${id}" data-ch="${ch}">${grid}${diag}${curves}${handles}</svg>` +
    `<div class="param-label" style="width:100%;opacity:.6">drag: move · double-click: add / remove a point</div>`;
}

function getSVGPos(svg, e) {
  const r = svg.getBoundingClientRect();
  const x = (e.clientX - r.left) / (r.width || 1);
  const y = (e.clientY - r.top) / (r.height || 1);
  return { x: clamp01(x), y: clamp01(1 - y) };
}

function updateCurveDrag(id, xi, pos, keyOverride) {
  const layer = layers.find(l => l.id === id);
  if (!layer) return;
  ensureCurves(layer);
  const key = keyOverride || canonicalCurveKey(layer);
  const arr = layer.params.curve[key];
  const p = arr[xi];
  if (!p) return;
  p.x = clamp01(pos.x);
  p.y = clamp01(pos.y);
  sortCurvePoints(arr);
  replicateCurve(layer, key);
  renderCurveGraph(id);
  uploadCurveLut(layer);
}

function addCurvePoint(id, pos, keyOverride) {
  const layer = layers.find(l => l.id === id);
  if (!layer) return;
  ensureCurves(layer);
  const key = keyOverride || canonicalCurveKey(layer);
  const arr = layer.params.curve[key];
  arr.push({ x: clamp01(pos.x), y: clamp01(pos.y) });
  sortCurvePoints(arr);
  replicateCurve(layer, key);
  renderCurveGraph(id);
  uploadCurveLut(layer);
}

function removeCurvePoint(id, xi, keyOverride) {
  const layer = layers.find(l => l.id === id);
  if (!layer) return;
  ensureCurves(layer);
  const key = keyOverride || canonicalCurveKey(layer);
  const arr = layer.params.curve[key];
  if (arr.length <= 2) return;
  arr.splice(xi, 1);
  replicateCurve(layer, key);
  renderCurveGraph(id);
  uploadCurveLut(layer);
}

function setAllChannelsTo(id, src) {
  if (isExporting) return;
  const layer = layers.find(l => l.id === id);
  if (!layer || !CURVE_CH_KEYS.includes(src)) return;
  ensureCurves(layer);
  const source = layer.params.curve[src];
  CURVE_CH_KEYS.forEach(ck => { layer.params.curve[ck] = source.map(p => ({ x: p.x, y: p.y })); });
  renderLayerList();
  uploadCurveLut(layer);
}

let curveDrag = null;

document.addEventListener('pointerdown', function (e) {
  const circ = e.target.closest ? e.target.closest('.curve-point') : null;
  if (!circ) return;
  const svg = circ.closest ? circ.closest('.curve-svg') : null;
  if (!svg) return;
  e.preventDefault();
  const id = parseInt(svg.dataset.id, 10);
  const xi = parseInt(circ.dataset.xi, 10);
  const key = circ.dataset.ch || undefined;
  curveDrag = { id, xi, key };
  try { svg.setPointerCapture(e.pointerId); } catch (_) {}
  updateCurveDrag(id, xi, getSVGPos(svg, e), key);
}, { passive: false });

document.addEventListener('pointermove', function (e) {
  if (!curveDrag) return;
  const svg = e.target.closest ? e.target.closest('.curve-svg') : null;
  if (!svg) return;
  updateCurveDrag(curveDrag.id, curveDrag.xi, getSVGPos(svg, e), curveDrag.key);
});

function endCurveDrag() { curveDrag = null; }
document.addEventListener('pointerup', endCurveDrag);
document.addEventListener('pointercancel', endCurveDrag);

document.addEventListener('dblclick', function (e) {
  const svg = e.target.closest ? e.target.closest('.curve-svg') : null;
  if (!svg) return;
  const id = parseInt(svg.dataset.id, 10);
  const pos = getSVGPos(svg, e);
  const circ = e.target.closest ? e.target.closest('.curve-point') : null;
  if (circ) removeCurvePoint(id, parseInt(circ.dataset.xi, 10), circ.dataset.ch || undefined);
  else addCurvePoint(id, pos);
});

function readFramePixelData() {
  const w = canvas.width, h = canvas.height;
  if (!w || !h) return null;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  let img;
  try { img = ctx.getImageData(0, 0, w, h); } catch (_) { return null; }
  const d = img.data;
  const rh = new Float64Array(256), gh = new Float64Array(256), bh = new Float64Array(256), lh = new Float64Array(256);
  const step = Math.max(1, Math.floor((w * h) / 40000));
  for (let p = 0; p < d.length; p += 4 * step) {
    const r = d[p], g = d[p + 1], b = d[p + 2];
    rh[r]++; gh[g]++; bh[b]++;
    lh[Math.round(0.299 * r + 0.587 * g + 0.114 * b)]++;
  }
  return { rh, gh, bh, lum: lh };
}

function histTotal(hist) { let s = 0; for (let i = 0; i < 256; i++) s += hist[i]; return s; }

function histogramMean(hist) {
  const total = histTotal(hist);
  if (total <= 0) return 0.5;
  let s = 0;
  for (let i = 0; i < 256; i++) s += hist[i] * i;
  return s / total / 255;
}

function histogramStd(hist) {
  const total = histTotal(hist);
  if (total <= 0) return 0.5;
  const mean = histogramMean(hist);
  let s = 0;
  for (let i = 0; i < 256; i++) s += hist[i] * ((i / 255 - mean) * (i / 255 - mean));
  return Math.sqrt(s / total);
}

function histogramPercentile(hist, q) {
  const total = histTotal(hist);
  const target = total * q;
  let c = 0;
  for (let i = 0; i < 256; i++) { c += hist[i]; if (c >= target) return i / 255; }
  return 1;
}

function colorBalanceCurve(hist) {
  const mean = histogramMean(hist);
  const d = mean - 0.5;
  return [{ x: 0, y: clamp01(-d) }, { x: 1, y: clamp01(1 - d) }];
}

function levelsCurve(hist) {
  const lo = histogramPercentile(hist, 0.05), hi = histogramPercentile(hist, 0.95);
  if (hi - lo < 0.02) return defaultCurve();
  return [{ x: lo, y: 0 }, { x: hi, y: 1 }];
}

function cdfCurve(hist, clip) {
  const total = histTotal(hist);
  if (total <= 0) return defaultCurve();
  const loTrim = total * clip;
  const span = total - loTrim - loTrim;
  const pts = [];
  for (let k = 0; k <= 16; k++) {
    const idx = Math.min(255, Math.round(k * 255 / 16));
    let c = 0;
    for (let i = 0; i <= idx; i++) c += hist[i];
    const y = span > 0 ? clamp01((c - loTrim) / span) : clamp01(c / total);
    pts.push({ x: idx / 255, y: clamp01(y) });
  }
  return pts;
}

function contrastCurve(hist) {
  const std = histogramStd(hist);
  const s = clamp01(0.16 + (0.5 - std) * 0.4);
  return [
    { x: 0, y: 0 },
    { x: 0.25, y: clamp01(0.25 - s * 0.35) },
    { x: 0.5, y: 0.5 },
    { x: 0.75, y: clamp01(0.75 + s * 0.35) },
    { x: 1, y: 1 }
  ];
}

function computeAutoFor(auto, hist) {
  switch (auto) {
    case 'Color Balance': return colorBalanceCurve(hist);
    case 'Color Levels':  return levelsCurve(hist);
    case 'Contrast':      return contrastCurve(hist);
    case 'Histogram':     return cdfCurve(hist, 0);
    case 'Equalization':  return cdfCurve(hist, 0.02);
    default:              return defaultCurve();
  }
}

function calculateAutoCurve(id) {
  if (isExporting) return;
  const layer = layers.find(l => l.id === id);
  if (!layer) return;
  ensureCurves(layer);
  const px = readFramePixelData();
  if (!px) { setStatus('Color Curves: open / play a video before calculating.'); return; }
  const auto = layer.params.autoMode || 'Color Balance';
  const ch = layer.params.channel || 'rgb';
  const histFor = k => (k === 'red' ? px.rh : k === 'green' ? px.gh : k === 'blue' ? px.bh : px.lum);
  if (ch === 'rgb') {
    if (auto === 'Contrast') {
      const pts = contrastCurve(px.lum);
      CURVE_CH_KEYS.forEach(ck => { layer.params.curve[ck] = pts.map(p => ({ x: p.x, y: p.y })); });
    } else {
      CURVE_CH_KEYS.forEach(ck => { layer.params.curve[ck] = computeAutoFor(auto, histFor(ck)); });
    }
  } else {
    layer.params.curve[ch] = computeAutoFor(auto, histFor(ch));
  }
  renderLayerList();
  uploadCurveLut(layer);
  setStatus(`Color Curves: ${auto} applied to ${ch}.`);
}

function setImageBlendMode(id, mode) {
  if (isExporting) return;
  const layer = layers.find(l => l.id === id);
  if (layer && ['none','adding','multiply','overlay','difference'].includes(mode)) layer.params.blendMode = mode;
}

function createImageEffectTexture(layer, source, width, height) {
  if (!gl || !layer) return;
  if (layer.imageTex) gl.deleteTexture(layer.imageTex);
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  layer.imageTex = tex;
  layer.imageReady = true;
  layer.imageAspect = (width || source.width || 1) / (height || source.height || 1);
}

function loadImageEffectData(layer, dataUrl, name) {
  if (!layer || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return;
  layer.imageDataUrl = dataUrl;
  layer.imageName = name || 'image';
  const img = new Image();
  img.onload = () => {
    if (!layers.includes(layer) || layer.effect !== 'Image') return;
    createImageEffectTexture(layer, img, img.naturalWidth, img.naturalHeight);
    renderLayerList();
  };
  img.onerror = () => setStatus('Could not load image effect image.');
  img.src = dataUrl;
}

function handleImageEffectFile(event, id) {
  if (isExporting) return;
  const file = event.target.files && event.target.files[0];
  const layer = layers.find(l => l.id === id);
  if (!file || !layer || !file.type.startsWith('image/')) return;
  const reader = new FileReader();
  reader.onload = () => loadImageEffectData(layer, reader.result, file.name);
  reader.onerror = () => setStatus('Could not read image file.');
  reader.readAsDataURL(file);
  event.target.value = '';
}

function setParam(id, key, val) {
  if (isExporting) return;
  const layer = layers.find(l => l.id === id);
  if (!layer) return;
  const n = parseFloat(val);
  if (isNaN(n)) return;
  layer.params[key] = n;
}

function setParamString(id, key, val) {
  if (isExporting) return;
  const layer = layers.find(l => l.id === id);
  if (layer) layer.params[key] = String(val);
}

function setParamBool(id, key, val) {
  if (isExporting) return;
  const layer = layers.find(l => l.id === id);
  if (layer) layer.params[key] = val;
}

function parseCubeLUT(text) {
  text = text.replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  let size = null;
  const data = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const upper = line.toUpperCase();
    if (upper.startsWith('LUT_3D_SIZE')) {
      size = parseInt(line.split(/\s+/)[1], 10);
      continue;
    }
    if (upper.startsWith('TITLE') || upper.startsWith('DOMAIN_') || upper.startsWith('LUT_1D_SIZE')) continue;
    const parts = line.split(/\s+/).map(Number);
    if (parts.length >= 3 && parts.every(n => !isNaN(n))) {
      data.push([parts[0], parts[1], parts[2]]);
    }
  }
  if (!size || size < 2) throw new Error('Missing or invalid LUT_3D_SIZE');
  if (data.length < size * size * size) throw new Error('Not enough data rows for declared size');
  return { size, data };
}

function createLutTexture(size, data) {
  const w = size * size, h = size;
  const arr = new Uint8Array(w * h * 4);
  for (let g = 0; g < size; g++) {
    for (let b = 0; b < size; b++) {
      for (let r = 0; r < size; r++) {
        const idx = r + g * size + b * size * size;
        const c = data[idx];
        const x = b * size + r, y = g;
        const off = (y * w + x) * 4;
        arr[off]     = Math.max(0, Math.min(255, Math.round(c[0] * 255)));
        arr[off + 1] = Math.max(0, Math.min(255, Math.round(c[1] * 255)));
        arr[off + 2] = Math.max(0, Math.min(255, Math.round(c[2] * 255)));
        arr[off + 3] = 255;
      }
    }
  }
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, arr);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return tex;
}

function resetEffectChain() {
  if (isExporting) return;
  if (!layers.length && !audioEffects.length) {
    setStatus('Effect chain is already empty.');
    return;
  }
  if (!confirm('Reset all video and audio effects in the effect chain?')) return;
  layers.forEach(layer => {
    if (layer.lutTex) gl.deleteTexture(layer.lutTex);
    if (layer.curveTex) gl.deleteTexture(layer.curveTex);
    if (layer.dispTex) gl.deleteTexture(layer.dispTex);
    if (layer.imageTex) gl.deleteTexture(layer.imageTex);
    if (layer.meshTex) { gl.deleteTexture(layer.meshTex); layer.meshTex = null; }
    if (layer.dispVideo) { layer.dispVideo.pause(); layer.dispVideo.src = ''; }
    if (layer.dispUrl) URL.revokeObjectURL(layer.dispUrl);
  });
  layers = [];
  audioEffects = [];
  renderLayerList();
  invalidateProcessedAudio();
  updateSourceGain();
  renderAudioEffectList();
  setStatus('Effect chain reset.');
}

function serializeVideoEffect(layer) {
  const entry = { effect: layer.effect, params: { ...layer.params } };
  if (layer.effect === 'Image' && layer.imageDataUrl) { entry.imageDataUrl = layer.imageDataUrl; entry.imageName = layer.imageName || 'image'; }
  if (layer.kf) entry.kf = JSON.parse(JSON.stringify(layer.kf));
  if (layer.effect === 'LUT Stealer' && layer.lutName) entry.lutName = layer.lutName;
  return entry;
}

function getCurrentEffectChainPayload() {
  const chain = layers.map(serializeVideoEffect);
  const audio = audioEffects.map(fx => ({ type: fx.type, params: JSON.parse(JSON.stringify(fx.params)) }));
  return { type: 'video-effects-chain', version: 2, layers: chain, audio };
}

function saveEffectChain() {
  const payload = getCurrentEffectChainPayload();
  const chain = payload.layers;
  const audio = payload.audio;
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'effect_chain.json';
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  URL.revokeObjectURL(url);
  setStatus(`Saved effect chain (${chain.length} layer${chain.length !== 1 ? 's' : ''}, ${audio.length} audio effect${audio.length !== 1 ? 's' : ''}).`);
}

const KNOWN_EFFECT_NAMES = new Set([
  'Hue', 'Wave', 'NBFX Wiggle', 'Kinemaster Wave Warp', 'Kinemaster Ripple', 'Turbulence', 'Wave-inner', 'Fisheye', 'Sphere', 'Cylinder', 'Swirl', 'Mirror', 'HFlip', 'VFlip',
  'Invert', 'Invert Luminosity', 'Channel Remap', 'LUT Stealer', 'Saturation', 'Hue2', 'MegaPhoto Hue Cycle', 'Brightness',
  'Contrast', 'Threshold', 'Color Exchange', 'Gain', 'Gamma', 'Speed', 'Difference Reverse', 'LensCorrection', 'Offset', 'Scroll', 'Stretch', 'Rotate', 'AVS Rotation', 'GM91Deform', 'GM89Deform', 'Displacement Map', 'Polar Displace', 'Polar Displacement Map', 'Height Map', 'Fat Height Map',
  'Solarize', 'Gradient Map', 'Ripple', 'Shake', 'Split Normal', 'Zoom Blur', 'Insect Vision',
  'TV Simulator', 'TV Simulator Displacement Map', 'Timecode', 'Color Curves', 'Mesh Warp', 'Image'
]);

function loadEffectChainFile(event) {
  if (isExporting) return;
  const file = event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = function(e) {
    let parsed;
    try { parsed = JSON.parse(e.target.result); }
    catch (err) { alert('Could not parse effect chain file: ' + err.message); return; }
    const chainLayers = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.layers) ? parsed.layers : null);
    if (!chainLayers) { alert('Not a valid effect chain file.'); return; }
    let missingLut = false;
    let newLayers;
    try {
      newLayers = chainLayers.map(entry => {
        if (!entry || typeof entry !== 'object') throw new Error('layer entry is not an object');
        const rawEffectName = typeof entry.effect === 'string' ? entry.effect : null;
        const effectName = rawEffectName === 'Circle Fisheye' ? 'Cylinder'
          : rawEffectName === 'Polar Displacement Map' && entry.params && ('frequency' in entry.params || 'speed' in entry.params) ? 'Polar Displace'
          : (rawEffectName && KNOWN_EFFECT_NAMES.has(rawEffectName) ? rawEffectName : null);
        const layer = {
          id: ++layerCounter,
          effect: effectName,
          params: (entry.params && typeof entry.params === 'object' && !Array.isArray(entry.params)) ? { ...entry.params } : {}
        };
        if (entry.kf && typeof entry.kf === 'object' && !Array.isArray(entry.kf)) {
          layer.kf = {};
          Object.keys(entry.kf).forEach(k => {
            const v = entry.kf[k];
            if (v && typeof v === 'object') {
              layer.kf[k] = { on: !!v.on, start: Number(v.start) || 0, end: Number(v.end) || 0 };
            }
          });
        }
        if (effectName === 'LUT Stealer' && typeof entry.lutName === 'string' && entry.lutName) {
          layer.lutName = entry.lutName;
          missingLut = true;
        }
        return layer;
      });
    } catch (err) {
      alert('Invalid effect chain file: ' + err.message);
      return;
    }
    layers.forEach(l => {
      if (l.lutTex)    gl.deleteTexture(l.lutTex);
      if (l.curveTex)  gl.deleteTexture(l.curveTex);
      if (l.dispTex)   gl.deleteTexture(l.dispTex);
      if (l.imageTex)  gl.deleteTexture(l.imageTex);
      if (l.meshTex)   gl.deleteTexture(l.meshTex);
      if (l.dispVideo) { l.dispVideo.pause(); l.dispVideo.src = ''; }
      if (l.dispUrl)   URL.revokeObjectURL(l.dispUrl);
    });
    layers = newLayers;
    newLayers.forEach((layer, index) => {
      const entry = chainLayers[index];
      if (layer.effect === 'Image' && entry && typeof entry.imageDataUrl === 'string') {
        loadImageEffectData(layer, entry.imageDataUrl, entry.imageName || 'image');
      }
    });
    renderLayerList();
    if (parsed && Array.isArray(parsed.audio)) {
      audioEffects = parsed.audio
        .filter(fx => fx && (fx.type === 'Wave Hammer' || fx.type === 'Vibrato' || fx.type === 'Vocoder' || fx.type === 'Second Vocoder' || fx.type === 'Audio Chord' || fx.type === 'Bitcrusher' || fx.type === 'Crazy Diamond' || fx.type === 'Autotune') && fx.params && typeof fx.params === 'object')
        .map(fx => ({ id: ++audioEffectCounter, type: fx.type, params: Object.assign(audioEffectDefaults(fx.type), JSON.parse(JSON.stringify(fx.params))) }));
      invalidateProcessedAudio();
      updateSourceGain();
      renderAudioEffectList();
    }
    setStatus(`Loaded effect chain (${layers.length} layer${layers.length !== 1 ? 's' : ''}, ${audioEffects.length} audio effect${audioEffects.length !== 1 ? 's' : ''})`
      + (missingLut ? ' — re-choose .cube file(s) for LUT Stealer layer(s).' : '.'));
  };
  reader.readAsText(file);
  event.target.value = '';
}

function handleLutFile(event, id) {
  if (isExporting) return;
  const file = event.target.files[0];
  if (!file) return;
  const layer = layers.find(l => l.id === id);
  if (!layer) return;
  const reader = new FileReader();
  reader.onload = function(e) {
    try {
      const parsed = parseCubeLUT(e.target.result);
      if (layer.lutTex) gl.deleteTexture(layer.lutTex);
      layer.lutTex  = createLutTexture(parsed.size, parsed.data);
      layer.lutSize = parsed.size;
      layer.lutName = file.name;
    } catch (err) {
      console.error('LUT parse error:', err);
      alert('Could not parse .cube file: ' + err.message);
    }
    renderLayerList();
  };
  reader.readAsText(file);
}

function lineSyncToScaleX(value) {
  const lineSync = Math.max(0, Math.min(1, Number(value)));
  if (lineSync >= 0.75) return (1 - lineSync) * 0.8;
  return 0.2 + (0.75 - lineSync) * (0.8 / 0.75);
}

function ensureTVDisplacementMap(layer) {
  if (!gl || !layer || layer.dispVideo || layer.dispTex) return;
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([128, 128, 128, 255]));
  const mapVideo = document.createElement('video');
  mapVideo.loop = true;
  mapVideo.muted = true;
  mapVideo.playsInline = true;
  mapVideo.preload = 'auto';
  mapVideo.src = 'uploads/Tv_Simulator_Displacement_Map.mp4';
  mapVideo.addEventListener('error', () => console.warn('TV Simulator Displacement Map video could not be loaded.'));
  layer.dispTex = tex;
  layer.dispVideo = mapVideo;
  layer.dispName = 'TV Simulator Displacement Map';
  mapVideo.load();
  mapVideo.play().catch(() => {});
}

function handleDispMapFile(event, id) {
  if (isExporting) return;
  const file = event.target.files[0];
  if (!file) return;
  const layer = layers.find(l => l.id === id);
  if (!layer) return;
  if (layer.dispTex)   { gl.deleteTexture(layer.dispTex); layer.dispTex = null; }
  if (layer.dispVideo) { layer.dispVideo.pause(); layer.dispVideo.src = ''; layer.dispVideo = null; }
  if (layer.dispUrl)   { URL.revokeObjectURL(layer.dispUrl); layer.dispUrl = null; }
  const url = URL.createObjectURL(file);
  layer.dispUrl  = url;
  layer.dispName = file.name;
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
                new Uint8Array([128, 128, 0, 255]));
  layer.dispTex = tex;
  if (file.type.startsWith('video/')) {
    const vid = document.createElement('video');
    vid.loop  = true;
    vid.muted = true;
    vid.src   = url;
    vid.load();
    vid.play().catch(() => {});
    layer.dispVideo = vid;
  } else {
    const img = new Image();
    img.onload = () => {
      gl.bindTexture(gl.TEXTURE_2D, layer.dispTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    };
    img.src = url;
    layer.dispVideo = null;
  }
  renderLayerList();
}
function getRepetitions() {
  const input = document.getElementById('repetitionsInput');
  const v = parseInt(input && input.value, 10);
  return Number.isFinite(v) ? Math.max(1, Math.min(999, v)) : 1;
}

function getLastRepOnly() {
  const chk = document.getElementById('lastRepOnlyChk') || { checked: false };
  return chk.checked;
}

function updateRepeatHint() {
  const n = getRepetitions();
  const nums = [];
  for (let i = 1; i <= Math.min(n, 6); i++) nums.push(i);
  const label = nums.join(' … ') + (n > 6 ? ` … ${n}` : '');
  document.getElementById('repeatSeqLabel').textContent = label;
  const trimSecs = getTrimDuration();
  const framesLabel = document.getElementById('trimFramesLabel');
  if (trimSecs !== null) {
    const fps = getExportFps();
    framesLabel.textContent = `= ${Math.round(trimSecs * fps)} frames @ ${fps}fps`;
  } else {
    framesLabel.textContent = '';
  }
}

updateRepeatHint();

function openEffectDropdown(event, layerId) {
  if (isExporting) return;
  event.stopPropagation();
  activeDropdownLayerIdx = layerId;
  const layer = layers.find(l => l.id === layerId);
  const dd = document.getElementById('effect-dropdown');
  dd.querySelectorAll('.dd-item').forEach(item => {
    item.classList.toggle('active', layer && item.textContent.trim() === layer.effect);
  });
  const search = dd.querySelector('.effect-search');
  if (search) { search.value = ''; filterEffectDropdown(''); }
  const r = event.target.getBoundingClientRect();
  dd.style.display = 'block';
  const ddW = dd.offsetWidth, ddH = dd.offsetHeight;
  const margin = 4;
  let left = r.left;
  let top  = r.bottom + 2;
  if (left + ddW > window.innerWidth  - margin) left = window.innerWidth  - ddW - margin;
  if (left < margin) left = margin;
  if (top + ddH > window.innerHeight - margin) top = r.top - ddH - 2;
  if (top < margin) top = margin;
  dd.style.left = left + 'px';
  dd.style.top  = top + 'px';
}

function selectEffect(name) {
  const layer = layers.find(l => l.id === activeDropdownLayerIdx);
  if (layer) {
    if (layer.imageTex) { gl.deleteTexture(layer.imageTex); layer.imageTex = null; }
    layer.imageReady = false; layer.imageDataUrl = null; layer.imageName = '';
    if (layer.dispTex) { gl.deleteTexture(layer.dispTex); layer.dispTex = null; }
    if (layer.dispVideo) { layer.dispVideo.pause(); layer.dispVideo.src = ''; layer.dispVideo = null; }
    if (layer.dispUrl) { URL.revokeObjectURL(layer.dispUrl); layer.dispUrl = null; }
    layer.dispName = '';
    layer.effect = name; layer.params = {};
    if (name === 'TV Simulator Displacement Map') {
      layer.params.lineSync = 1;
      ensureTVDisplacementMap(layer);
    }
  }
  closeDropdown();
  renderLayerList();
  updateSourceGain();
  stopPitchSources();
  if (!video.paused && !isExporting && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}

function filterEffectDropdown(query) {
  const q = String(query || '').trim().toLowerCase();
  document.querySelectorAll('#effect-dropdown .dd-item').forEach(item => {
    item.hidden = !item.textContent.trim().toLowerCase().includes(q);
  });
}

const effectSearch = document.querySelector('.effect-search');
if (effectSearch) effectSearch.addEventListener('input', () => filterEffectDropdown(effectSearch.value));

function closeDropdown() {
  document.getElementById('effect-dropdown').style.display = 'none';
  activeDropdownLayerIdx = null;
}

document.addEventListener('click', e => {
  if (!e.target.classList.contains('effect-type-btn') &&
      !e.target.classList.contains('dd-item') &&
      !e.target.closest('#effect-dropdown'))
    closeDropdown();
});

let isExporting     = false;
let exportSessionId = 0;
let exportCancelled = false;
let captureStream   = null;
let mediaRecorder   = null;
let recordedChunks  = [];
let lastExportMime  = 'video/webm';

// iOS Safari (WebKit) implements MediaStreamTrack.requestFrame() as a no-op,
// so the manual frame-by-frame capture path would record a blank video. On
// those devices we fall back to a real-fps canvas.captureStream() instead,
// which WebKit samples from the continuously-painted canvas.
const isWebkitCaptureBroken = /iPad|iPhone|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  || (navigator.vendor && navigator.vendor.indexOf('Apple') > -1 && /Safari/.test(navigator.userAgent));

let pitchLayers = [];
let pitchLayerCounter = 0;
let audioBuffer = null;
let activePitchSrcs = [];
let pitchMixGain = null;
let pitchEngine = 'default';

let audioCtx = null, audioSource = null, sourceGain = null, audioDest = null;
let reverseAudio = false;
let reverseVideo = false;
const reversedDuplicateAudioCache = new WeakMap();

function setReverseVideo(val) {
  reverseVideo = !!val;
}

function reverseBuffer(buf, selectedStart = null, selectedDuration = null) {
  const out = audioCtx.createBuffer(buf.numberOfChannels, buf.length, buf.sampleRate);
  const startSeconds = Number.isFinite(selectedStart) ? Math.max(0, selectedStart) : getMainStartTime();
  const durationSeconds = Number.isFinite(selectedDuration)
    ? Math.max(0, selectedDuration)
    : getMainSegmentDuration(startSeconds);
  const startSample = Math.min(buf.length, Math.floor(startSeconds * buf.sampleRate));
  const endSample = Math.min(buf.length, Math.max(startSample, Math.round((startSeconds + durationSeconds) * buf.sampleRate)));
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const s = buf.getChannelData(c);
    const d = out.getChannelData(c);
    d.set(s);
    for (let i = startSample; i < endSample; i++) d[i] = s[startSample + endSample - 1 - i];
  }
  return out;
}

function mixReversedDuplicateAudio(current, original) {
  if (!current || !original || !audioCtx) return current;
  let reversed = reversedDuplicateAudioCache.get(original);
  if (!reversed) { reversed = reverseBuffer(original, 0, original.duration); reversedDuplicateAudioCache.set(original, reversed); }
  const out = audioCtx.createBuffer(current.numberOfChannels, current.length, current.sampleRate);
  for (let c = 0; c < current.numberOfChannels; c++) {
    const a = current.getChannelData(c), b = reversed.getChannelData(Math.min(c, reversed.numberOfChannels - 1)), d = out.getChannelData(c);
    for (let i = 0; i < d.length; i++) {
      const j = Math.min(b.length - 1, Math.floor(i * b.length / d.length));
      d[i] = a[i] * 0.5 + b[j] * 0.5;
    }
  }
  return out;
}

function setReverseAudio(val) {
  reverseAudio = !!val;
  invalidateProcessedAudio();
  stopPitchSources();
  updateSourceGain();
  if (!video.paused && !isExporting && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}

function ensureAudioCtx() {
  if (audioCtx) return;
  try {
    audioCtx    = new (window.AudioContext || window.webkitAudioContext)();
    audioSource = audioCtx.createMediaElementSource(video);
    sourceGain  = audioCtx.createGain();
    audioDest   = audioCtx.createMediaStreamDestination();
    audioSource.connect(sourceGain);
    sourceGain.connect(audioDest);
    sourceGain.connect(audioCtx.destination);
  } catch (e) { console.warn('AudioContext failed (silent export):', e); }
}

function updateSourceGain() {
  const srcTakeover = !!activeAudioSource();
  if (sourceGain) sourceGain.gain.value = (pitchLayers.length > 0 || srcTakeover || reverseAudio || anyAudioEffectActive() || hasReverseDifferenceLayer()) ? 0 : 1;
}

async function decodeVideoAudio() {
  audioBuffer = null;
  pitchShiftCache.clear();
  invalidateProcessedAudio();
  if (!currentVideoUrl) return;
  ensureAudioCtx();
  if (!audioCtx) return;
  try {
    const resp = await fetch(currentVideoUrl);
    const ab   = await resp.arrayBuffer();
    audioBuffer = await audioCtx.decodeAudioData(ab);
  } catch(e) { console.warn('Audio decode failed (pitch shift unavailable):', e); }
}

function stopPitchSources() {
  activePitchSrcs.forEach(s => { try { s.stop(); } catch(_) {} s.disconnect(); });
  activePitchSrcs = [];
  if (pitchMixGain) { pitchMixGain.disconnect(); pitchMixGain = null; }
}

// Restart the pitch audio on EVERY rendered frame, re-anchoring it to the
// video's current position so it plays in lock with every frame. The A17
// engine's pitched buffer is re-started at the current frame each time, so the
// speed follows the video frame-by-frame with no drift.
function syncPitchSources() {
  if (!audioCtx || activePitchSrcs.length === 0) return;
  if (video.paused || isExporting) return;
  startPitchSources(video.currentTime, currentRepMultiplier);
}

const processedAudioCache = new Map();
let audioFxBufferCache = new WeakMap();

function pitchLayerSignature() {
  return `${pitchEngine}|${pitchLayers.map(l => `${roundSemi(l.semitones ?? 0)}:${(l.volume ?? 1).toFixed(3)}`).join(',')}`;
}

function invalidateProcessedAudio() {
  processedAudioCache.clear();
  audioFxBufferCache = new WeakMap();
}

function applyPitchPass(srcBuffer) {
  const N  = pitchLayers.length;
  const ch = srcBuffer.numberOfChannels;
  const out = audioCtx.createBuffer(ch, srcBuffer.length, srcBuffer.sampleRate);
  for (let c = 0; c < ch; c++) {
    const src = srcBuffer.getChannelData(c);
    const dst = out.getChannelData(c);
    pitchLayers.forEach(layer => {
      const semi    = roundSemi(layer.semitones ?? 0);
      const shifted = semi === 0 ? src : pitchShiftChannel(src, semi);
      const volPct  = Math.max(0, (layer.volume ?? 1) * 100) + pitchAutoBoost(N);
      const g       = volPct / (100 * N);
      const len     = Math.min(dst.length, shifted.length);
      for (let i = 0; i < len; i++) dst[i] += shifted[i] * g;
    });
    for (let i = 0; i < dst.length; i++) dst[i] = Math.max(-1, Math.min(1, dst[i]));
  }
  if (pitchEngine === 'kinemaster') {
    const fadeSamples = Math.min(Math.floor(srcBuffer.sampleRate * 0.09), Math.floor(out.length / 2));
    for (let c = 0; c < ch; c++) {
      const dst = out.getChannelData(c);
      for (let i = 0; i < fadeSamples; i++) {
        const fadeIn = i / Math.max(1, fadeSamples);
        const fadeOut = (fadeSamples - i) / Math.max(1, fadeSamples);
        dst[i] *= fadeIn;
        dst[dst.length - 1 - i] *= fadeOut;
      }
    }
  }
  return out;
}

async function getProcessedAudio(reps, onProgress, base) {
  const b = base || currentAudioBase();
  if (!b.buffer || !audioCtx || pitchLayers.length === 0) return b.buffer;
  const passes = Math.max(1, reps || 1);
  const sig    = `${b.key}|${pitchLayerSignature()}`;
  const key    = `${passes}|${sig}`;
  if (processedAudioCache.has(key)) return processedAudioCache.get(key);
  let buf = b.buffer, start = 0;
  for (let p = passes - 1; p >= 1; p--) {
    const k = `${p}|${sig}`;
    if (processedAudioCache.has(k)) { buf = processedAudioCache.get(k); start = p; break; }
  }
  for (let p = start; p < passes; p++) {
    if (onProgress) onProgress(p + 1, passes);
    buf = await new Promise(res => setTimeout(() => res(applyPitchPass(buf)), 0));
    processedAudioCache.set(`${p + 1}|${sig}`, buf);
  }
  return buf;
}

const pitchShiftCache = new Map();
const roundSemi = s => Math.round(s * 100) / 100;

const LANCZOS_A = 3;
function lanczosKernel(x) {
  if (x === 0) return 1;
  const ax = Math.abs(x);
  if (ax >= LANCZOS_A) return 0;
  const px = Math.PI * x;
  return (LANCZOS_A * Math.sin(px) * Math.sin(px / LANCZOS_A)) / (px * px);
}
function linearResample(data, ratio) {
  const outLen = Math.max(1, Math.floor(data.length / ratio));
  const out = new Float32Array(outLen);
  const scale = ratio > 1 ? ratio : 1;
  const invScale = 1 / scale;
  const half = Math.ceil(LANCZOS_A * scale);
  for (let i = 0; i < outLen; i++) {
    const srcPos = i * ratio;
    const i0 = Math.floor(srcPos);
    let acc = 0, wsum = 0;
    for (let j = i0 - half + 1; j <= i0 + half; j++) {
      const w = lanczosKernel((srcPos - j) * invScale);
      if (w === 0) continue;
      acc  += (data[j] ?? 0) * w;
      wsum += w;
    }
    out[i] = wsum !== 0 ? acc / wsum : 0;
  }
  return out;
}

const fftTables = new Map();
function getFFTTables(n) {
  let t = fftTables.get(n);
  if (t) return t;
  const cos = new Float32Array(n / 2), sin = new Float32Array(n / 2);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(-2 * Math.PI * i / n); sin[i] = Math.sin(-2 * Math.PI * i / n); }
  const rev = new Uint32Array(n);
  const bits = Math.log2(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
    rev[i] = r;
  }
  t = { cos, sin, rev };
  fftTables.set(n, t);
  return t;
}
function fft(re, im, inverse) {
  const n = re.length, { cos, sin, rev } = getFFTTables(n);
  for (let i = 0; i < n; i++) {
    const j = rev[i];
    if (j > i) { let tr = re[i]; re[i] = re[j]; re[j] = tr; let ti = im[i]; im[i] = im[j]; im[j] = ti; }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1, step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const wr = cos[k], wi = inverse ? -sin[k] : sin[k];
        const a = i + j, b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr;        im[a] += ti;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

const princarg = p => p - 2 * Math.PI * Math.round(p / (2 * Math.PI));

function wsolaTimeStretch(data, stretch, targetLen = 0, N = 2048, Hs = 256) {
  if (!isFinite(stretch) || stretch <= 0) stretch = 1;
  const outLen = Math.max(1, targetLen || Math.round(data.length * stretch));
  if (outLen === data.length && stretch === 1) return data;
  const Ha     = Math.max(1e-6, Hs * (data.length / outLen));
  const bins   = N / 2 + 1;

  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);

  const out    = new Float32Array(outLen + N);
  const wsum   = new Float32Array(outLen + N);
  const re     = new Float32Array(N), im = new Float32Array(N);
  const lastPh = new Float32Array(bins);
  const sumPh  = new Float32Array(bins);
  const mag    = new Float32Array(bins);
  const ph     = new Float32Array(bins);
  const prevMag= new Float32Array(bins);
  const omega  = new Float32Array(bins);
  for (let k = 0; k < bins; k++) omega[k] = 2 * Math.PI * k / N;

  const inShift = (N / 2) * (data.length / outLen - 1);
  let outPos = 0, frame = 0, first = true, avgFlux = 0, sinceReset = 1e9;
  const minResetGap = Math.max(2, Math.round(N / (2 * Hs)));
  while (outPos < outLen) {
    const inPos = Math.round(frame * Ha + inShift);
    for (let i = 0; i < N; i++) { const s = inPos + i; re[i] = (s >= 0 ? (data[s] ?? 0) : 0) * win[i]; im[i] = 0; }
    fft(re, im, false);

    let flux = 0;
    for (let k = 0; k < bins; k++) {
      const m = Math.hypot(re[k], im[k]);
      mag[k] = m;
      ph[k]  = Math.atan2(im[k], re[k]);
      const d = m - prevMag[k];
      if (d > 0) flux += d;
    }
    let energy = 0;
    for (let k = 0; k < bins; k++) energy += mag[k];
    const fluxRatio = energy > 1e-6 ? flux / energy : 0;
    const transient = !first && sinceReset >= minResetGap &&
      (fluxRatio > 0.32 || (avgFlux > 1e-6 && fluxRatio > 3.2 * avgFlux));
    avgFlux = first ? fluxRatio : avgFlux * 0.85 + fluxRatio * 0.15;

    if (first || transient) {
      const floor = 1e-4 * energy / bins;
      for (let k = 0; k < bins; k++) if (mag[k] > floor) sumPh[k] = ph[k];
      sinceReset = 0;
    } else {
      sinceReset++;
      for (let k = 0; k < bins; k++) {
        const dev  = princarg(ph[k] - lastPh[k] - omega[k] * Ha);
        const freq = omega[k] + dev / Ha;
        sumPh[k] += freq * Hs;
      }
      let peak = 1;
      for (let k = 1; k < bins - 1; k++) {
        if (mag[k] > mag[k - 1] && mag[k] >= mag[k + 1]) {
          let next = k + 1;
          while (next < bins - 1 && mag[next] >= mag[next + 1]) next++;
          for (let j = peak; j < next; j++) {
            if (j === k) continue;
            sumPh[j] = sumPh[k] + (ph[j] - ph[k]);
          }
          peak = next;
        }
      }
    }

    for (let k = 0; k < bins; k++) {
      lastPh[k]  = ph[k];
      prevMag[k] = mag[k];
      const c = Math.cos(sumPh[k]), s = Math.sin(sumPh[k]);
      re[k] = mag[k] * c; im[k] = mag[k] * s;
      if (k > 0 && k < N / 2) { re[N - k] = mag[k] * c; im[N - k] = -mag[k] * s; }
    }
    im[0] = 0; if (N / 2 < bins) im[N / 2] = 0;
    fft(re, im, true);

    for (let i = 0; i < N; i++) {
      const o = outPos + i;
      if (o >= out.length) break;
      out[o]  += re[i] * win[i];
      wsum[o] += win[i] * win[i];
    }

    first = false;
    frame++;
    outPos = Math.round(frame * Hs);
  }

  for (let i = 0; i < outLen; i++) if (wsum[i] > 1e-6) out[i] /= wsum[i];
  return out.subarray(0, outLen);
}

function setPitchEngine(v) {
  pitchEngine = ['capcut', 'a17', 'kinemaster', 'avs', 'audioalter'].includes(v) ? v : 'default';
  pitchShiftCache.clear();
  invalidateProcessedAudio();
  stopPitchSources();
  if (!video.paused && !isExporting && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}

function syncResample(data, ratio, taps) {
  const outLen = Math.max(1, Math.floor(data.length / ratio));
  const out = new Float32Array(outLen);
  const half = taps >> 1;
  for (let i = 0; i < outLen; i++) {
    const srcPos = i * ratio;
    const i0 = Math.floor(srcPos);
    let acc = 0, wsum = 0;
    for (let j = i0 - half + 1; j <= i0 + half; j++) {
      const x = srcPos - j;
      const px = Math.PI * x;
      const w = Math.abs(x) < taps ? (Math.abs(x) < 1e-6 ? 1 : Math.sin(px) / px) * (0.42 + 0.5 * Math.cos(2 * Math.PI * x / (taps - 1)) + 0.08 * Math.cos(4 * Math.PI * x / (taps - 1))) : 0;
      if (w === 0) continue;
      acc  += (data[j] ?? 0) * w;
      wsum += w;
    }
    out[i] = wsum !== 0 ? acc / wsum : 0;
  }
  return out;
}

function pitchShiftChannel(data, semitones) {
  const ratio = Math.pow(2, semitones / 12);
  // Audio Alter-style pitch shifting: band-limited resampling plus WSOLA time
  // restoration keeps duration/tempo steady while the selected pitch changes.
  const resampled = (pitchEngine === 'a17' || pitchEngine === 'avs' || pitchEngine === 'audioalter')
    ? syncResample(data, ratio, pitchEngine === 'audioalter' ? 48 : 32)
    : linearResample(data, ratio);
  if (pitchEngine === 'a17') {
    // A17: the audio sped up to match the semitone — plain resample (speed +
    // pitch up together). No phase-vocoder re-stretch back to the original
    // duration, which is what caused the TV-static artifacts.
    const out = new Float32Array(data.length);
    for (let i = 0; i < data.length; i++) out[i] = resampled.length ? resampled[i % resampled.length] : 0;
    return out;
  }
  const stretched = wsolaTimeStretch(resampled, ratio, data.length);
  let out = new Float32Array(data.length);
  out.set(stretched.subarray(0, Math.min(stretched.length, data.length)));
  if (pitchEngine === 'avs' && semitones !== 0) {
    const sr = audioCtx ? audioCtx.sampleRate : 44100;
    let seed = (Math.abs(Math.round(semitones * 100)) + data.length) >>> 0;
    const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    for (let cursor = Math.floor(sr * 0.06); cursor < out.length; cursor += Math.floor(sr * (0.08 + random() * 0.32))) {
      const chunk = Math.max(12, Math.floor(sr * (0.012 + random() * 0.038)));
      const repeats = 2 + Math.floor(random() * 4);
      const speed = 1.25 + random() * 1.75;
      const sourceStart = Math.max(0, cursor - Math.floor(chunk * (0.5 + random())));
      const eventLength = Math.floor(chunk * repeats / speed);
      const gain = 0.7 + random() * 0.5;
      for (let i = 0; i < eventLength && cursor + i < out.length; i++) {
        const fastIndex = Math.floor((i * speed) % chunk);
        out[cursor + i] = out[sourceStart + fastIndex] * gain;
      }
    }
  }
  if ((pitchEngine === 'capcut' && semitones !== 0)
      || (pitchEngine === 'kinemaster' && Math.abs(semitones) > 12)) {
    const rate = audioCtx ? audioCtx.sampleRate : 44100;
    const delay = Math.max(1, Math.round(rate * (pitchEngine === 'kinemaster' ? 0.0475 : 0.025)));
    const delayed = new Float32Array(data.length);
    delayed.set(out.subarray(0, Math.max(0, data.length - delay)), delay);
    out = delayed;
  }
  return out;
}

function renderPitchShiftedBuffer(srcBuffer, semitones) {
  return new Promise(resolve => {
    setTimeout(() => {
      const outBuf = audioCtx.createBuffer(srcBuffer.numberOfChannels, srcBuffer.length, 44100);
      for (let ch = 0; ch < srcBuffer.numberOfChannels; ch++) {
        outBuf.getChannelData(ch).set(pitchShiftChannel(srcBuffer.getChannelData(ch), semitones));
      }
      resolve(outBuf);
    }, 0);
  });
}

async function getPitchShiftedBuffer(semitones) {
  const key = roundSemi(semitones);
  if (key === 0) return audioBuffer;
  if (pitchShiftCache.has(key)) return pitchShiftCache.get(key);
  const p = renderPitchShiftedBuffer(audioBuffer, key);
  pitchShiftCache.set(key, p);
  return p;
}

let pitchStartToken = 0;

// Play the saved/re-saved audio for the given rep pass count from `offset` seconds.
// When a video source is active its audio replaces the clip's audio, and it goes
// through the exact same pitch stack. For a source, the pass count RESTARTS from 1
// at the export where that source first appears (its exportNum), rather than
// inheriting the main clip's global count from export 1.
async function startPitchSources(offset, repMultiplier) {
  const myToken = ++pitchStartToken;
  stopPitchSources();
  if (!audioCtx) return;
  const bases = currentAudioBases().filter(b => b.buffer);
  if (!bases.length) return;
  const anySource = bases.some(b => b.key !== 'main');
  const hasAudioFx = anyAudioEffectActive();
  const hasReverseDup = hasReverseDifferenceLayer();
  if (!anySource && pitchLayers.length === 0 && !reverseAudio && !hasAudioFx && !hasReverseDup) return;

  pitchMixGain = audioCtx.createGain();
  pitchMixGain.gain.value = 1;
  pitchMixGain.connect(audioDest);
  pitchMixGain.connect(audioCtx.destination);

  for (const base of bases) {
    let mult = Math.max(1, repMultiplier || 1);
    if (base.source) mult = sourceEffectMultiplier(base.source);
    let buf = pitchLayers.length > 0 ? await getProcessedAudio(mult, null, base) : base.buffer;
    if (reverseAudio && (mult % 2 === 1) && buf) buf = reverseBuffer(buf);
    if (buf) for (let pass = 0; pass < mult; pass++) {
      if (hasAudioFx) buf = await renderAudioEffectsBuffer(buf);
      if (hasReverseDup) buf = mixReversedDuplicateAudio(buf, base.buffer);
    }
    if (!buf || myToken !== pitchStartToken) continue;
    const src = audioCtx.createBufferSource();
    src.buffer = buf; src.loop = true; src.playbackRate.value = getVideoSpeed();
    src.connect(pitchMixGain);
    src.start(0, Math.max(0, Math.min(offset || 0, buf.duration - 0.001)) % buf.duration);
    activePitchSrcs.push(src);
  }
}

function isPitchActive() {
  const bases = currentAudioBases();
  return bases.some(b => !!b.buffer && (pitchLayers.length > 0 || b.key !== 'main' || reverseAudio)) || anyAudioEffectActive() || hasReverseDifferenceLayer();
}

function pitchAutoBoost(N) {
  if (N <= 1) return 0;
  return 83.333333 + (N - 2) * 33.333333;
}

function addPitchLayer() {
  pitchLayers.push({ id: ++pitchLayerCounter, semitones: 0, volume: 1.0 });
  invalidateProcessedAudio();
  updateSourceGain();
  renderPitchLayerList();
}

function removePitchLayer(id) {
  pitchLayers = pitchLayers.filter(l => l.id !== id);
  invalidateProcessedAudio();
  stopPitchSources();
  updateSourceGain();
  renderPitchLayerList();
}

function setPitchSemitones(id, val) {
  if (isExporting) return;
  const layer = pitchLayers.find(l => l.id === id);
  if (!layer) return;
  const n = parseFloat(val);
  if (!isNaN(n) && n !== layer.semitones) { layer.semitones = n; invalidateProcessedAudio(); }
}

function setPitchVolume(id, val) {
  if (isExporting) return;
  const layer = pitchLayers.find(l => l.id === id);
  if (!layer) return;
  const n = parseFloat(val);
  if (isNaN(n)) return;
  const v = Math.max(0, n) / 100;
  if (v !== layer.volume) { layer.volume = v; invalidateProcessedAudio(); }
}

function renderPitchLayerList() {
  const container = document.getElementById('audio-pitch-list');
  container.innerHTML = '';
  const visibleLayers = pitchLayers.filter(layer => !layer.scenePitch);
  if (visibleLayers.length === 0) {
    const sceneLayer = pitchLayers.find(layer => layer.scenePitch);
    container.innerHTML = sceneLayer
      ? '<span class="pitch-mix-hint">Scene pitch applied: ' + (sceneLayer.semitones > 0 ? '+' : '') + sceneLayer.semitones + ' st.</span>'
      : '<span class="pitch-mix-hint">No pitch layers — original audio passes through.</span>';
    return;
  }
  visibleLayers.forEach((layer, idx) => {
    const div = document.createElement('div');
    div.className = 'pitch-layer-item';
    const volPct = Math.round((layer.volume ?? 1) * 100);
    div.innerHTML = `
      <span class="pitch-layer-title">Layer ${idx + 1}</span>
      <span class="param-label" style="color:#7dffb0">Semitones</span>
      <input class="pitch-semitones-input" type="number" value="${layer.semitones ?? 0}" step="1" min="-48" max="48"
        onchange="setPitchSemitones(${layer.id}, this.value)" oninput="setPitchSemitones(${layer.id}, this.value)">
      <span class="param-label" style="color:#7dffb0">Volume %</span>
      <input class="pitch-volume-input" type="number" value="${volPct}" step="5" min="0" max="200"
        onchange="setPitchVolume(${layer.id}, this.value)" oninput="setPitchVolume(${layer.id}, this.value)">
      <span class="pitch-layer-hint">${layer.semitones >= 0 ? '+' : ''}${layer.semitones ?? 0} st (×${Math.pow(2, (layer.semitones ?? 0) / 12).toFixed(3)} pitch) &nbsp;· ${volPct}% vol</span>
      <button class="pitch-layer-del" onclick="removePitchLayer(${layer.id})">✕</button>`;
    container.appendChild(div);
  });
}

video.addEventListener('play', () => {
  if (isExporting) return;
  if (isPitchActive()) {
    ensureAudioCtx();
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    startPitchSources(video.currentTime, currentRepMultiplier);
  }
});

video.addEventListener('pause', () => {
  if (isExporting) return;
  if (isPitchActive()) stopPitchSources();
});

video.addEventListener('seeked', () => {
  if (isExporting) return;
  if (isPitchActive() && !video.paused) startPitchSources(video.currentTime, currentRepMultiplier);
});

function ensureAudioTap() { ensureAudioCtx(); }

function setExportingUI(on) {
  document.getElementById('proExportBtn').disabled    = on;
  document.getElementById('proExportBtn').textContent = on ? 'Processing…' : 'Process';
  document.getElementById('playBtn').disabled      = on || !videoLoaded;
  document.getElementById('cancelBtn').style.display = on ? 'inline-block' : 'none';
  document.getElementById('chooseBtn').classList.toggle('disabled', on);
  document.getElementById('fileInput').disabled = on;
  document.getElementById('addLayerBtn').disabled = on;
  document.getElementById('buildDescribedEffectBtn').disabled = on;
  document.getElementById('effectDescriptionInput').disabled = on;
  document.getElementById('repetitionsInput').disabled = on;
  document.getElementById('mainStartInput').disabled = on;
  document.getElementById('lastRepOnlyChk').disabled   = on;
  document.getElementById('reverseVideoChk').disabled  = on;
  document.getElementById('durationInput').disabled = on;
  document.getElementById('fpsInput').disabled = on;
  document.getElementById('addPitchLayerBtn').disabled = on;
  document.getElementById('pitchEngineSelect').disabled = on;
  document.getElementById('addAudioEffectBtn').disabled = on;
  document.getElementById('saveChainBtn').disabled = on;
  document.getElementById('chainFileInput').disabled = on;
  document.getElementById('loadChainBtn').classList.toggle('disabled', on);
  document.querySelectorAll('.layer-del, .effect-type-btn, .layer-move, .pitch-layer-del, .pitch-semitones-input, .pitch-volume-input, .remap-radio').forEach(b => b.disabled = on);
  document.querySelectorAll('#audio-effects-section .ae-input, #audio-effects-section .ae-select, #audio-effects-section .ae-file-input, #audio-effects-section button, #audio-effects-section .ae-toggle input, #audio-effects-section .ae-graph, #scenes-section input, #scenes-section button').forEach(b => b.disabled = on);
  updateMusicState();
}

function resetExportState() {
  isExporting = false; exportCancelled = false;
  sceneExportMode = false;
  scenePlaybackActive = false; currentSceneId = null;
  currentRepMultiplier = 1;
  stopPitchSources();
  stopManualCapture();
  if (captureStream) { captureStream.getVideoTracks().forEach(t => t.stop()); captureStream = null; }
  mediaRecorder = null; recordedChunks = [];
  setExportingUI(false);
  document.getElementById('progress-fill').style.width = '0%';
}

let manualDriveActive = false;
let manualCaptureTimer = null;
let manualFrameCallbackId = null;

function driveManualCapture(mySession, videoTrack, fps = 30) {
  manualDriveActive = true;
  const frameInterval = Math.max(8, 1000 / fps);
  let lastVideoFrameAt = -Infinity;
  const captureFrame = () => {
    if (!manualDriveActive || exportSessionId !== mySession) {
      stopManualCapture();
      return;
    }
    renderFrame();
    try { gl.flush(); } catch (_) {}
    try { videoTrack.requestFrame(); } catch (_) {}
  };
  const onVideoFrame = () => {
    if (!manualDriveActive || exportSessionId !== mySession) return;
    lastVideoFrameAt = performance.now();
    captureFrame();
    manualFrameCallbackId = video.requestVideoFrameCallback(onVideoFrame);
  };
  // Normally capture against the source's decoded frame clock so video frames
  // stay aligned with the media-element audio track. A low-rate watchdog only
  // supplies still frames if decoding actually stalls or playback is paused.
  captureFrame();
  manualFrameCallbackId = video.requestVideoFrameCallback(onVideoFrame);
  manualCaptureTimer = setInterval(() => {
    if (!manualDriveActive || exportSessionId !== mySession) {
      stopManualCapture();
      return;
    }
    const stalled = performance.now() - lastVideoFrameAt > Math.max(frameInterval * 2, 100);
    if (video.paused || stalled) captureFrame();
  }, frameInterval);
}

function stopManualCapture() {
  manualDriveActive = false;
  if (manualCaptureTimer !== null) {
    clearInterval(manualCaptureTimer);
    manualCaptureTimer = null;
  }
  if (manualFrameCallbackId !== null && typeof video.cancelVideoFrameCallback === 'function') {
    try { video.cancelVideoFrameCallback(manualFrameCallbackId); } catch (_) {}
    manualFrameCallbackId = null;
  }
}

function cancelExport() {
  if (!isExporting) return;
  exportCancelled = true;
  video.pause();
  document.getElementById('playBtn').textContent = 'Play';
  const cancelledSession = exportSessionId;
  if (mediaRecorder && (mediaRecorder.state === 'recording' || mediaRecorder.state === 'paused')) {
    mediaRecorder.stop();
    setTimeout(() => { if (isExporting && exportSessionId === cancelledSession) finishExport(cancelledSession); }, 3000);
  } else if (mediaRecorder) {
    finishExport(cancelledSession);
  }
}

async function waitForDecodedFrame(time, sessionId) {
  if (exportSessionId !== sessionId || exportCancelled) throw new Error('Export cancelled.');
  if (video.readyState < 2) {
    await new Promise((resolve, reject) => {
      let done = false;
      let cancelCheck = null;
      const finish = (error) => {
        if (done) return;
        done = true;
        if (cancelCheck) clearInterval(cancelCheck);
        video.removeEventListener('loadeddata', onReady);
        video.removeEventListener('canplay', onReady);
        video.removeEventListener('error', onError);
        error ? reject(error) : resolve();
      };
      const onReady = () => { if (video.readyState >= 2) finish(); };
      const onError = () => finish(new Error('Video frame decode failed.'));
      cancelCheck = setInterval(() => {
        if (exportSessionId !== sessionId || exportCancelled) finish(new Error('Export cancelled.'));
      }, 100);
      video.addEventListener('loadeddata', onReady);
      video.addEventListener('canplay', onReady);
      video.addEventListener('error', onError);
      onReady();
    });
  }
  // The seek path also waits for requestVideoFrameCallback before sampling, so
  // renderFrame cannot capture the previous frame and hold it in the output.
}

function waitForPresentedVideoFrame(target, sessionId, previousTime) {
  if (typeof video.requestVideoFrameCallback !== 'function') return Promise.resolve();
  return new Promise((resolve, reject) => {
    let callbackId = null;
    let cancelCheck = null;
    let presentationAttempts = 0;
    const tolerance = Math.max(0.05, 1.5 / getExportFps());
    const finish = error => {
      if (cancelCheck) clearInterval(cancelCheck);
      if (callbackId !== null && typeof video.cancelVideoFrameCallback === 'function') {
        try { video.cancelVideoFrameCallback(callbackId); } catch (_) {}
      }
      error ? reject(error) : resolve();
    };
    const onFrame = (_now, metadata) => {
      if (exportSessionId !== sessionId || exportCancelled) {
        finish(new Error('Export cancelled.'));
        return;
      }
      const shownTime = Number(metadata && metadata.mediaTime);
      const isOldFrame = Number.isFinite(shownTime) && Math.abs(target - previousTime) >= 0.75 / getExportFps()
        && Math.abs(shownTime - previousTime) < 0.0005;
      if (Number.isFinite(shownTime) && (Math.abs(shownTime - target) > tolerance || isOldFrame) && presentationAttempts < 3) {
        presentationAttempts++;
        callbackId = video.requestVideoFrameCallback(onFrame);
        return;
      }
      // Do not deadlock on browsers that report coarse/rounded mediaTime values:
      // after several presented frames, accept the current decoded seek result.
      finish();
    };
    cancelCheck = setInterval(() => {
      if (exportSessionId !== sessionId || exportCancelled) finish(new Error('Export cancelled.'));
    }, 100);
    callbackId = video.requestVideoFrameCallback(onFrame);
  });
}

async function seekTo(time, sessionId) {
  if (exportSessionId !== sessionId || exportCancelled) throw new Error('Export cancelled.');
  const target = Math.max(0, Math.min(Number(time) || 0, Number(video.duration) || Number(time) || 0));
  const previousTime = video.currentTime;
  const needsSeek = video.seeking || Math.abs(previousTime - target) >= 0.0001;
  // The seeked event and decoded-data readiness gate the frame. Waiting for an
  // additional video-frame callback can deadlock on paused browsers that quantize
  // currentTime and never present another callback after a completed seek.
  if (needsSeek) {
    await new Promise((resolve, reject) => {
      let done = false;
      let cancelCheck = null;
      const finish = (error) => {
        if (done) return;
        done = true;
        if (cancelCheck) clearInterval(cancelCheck);
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('error', onError);
        error ? reject(error) : resolve();
      };
      const onSeeked = () => {
        if (Math.abs(video.currentTime - target) < Math.max(0.05, 1.5 / getExportFps())) finish();
      };
      const onError = () => finish(new Error('Video seek failed.'));
      cancelCheck = setInterval(() => {
        if (exportSessionId !== sessionId || exportCancelled) finish(new Error('Export cancelled.'));
      }, 100);
      video.addEventListener('seeked', onSeeked);
      video.addEventListener('error', onError);
      if (Math.abs(video.currentTime - target) >= 0.0001) {
        try { video.currentTime = target; }
        catch (error) { finish(error); }
      } else if (!video.seeking) finish();
    });
  }
  await waitForDecodedFrame(target, sessionId);
}

function getExportFps() {
  const v = parseInt(document.getElementById('fpsInput').value, 10);
  return (!isNaN(v) && v >= 1) ? v : 30;
}

function getTrimDuration() {
  const input = document.getElementById('durationInput');
  const v = parseFloat(input && input.value);
  if (!Number.isFinite(v) || v <= 0) return null;
  const fps = getExportFps();
  // Keep every positive trim at least one output frame long.
  return Math.max(1, Math.round(v * fps)) / fps;
}

function getMainStartTime() {
  const input = document.getElementById('mainStartInput');
  const parsed = parseFloat(input && input.value);
  let start = Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  if (video.duration && isFinite(video.duration)) start = Math.min(start, Math.max(0, video.duration - 0.001));
  return start;
}

function setMainStartTime(value) {
  const parsed = parseFloat(value);
  const input = document.getElementById('mainStartInput');
  if (input) input.value = Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  if (!videoLoaded || isExporting) return;
  const start = getMainStartTime();
  try { video.currentTime = start; } catch (_) {}
  seekVideoSources(start).catch(() => {});
  if (isPitchActive() && !video.paused) startPitchSources(start, currentRepMultiplier);
}

function getMainSegmentDuration(start = getMainStartTime()) {
  const remaining = Math.max(0, (Number(video.duration) || 0) - start);
  const trim = getTrimDuration();
  return trim === null ? remaining : Math.min(trim, remaining);
}

function waitForEndOrTrim(sessionId, segmentDuration, segmentStart = 0) {
  return new Promise(resolve => {
    const stopAtTime = segmentStart + Math.max(0, Number(segmentDuration) || 0);
    const videoDuration = Number(video.duration);
    const useTrim = Number.isFinite(videoDuration) && stopAtTime < videoDuration - 0.0001;
    let poll = null;
    let done = false;
    function cleanup() {
      if (done) return;
      done = true;
      video.removeEventListener('ended', onEnd);
      video.removeEventListener('timeupdate', onTime);
      if (poll !== null) clearInterval(poll);
    }
    const onEnd = () => { cleanup(); resolve(true); };
    const onTime = () => {
      if (useTrim && video.currentTime >= stopAtTime) {
        video.pause();
        cleanup();
        resolve(true);
      }
    };
    video.addEventListener('ended', onEnd);
    if (useTrim) video.addEventListener('timeupdate', onTime);
    // timeupdate is throttled or occasionally omitted in some browsers. Poll
    // the media clock too so a trim always stops at its requested boundary.
    poll = setInterval(() => {
      if (exportSessionId !== sessionId || exportCancelled || !isExporting) {
        cleanup();
        resolve(false);
        return;
      }
      onTime();
    }, 50);
  });
}

async function startExport(forceRealtime = false) {
  const sceneQueue = playableScenes();
  const sceneMode = sceneQueue.length > 0;
  const mainStartTime = sceneMode ? 0 : getMainStartTime();
  if (!videoLoaded || isExporting) return;
  // Keep the currently edited clip's latest layer order/settings in the sequence before export switches clips.
  if (sceneMode) saveEditedSceneSettings();
  // On WebKit (iPad Safari), canvas.captureStream() always produces a blank
  // video when recorded with MediaRecorder (WebKit bug 206829 / 229611), so
  // route to the WebCodecs encoder, which reads canvas pixels directly and
  // produces a real, playable MP4.
  if (isWebkitCaptureBroken && !forceRealtime) { startProExport(); return; }
  const repetitions = getRepetitions();
  isExporting = true; exportCancelled = false; recordedChunks = [];
  const mySession = ++exportSessionId;
  closeOutputStrip();
  setExportingUI(true);
  setStatus('Seeking to start…');
  document.getElementById('progress-fill').style.width = '0%';
  video.pause();
  document.getElementById('playBtn').textContent = 'Play';
  if (sceneMode) {
    sceneExportMode = true;
    scenePlaybackToken++; scenePlaybackActive = false; currentSceneId = null;
    try { await loadSceneIntoVideo(sceneQueue[0]); }
    catch (error) { resetExportState(); setStatus('Could not load scene: ' + error.message); return; }
  }
  try { await seekTo(mainStartTime, mySession); await seekVideoSources(mainStartTime); }
  catch (_) { resetExportState(); setStatus('Export cancelled.'); return; }
  if (exportCancelled || exportSessionId !== mySession) {
    resetExportState(); setStatus('Export cancelled.'); return;
  }
  ensureAudioTap();
  if (audioCtx && audioCtx.state === 'suspended') await audioCtx.resume().catch(() => {});
  const exportFps = getExportFps();
  // On WebKit the manual requestFrame() path doesn't feed frames to the
  // recorder, so only use it where it actually works (Chromium). Everywhere
  // else we keep a fixed real-time capture that WebKit can sample.
  const supportsManual = !isWebkitCaptureBroken && typeof video.requestVideoFrameCallback === 'function';
  let manualCapture = false;
  try {
    captureStream = canvas.captureStream(supportsManual ? 0 : exportFps);
    if (supportsManual) {
      const vt = captureStream.getVideoTracks()[0];
      manualCapture = !!(vt && typeof vt.requestFrame === 'function');
      if (!manualCapture) captureStream = canvas.captureStream(exportFps);
    }
  }
  catch (e) { resetExportState(); setStatus('Error: captureStream() not supported.'); return; }
  if (audioDest) audioDest.stream.getAudioTracks().forEach(t => captureStream.addTrack(t));
  if (manualCapture) driveManualCapture(mySession, captureStream.getVideoTracks()[0], exportFps);
  let mime = 'video/mp4;codecs=avc1.4d002a,mp4a.40.2';
  if (!MediaRecorder.isTypeSupported(mime)) mime = 'video/mp4;codecs=avc1.4d002a';
  if (!MediaRecorder.isTypeSupported(mime)) mime = 'video/mp4;codecs=avc1.42E01E,mp4a.40.2';
  if (!MediaRecorder.isTypeSupported(mime)) mime = 'video/mp4;codecs=avc1.42E01E';
  if (!MediaRecorder.isTypeSupported(mime)) mime = 'video/mp4';
  if (!MediaRecorder.isTypeSupported(mime)) mime = 'video/webm;codecs=vp9,opus';
  if (!MediaRecorder.isTypeSupported(mime)) mime = 'video/webm;codecs=vp8,opus';
  if (!MediaRecorder.isTypeSupported(mime)) mime = 'video/webm';
  const isMP4 = mime.startsWith('video/mp4');
  lastExportMime = mime;
  try { mediaRecorder = new MediaRecorder(captureStream, { mimeType: mime, videoBitsPerSecond: 25_000_000 }); }
  catch (e) { resetExportState(); setStatus('Error: MediaRecorder setup failed.'); return; }
  mediaRecorder.ondataavailable = e => { if (e.data?.size > 0) recordedChunks.push(e.data); };
  mediaRecorder.onstop = () => finishExport(mySession);
  let recorderStarted = false;
  if (sceneMode) {
    const lastRepOnly = getLastRepOnly();
    const repStart = lastRepOnly ? repetitions - 1 : 0;
    const totalSegments = (repetitions - repStart) * sceneQueue.length;
    let finishedSegments = 0;
    sceneExport:
    for (let rep = repStart; rep < repetitions; rep++) {
      if (exportCancelled || exportSessionId !== mySession) break;
      currentRepMultiplier = rep + 1;
      for (let sceneIndex = 0; sceneIndex < sceneQueue.length; sceneIndex++) {
        if (exportCancelled || exportSessionId !== mySession) break sceneExport;
        if (mediaRecorder && mediaRecorder.state === 'recording') {
          try { mediaRecorder.pause(); } catch (_) {}
        }
        const scene = sceneQueue[sceneIndex];
        activateSceneSettings(scene);
        setExportingUI(true);
        try { await loadSceneIntoVideo(scene); }
        catch (error) { setStatus('Scene load failed: ' + error.message); break sceneExport; }
        if (exportCancelled || exportSessionId !== mySession) break sceneExport;
        const sceneStart = Math.min(getSceneStart(scene), Math.max(0, video.duration - 0.001));
        try { await seekTo(sceneStart, mySession); }
        catch (_) { break sceneExport; }
        const requestedDuration = getSceneDuration(scene);
        const availableDuration = Math.max(0, video.duration - sceneStart);
        const sceneTrim = requestedDuration !== null && requestedDuration < availableDuration ? requestedDuration : null;
        const segmentDuration = sceneTrim === null ? availableDuration : sceneTrim;
        const trimLabel = sceneTrim !== null ? ' · ' + sceneTrim + 's' : '';
        setStatus('Exporting repetition ' + (rep + 1) + '/' + repetitions + ' · Scene ' + (sceneIndex + 1) + '/' + sceneQueue.length + trimLabel);
        if (isPitchActive()) await startPitchSources(sceneStart, rep + 1);
        if (!recorderStarted) {
          mediaRecorder.start(100);
          recorderStarted = true;
        } else if (mediaRecorder.state === 'paused' && typeof mediaRecorder.resume === 'function') {
          try { mediaRecorder.resume(); } catch (_) {}
        }
        video.play().catch(error => {
          console.warn('play() blocked during scene export:', error);
          cancelExport();
        });
        const currentSegment = finishedSegments;
        const iv = setInterval(() => {
          if (!isExporting || exportSessionId !== mySession) { clearInterval(iv); return; }
          const frac = segmentDuration > 0 ? Math.min(Math.max(0, video.currentTime - sceneStart), segmentDuration) / segmentDuration : 0;
          const pct = Math.min(100, Math.round(((currentSegment + frac) / totalSegments) * 100));
          document.getElementById('progress-fill').style.width = pct + '%';
          setStatus('Exporting… rep ' + (rep + 1) + '/' + repetitions + ' · Scene ' + (sceneIndex + 1) + '/' + sceneQueue.length + ' · ' + pct + '%');
        }, 200);
        const completed = await waitForEndOrTrim(mySession, sceneTrim, sceneStart);
        clearInterval(iv);
        if (isPitchActive()) stopPitchSources();
        if (!completed) break sceneExport;
        finishedSegments++;
      }
    }
    video.pause();
    document.getElementById('playBtn').textContent = 'Play';
    if (exportSessionId === mySession && !exportCancelled) {
      document.getElementById('progress-fill').style.width = '100%';
      if (mediaRecorder && (mediaRecorder.state === 'recording' || mediaRecorder.state === 'paused')) {
        mediaRecorder.stop();
        const finalSession = mySession;
        setTimeout(() => { if (isExporting && exportSessionId === finalSession) finishExport(finalSession); }, 3000);
      }
    }
    return;
  }
  const fullDuration = video.duration;
  const trimSecs     = getTrimDuration();
  const segDuration  = getMainSegmentDuration(mainStartTime);
  const lastRepOnly = getLastRepOnly();
  const repStart    = lastRepOnly ? repetitions - 1 : 0;
  for (let rep = repStart; rep < repetitions; rep++) {
    if (exportCancelled || exportSessionId !== mySession) break;
    currentRepMultiplier = rep + 1;
    if (rep > 0) {
      setStatus(`Repetition ${rep + 1} / ${repetitions} — seeking…`);
      if (mediaRecorder && mediaRecorder.state === 'recording' && typeof mediaRecorder.pause === 'function') {
        try { mediaRecorder.pause(); } catch (_) {}
      }
      try { await seekTo(mainStartTime, mySession); await seekVideoSources(mainStartTime); }
      catch (_) { break; }
    }
    if (exportCancelled || exportSessionId !== mySession) break;
    const trimLabel = trimSecs !== null ? ` trim:${trimSecs}s` : '';
    setStatus(`Exporting… rep ${rep + 1}/${repetitions} — effects ×${rep + 1}${trimLabel} (cancel anytime)`);
    if (isPitchActive()) await startPitchSources(mainStartTime, rep + 1);
    if (!recorderStarted) {
      mediaRecorder.start(100);
      recorderStarted = true;
    } else if (mediaRecorder.state === 'paused' && typeof mediaRecorder.resume === 'function') {
      try { mediaRecorder.resume(); } catch (_) {}
    }
    video.play().catch(e => {
      console.warn('play() blocked during export:', e);
      cancelExport();
    });
    const iv = setInterval(() => {
      if (!isExporting || exportSessionId !== mySession) { clearInterval(iv); return; }
      const frac    = segDuration > 0 ? Math.min(video.currentTime - mainStartTime, segDuration) / segDuration : 0;
      const overall = Math.min(100, Math.round(((rep - repStart + frac) / (repetitions - repStart)) * 100));
      document.getElementById('progress-fill').style.width = overall + '%';
      setStatus(`Exporting… rep ${rep + 1}/${repetitions} — ${overall}% total${trimLabel} (cancel anytime)`);
    }, 200);
    const completed = await waitForEndOrTrim(mySession, segDuration, mainStartTime);
    clearInterval(iv);
    if (isPitchActive()) stopPitchSources();
    if (!completed) break;
  }
  document.getElementById('playBtn').textContent = 'Play';
  if (exportSessionId === mySession && !exportCancelled) {
    document.getElementById('progress-fill').style.width = '100%';
    if (mediaRecorder && (mediaRecorder.state === 'recording' || mediaRecorder.state === 'paused')) {
      mediaRecorder.stop();
      const finalSession = mySession;
      setTimeout(() => { if (isExporting && exportSessionId === finalSession) finishExport(finalSession); }, 3000);
    }
  }
}

function finishExport(sessionId) {
  if (sessionId !== undefined && exportSessionId !== sessionId) return;
  const wasCancelled = exportCancelled;
  const chunks = recordedChunks.slice();
  resetExportState();
  if (chunks.length === 0) { setStatus('Export stopped — nothing recorded.'); return; }
  const blob = new Blob(chunks, { type: lastExportMime });
  lastOutputBlob = blob;
  if (lastOutputBlobUrl) { URL.revokeObjectURL(lastOutputBlobUrl); lastOutputBlobUrl = null; }
  lastOutputBlobUrl = URL.createObjectURL(blob);
  const ov = document.getElementById('outputVideo');
  ov.src = lastOutputBlobUrl; ov.load();
  document.getElementById('output-strip').classList.add('visible');
  updateMusicState();
  if (wasCancelled) {
    downloadOutput();
    setStatus('Export cancelled — partial video downloaded & shown below.');
  } else {
    const reps = getRepetitions();
    const lastOnly = getLastRepOnly();
    const expLabel = lastOnly
      ? `rep ${reps} only (effects ×${reps})`
      : `${reps} repetition${reps !== 1 ? 's' : ''} concatenated`;
    setStatus(`Export complete (${expLabel}) — output shown below.`);
    playTada();
  }
}

// Pro Export — frame-accurate offline export via WebCodecs.
async function startProExport() {
  const sceneQueue = playableScenes();
  const singleScene = sceneQueue.length === 1 ? sceneQueue[0] : null;
  if (sceneQueue.length > 1) {
    if (isWebkitCaptureBroken) {
      setStatus('Scene sequence export currently needs a browser with canvas MediaRecorder support.');
      return;
    }
    if (!videoLoaded) {
      try { await loadSceneIntoVideo(sceneQueue[0]); }
      catch (error) { setStatus('Could not load scene: ' + error.message); return; }
    }
    startExport(true);
    return;
  }
  if (isExporting) return;
  if (singleScene) {
    saveEditedSceneSettings();
    activateSceneSettings(singleScene);
    try { await loadSceneIntoVideo(singleScene); }
    catch (error) { setStatus('Could not load scene: ' + error.message); return; }
  }
  if (!videoLoaded) return;
  if (typeof VideoEncoder === 'undefined') {
    setStatus('Export requires WebCodecs (iOS 16.4+ / Chrome 94+ / Safari 16.4+).');
    return;
  }
  const repetitions  = getRepetitions();
  const lastRepOnly  = getLastRepOnly();
  const repStart     = lastRepOnly ? repetitions - 1 : 0;
  const exportedReps = repetitions - repStart;
  isExporting = true; exportCancelled = false;
  const mySession = ++exportSessionId;
  closeOutputStrip();
  setExportingUI(true);
  document.getElementById('progress-fill').style.width = '0%';
  setStatus('Process: loading muxer…');
  if (typeof Mp4Muxer === 'undefined') {
    try {
      await new Promise((res, rej) => {
        const s = document.createElement('script');
        s.src = 'https://cdn.jsdelivr.net/npm/mp4-muxer@4/build/mp4-muxer.js';
        s.onload = res;
        s.onerror = () => rej(new Error('Could not load mp4-muxer from CDN — check network connection.'));
        document.head.appendChild(s);
      });
    } catch (e) { resetExportState(); setStatus('Export: ' + e.message); return; }
  }
  if (exportCancelled || exportSessionId !== mySession) { resetExportState(); setStatus('Pro Export cancelled.'); return; }
  video.pause();
  document.getElementById('playBtn').textContent = 'Play';
  const mainStartTime = singleScene ? getSceneStart(singleScene) : getMainStartTime();
  setStatus('Pro Export: seeking to start…');
  try { await seekTo(mainStartTime, mySession); }
  catch (_) { resetExportState(); setStatus('Pro Export cancelled.'); return; }
  if (exportCancelled || exportSessionId !== mySession) { resetExportState(); setStatus('Pro Export cancelled.'); return; }
  // Decode source audio early for MP4 track metadata only; audio processing waits until video frames finish.
  if (!audioBuffer && currentVideoUrl) {
    setStatus('Pro Export: preparing audio track…');
    await decodeVideoAudio();
    if (exportCancelled || exportSessionId !== mySession) { resetExportState(); setStatus('Pro Export cancelled.'); return; }
  }
  const fps         = getExportFps();
  const trimSecs    = getTrimDuration();
  const sceneAvailable = Math.max(0, Number(video.duration) - mainStartTime);
  const sceneRequested = singleScene ? getSceneDuration(singleScene) : null;
  const segDuration = singleScene
    ? (sceneRequested === null ? sceneAvailable : Math.min(sceneRequested, sceneAvailable))
    : getMainSegmentDuration(mainStartTime);
  const speedRate = getVideoSpeed();
  const totalFrames = Math.max(1, Math.round((segDuration / speedRate) * fps));
  const totalAll    = totalFrames * exportedReps;
  const frameDurUs  = Math.round(1_000_000 / fps);
  const W = canvas.width, H = canvas.height;
  // H.264 requires even dimensions — round the canvas size down to even.
  const vW = W - (W % 2), vH = H - (H % 2);

  // Prefer H.264 (AVC) so the result is a native MP4 that plays anywhere,
  // including iPad Safari. Try a few level/constraint profiles and pick the
  // first one this browser's encoder supports.
  const avcCandidates = [
    'avc1.640028',  // High 4.2 (supports big resolutions)
    'avc1.64001f',  // High 3.1
    'avc1.4d401f',  // Main 3.1
    'avc1.42E01E',  // Baseline 3.0
    'avc1.42001f',  // Baseline 3.1
  ];
  let vCodec = null;
  for (const codec of avcCandidates) {
    const probe = { codec, width: vW, height: vH, bitrate: 20_000_000, framerate: fps };
    let s;
    try { s = await VideoEncoder.isConfigSupported(probe); } catch (_) { s = { supported: false }; }
    if (s && s.supported && s.config) { vCodec = codec; break; }
  }
  if (!vCodec) {
    resetExportState();
    setStatus('Export: H.264 encoding not supported in this browser — try a newer iOS/Chrome.');
    return;
  }
  const vCfg = { codec: vCodec, width: vW, height: vH, bitrate: 20_000_000, framerate: fps };

  const { Muxer, ArrayBufferTarget } = Mp4Muxer;
  const muxTarget = new ArrayBufferTarget();
  currentRepMultiplier = repStart + 1;
  const refBase = currentAudioBases().find(b => b.buffer) || null;
  const refAudio = (refBase && refBase.buffer) || null;
  let hasAudio = !!(refAudio && typeof AudioEncoder !== 'undefined');
  const encSr = 48000;
  if (hasAudio) {
    try {
      const audioSupport = await AudioEncoder.isConfigSupported({
        codec: 'opus', sampleRate: encSr,
        numberOfChannels: refAudio.numberOfChannels, bitrate: 128_000
      });
      hasAudio = !!(audioSupport && audioSupport.supported);
    } catch (_) { hasAudio = false; }
  }
  if (!hasAudio && refAudio) {
    console.warn('AudioEncoder could not encode opus — exporting without an audio track.');
    setStatus('Note: this browser can’t encode audio — the output will be silent.');
  }
  const muxer = new Muxer({
    target: muxTarget,
    video: { codec: 'avc', width: vW, height: vH, frameRate: fps },
    ...(hasAudio ? { audio: { codec: 'opus', sampleRate: encSr, numberOfChannels: refAudio.numberOfChannels } } : {}),
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset'
  });



  let encodeError = null;
  let encodedVideoCount = 0;
  const encodedVideoChunks = [];
  const encodedAudioChunks = [];
  const vEnc = new VideoEncoder({
    output: (chunk, meta) => { encodedVideoChunks.push({ chunk, metadata: meta }); encodedVideoCount++; },
    error: e => { encodeError = encodeError || e; }
  });
  vEnc.configure(vCfg);



  let gf = 0;
  let frameError = null;
  let oddCopy = null; // temp even-sized canvas for odd-dimension sources
  outer:
  for (let rep = repStart; rep < repetitions; rep++) {
    currentRepMultiplier = rep + 1;
    // Ping-pong: when "Reverse Video" is on, odd repetitions (1, 3, 5, 7…)
    // play the clip back-to-front so the export alternates (…, ›tail, back, ›)
    // and the whole concatenation bounces back and forth.
    const reverseRep = reverseVideo && (rep % 2 === 0); // rep is 0-indexed; odd 1-based = even index
    const reverseThisRep = reverseRep;
    for (let fi = 0; fi < totalFrames; fi++) {
      if (exportCancelled || exportSessionId !== mySession || encodeError) break outer;
      // Keep the encoder queue short so long exports don't build up a second
      // backlog in memory and the page remains responsive while frames encode.
      while (vEnc.encodeQueueSize > 3 && !exportCancelled && exportSessionId === mySession && !encodeError) {
        await new Promise(resolve => setTimeout(resolve, 8));
      }
      if (exportCancelled || exportSessionId !== mySession || encodeError) break outer;
      const sourceOffset = Math.min(segDuration, (fi / fps) * speedRate);
      const segmentTime = reverseThisRep
        ? Math.max(0, segDuration - Math.min(segDuration, sourceOffset + 1 / fps))
        : sourceOffset;
      const t = mainStartTime + segmentTime;
      try { await seekTo(t, mySession); }
      catch (error) { frameError = error; break outer; }
      try { await seekVideoSources(t); } catch (_) {}
      if (hasReverseDifferenceLayer()) {
        try { await seekReverseLayerFrame(t, mySession); }
        catch (error) { console.warn('Reverse layer seek failed:', error); }
      }
      renderFrame();
      try { gl.finish(); } catch (_) {}
      const tsUs = gf * frameDurUs;
      // Reads the WebGL canvas' pixels directly (never blank, unlike captureStream).
      // If the source has odd dimensions, copy to an even-sized 2D canvas so the
      // frame always matches the encoder's H.264 configuration.
      let srcForFrame = canvas;
      if (canvas.width !== vW || canvas.height !== vH) {
        if (!oddCopy) { oddCopy = document.createElement('canvas'); oddCopy.width = vW; oddCopy.height = vH; }
        oddCopy.getContext('2d').drawImage(canvas, 0, 0, vW, vH);
        srcForFrame = oddCopy;
      }
      const vf = new VideoFrame(srcForFrame, { timestamp: tsUs, duration: frameDurUs });
      vEnc.encode(vf, { keyFrame: fi === 0 || fi % fps === 0 });
      vf.close();
      gf++;
      if (gf === totalAll || gf % 6 === 0) {
        const pct = Math.round((gf / totalAll) * 100);
        document.getElementById('progress-fill').style.width = pct + '%';
        const repLabel = lastRepOnly ? `rep ${repetitions} (last only)` : `rep ${rep + 1}/${repetitions}`;
        setStatus(`Pro Export: ${repLabel} · frame ${fi + 1}/${totalFrames} · ${pct}% (cancel anytime)`);
      }
    }
  }

  if (exportCancelled || exportSessionId !== mySession) {
    vEnc.close();
    resetExportState(); setStatus('Pro Export cancelled.'); return;
  }
  if (frameError) {
    vEnc.close();
    resetExportState(); setStatus('Pro Export stopped before all frames were ready: ' + frameError.message); return;
  }
  if (gf !== totalAll) {
    vEnc.close();
    resetExportState(); setStatus('Pro Export incomplete: processed ' + gf + ' of ' + totalAll + ' frames.'); return;
  }
  if (encodeError) {
    vEnc.close();
    resetExportState(); setStatus('Pro Export encode error: ' + encodeError.message); return;
  }

  setStatus('Pro Export: finishing video frames…');
  await vEnc.flush();
  if (encodeError) {
    vEnc.close();
    resetExportState(); setStatus('Pro Export encode error: ' + encodeError.message); return;
  }

  setStatus('Pro Export: organizing rendered frames…');
  if (encodedVideoCount !== totalAll || encodedVideoChunks.length !== totalAll) {
    vEnc.close();
    resetExportState();
    setStatus('Pro Export frame count mismatch: ' + encodedVideoCount + ' of ' + totalAll + ' frames encoded.');
    return;
  }
  // VideoFrame timestamps were assigned sequentially during capture. Keep the
  // encoder's presentation order intact for the later muxing pass.
  encodedVideoChunks.sort((a, b) => a.chunk.timestamp - b.chunk.timestamp);

  if (hasAudio) {
    const sr            = encSr;
    const ch            = refAudio.numberOfChannels;
    // Snap the audio length to the EXACT video track duration so the two
    // tracks start and end together with zero drift. The video track spans
    // totalFrames * frameDurUs microseconds (frame timestamps are integer µs),
    // so the audio must hold exactly that many samples at the encoder rate.
    const samplesPerRep = Math.round(totalFrames * frameDurUs * sr / 1_000_000);
    const totalSamples  = samplesPerRep * exportedReps;
    const chanData = Array.from({ length: ch }, () => new Float32Array(totalSamples));

    for (let rep = repStart; rep < repetitions; rep++) {
      if (exportCancelled || exportSessionId !== mySession) break;
      const repOffset = (rep - repStart) * samplesPerRep;
      const mult      = rep + 1;

      currentRepMultiplier = mult;
      const bases = currentAudioBases().filter(b => b.buffer);
      if (!bases.length) continue;

      // Render each active base (main clip + any solo'd sources) and mix them
      // all together into this rep's output.
      let mixed = null;
      for (const base of bases) {
        let srcBuf = base.buffer;
        // A video source restarts its re-processed audio passes from 1 at the
        // export where it first appears (its exportNum); the main clip uses
        // the global mult. The same multiplier drives both the pitch passes
        // and the audio effects so they both duplicate once per export.
        const passCount = base.source ? sourceEffectMultiplier(base.source) : mult;
        if (pitchLayers.length > 0) {
          setStatus(`Pro Export: rendering audio — rep ${rep + 1}/${repetitions}…`);
          srcBuf = await getProcessedAudio(passCount, (p, total) =>
            setStatus(`Pro Export: re-saving audio — pass ${p}/${total} (rep ${rep + 1}/${repetitions})…`), base);
          if (exportCancelled || exportSessionId !== mySession) break;
        }
        if (reverseAudio && (mult % 2 === 1) && srcBuf) srcBuf = reverseBuffer(srcBuf, mainStartTime, segDuration);
        if (anyAudioEffectActive() || hasReverseDifferenceLayer()) {
          // Reapply each audio/video layer once per repetition pass.
          for (let p = 0; p < passCount; p++) {
            setStatus(`Pro Export: rendering audio effects — pass ${p + 1}/${passCount} (rep ${rep + 1}/${repetitions})…`);
            if (anyAudioEffectActive()) srcBuf = await renderAudioEffectsBuffer(srcBuf);
            if (hasReverseDifferenceLayer()) srcBuf = mixReversedDuplicateAudio(srcBuf, base.buffer);
            if (exportCancelled || exportSessionId !== mySession) break;
          }
        }
        if (!srcBuf) continue;
        const srcSr = srcBuf.sampleRate;
        for (let c = 0; c < ch; c++) {
          const src = srcBuf.getChannelData(Math.min(c, srcBuf.numberOfChannels - 1));
          const dst = mixed ? mixed[c] : chanData[c];
          for (let i = 0; i < samplesPerRep; i++) {
            const pos = Math.round(mainStartTime * srcSr + i * srcSr / sr * speedRate);
            dst[repOffset + i] += src[Math.min(src.length - 1, pos)];
          }
        }
        if (!mixed) mixed = chanData;
      }
    }

    if (exportCancelled || exportSessionId !== mySession) {
      vEnc.close(); resetExportState(); setStatus('Pro Export cancelled.'); return;
    }

    setStatus('Pro Export: encoding audio…');
    const CHUNK = 4096;
    const aEnc = new AudioEncoder({
      output: (chunk, meta) => { encodedAudioChunks.push({ chunk, metadata: meta }); },
      error: e => console.error('AudioEncoder:', e)
    });
    aEnc.configure({ codec: 'opus', sampleRate: sr, numberOfChannels: ch, bitrate: 128_000 });
    for (let off = 0; off < totalSamples; off += CHUNK) {
      const len = Math.min(CHUNK, totalSamples - off);
      const buf = new Float32Array(ch * len);
      for (let c = 0; c < ch; c++) buf.set(chanData[c].subarray(off, off + len), c * len);
      const ad = new AudioData({
        format: 'f32-planar', sampleRate: sr, numberOfChannels: ch,
        numberOfFrames: len, timestamp: Math.round(off * 1_000_000 / sr), data: buf.buffer
      });
      aEnc.encode(ad);
      ad.close();
    }
    await aEnc.flush();
  }

  if (exportCancelled || exportSessionId !== mySession) {
    vEnc.close(); resetExportState(); setStatus('Pro Export cancelled.'); return;
  }

  // Both tracks are fully rendered and timestamped before muxing starts.
  setStatus('Pro Export: combining video and audio…');
  try {
    for (const packet of encodedVideoChunks) {
      muxer.addVideoChunk(packet.chunk, packet.metadata);
      packet.chunk = null; packet.metadata = null;
    }
    encodedVideoChunks.length = 0;
    for (const packet of encodedAudioChunks) {
      muxer.addAudioChunk(packet.chunk, packet.metadata);
      packet.chunk = null; packet.metadata = null;
    }
    encodedAudioChunks.length = 0;
  } catch (error) {
    vEnc.close(); resetExportState(); setStatus('Could not combine rendered tracks: ' + error.message); return;
  }
  muxer.finalize();

  const blob = new Blob([muxTarget.buffer], { type: 'video/mp4' });
  lastExportMime = 'video/mp4';
  lastOutputBlob = blob;
  if (lastOutputBlobUrl) { URL.revokeObjectURL(lastOutputBlobUrl); lastOutputBlobUrl = null; }
  lastOutputBlobUrl = URL.createObjectURL(blob);

  const ov = document.getElementById('outputVideo');
  ov.src = lastOutputBlobUrl; ov.load();
  document.getElementById('output-strip').classList.add('visible');
  document.getElementById('progress-fill').style.width = '100%';
  updateMusicState();

  resetExportState();
  const proLabel = lastRepOnly
    ? `rep ${repetitions} only (effects ×${repetitions})`
    : `${repetitions} rep${repetitions !== 1 ? 's' : ''} concatenated`;
  setStatus(`Pro Export complete — ${gf} frames · ${proLabel} · output shown below.`);
  playTada();
}

function downloadOutput() {
  if (!lastOutputBlobUrl) return;
  const ext = lastExportMime.startsWith('video/mp4') ? 'mp4' : 'webm';
  const a = document.createElement('a');
  a.href = lastOutputBlobUrl; a.download = `processed_video.${ext}`;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
}

async function shareToCommunity() {
  if (!lastOutputBlob) { setStatus('No output video to share yet.'); return; }
  if (!window.communityShareBlob) { setStatus('Community is still loading. Try again in a moment.'); return; }
  try {
    setStatus('Sharing video with the community…');
    await window.communityShareBlob(lastOutputBlob, lastExportMime || 'video/mp4');
    setStatus('Video shared with the community!');
  } catch (e) {
    setStatus(`Share failed: ${e && e.message ? e.message : e}`);
  }
}

function closeOutputStrip() {
  document.getElementById('output-strip').classList.remove('visible');
  const v = document.getElementById('outputVideo');
  v.pause(); v.src = '';
  updateMusicState();
}

function setStatus(msg) { document.getElementById('status-text').textContent = msg; }

// =====================================================================
// AUDIO EFFECTS  (Wave Hammer ~ Vegas Pro compressor / Volume Maximizer,
//                 Vibrato pitch modulation, and their DSP)
// =====================================================================
let audioEffects = [];
let audioEffectCounter = 0;

function defaultWaveHammerParams() {
  return {
    compBypass: false, compThreshold: -20, compRatio: 4, compOutput: 0,
    compScan: 'peak', compAuto: false, compLonger: false, compSmooth: false,
    compAttack: 50, compRelease: 200, compSmart: 0,
    maxBypass: false, maxThreshold: -2, maxOutput: 0, maxLonger: false, maxRelease: 100
  };
}

function defaultVibratoParams() {
  return { gain: 0, semitones: 1, modFreq: 5, blendEdges: false, graph: null };
}

const VOCODER_CARRIERS = {
  saw: { label: 'Saw', kind: 'wave' },
  square: { label: 'Square', kind: 'wave' },
  triangle: { label: 'Triangle', kind: 'wave' },
  chorded: { label: 'Chorded', url: 'uploads/fordrums2theobjecthingy-chorded-sound-effect-319023.mp3' },
  clearer: { label: 'Clearer', url: 'uploads/fordrums2theobjecthingy-clearer-sound-effect-319904.mp3' },
  fmaj: { label: 'Fmaj Vocoder', url: 'uploads/fordrums2theobjecthingy-fmaj-vocoder-sound-effect-319278.mp3' },
  dmaj: { label: 'Dmaj Vocoder', url: 'uploads/Dmaj_Vocoder_Sound_Effect_MP3.mp3.mp4' },
  group: { label: 'Group', url: 'uploads/fordrums2theobjecthingy-group-sound-effect-326900.mp3' },
  fourmulator: { label: '4ormulator V1', url: 'uploads/fordrums2theobjecthingy-4ormulator-v1-sound-effect-319903.mp3' },
  powercitynight: { label: 'PowerCityNight', url: 'uploads/fordrums2theobjecthingy-powercitynight-sound-effect-317964.mp3' },
  videoup: { label: 'Videoup V7', url: 'uploads/Videoup_V7_Sound_Effect_For_2_Minutes_128k.mp3' },
  custom: { label: 'Upload custom carrier', kind: 'custom' }
};
const vocoderCarrierCache = new Map();

function defaultVocoderParams() {
  return { carrier: 'saw', bands: 16, gain: 0, normalize: false };
}

function defaultSecondVocoderParams() {
  return { bands: 32, carrierFreq: 110, mix: 100, volume: 100, pitch: 0, carrierType: 'saw' };
}

function defaultAudioChordParams() {
  return { chord: 'C4,A4,F5', bands: 32, waveform: 'saw', mix: 100, envelopeSpeed: 30 };
}

function defaultBitcrusherParams() {
  return { bits: 16, normFreq: 0.05, bufferSize: 256 };
}

function defaultCrazyDiamondParams() {
  return { semitones: 7, modFreq: 4.5, normalLevel: 70, wobbleLevel: 70, distortionLayers: [] };
}

const AUTOTUNE_NOTES = ['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'];
function defaultAutotuneParams() { return { strength: 80, notes: [0,2,4,5,7,9,11] }; }
function setAutotuneNote(id, note) {
  const fx = audioEffects.find(item => item.id === id && item.type === 'Autotune');
  if (!fx || isExporting) return;
  const notes = new Set(Array.isArray(fx.params.notes) ? fx.params.notes.map(Number) : []);
  if (notes.has(note)) { if (notes.size <= 1) return; notes.delete(note); } else notes.add(note);
  fx.params.notes = [...notes].sort((a,b) => a-b);
  invalidateProcessedAudio(); renderAudioEffectList();
  if (!video.paused && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}
function setAutotuneStrength(id, value) {
  const fx = audioEffects.find(item => item.id === id && item.type === 'Autotune');
  if (!fx || isExporting) return;
  fx.params.strength = Math.max(0, Math.min(100, Number(value) || 0));
  const output = document.getElementById(`autotune-strength-${id}`);
  if (output) output.textContent = `${Math.round(fx.params.strength)}%`;
  invalidateProcessedAudio();
  if (!video.paused && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}
function addCrazyDistortionLayer(id) {
  const fx = audioEffects.find(f => f.id === id && f.type === 'Crazy Diamond');
  if (!fx || isExporting) return;
  fx.params.distortionLayers ||= []; fx.params.distortionLayers.push({ level: 35, drive: 8 });
  invalidateProcessedAudio(); renderAudioEffectList();
  if (!video.paused && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}
function removeCrazyDistortionLayer(id, index) {
  const fx = audioEffects.find(f => f.id === id && f.type === 'Crazy Diamond');
  if (!fx) return;
  fx.params.distortionLayers.splice(index, 1); invalidateProcessedAudio(); renderAudioEffectList();
  if (!video.paused && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}
function setCrazyDistortionParam(id, index, key, value) {
  const fx = audioEffects.find(f => f.id === id && f.type === 'Crazy Diamond');
  if (!fx || isExporting) return;
  fx.params.distortionLayers[index][key] = Number(value); invalidateProcessedAudio();
  if (!video.paused && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}

function audioEffectDefaults(type) {
  if (type === 'Vibrato') return defaultVibratoParams();
  if (type === 'Vocoder') return defaultVocoderParams();
  if (type === 'Second Vocoder') return defaultSecondVocoderParams();
  if (type === 'Audio Chord') return defaultAudioChordParams();
  if (type === 'Bitcrusher') return defaultBitcrusherParams();
  if (type === 'Crazy Diamond') return defaultCrazyDiamondParams();
  if (type === 'Autotune') return defaultAutotuneParams();
  return defaultWaveHammerParams();
}

function anyAudioEffectActive() {
  return audioEffects.some(fx => {
    if (!fx) return false;
    if (fx.type === 'Vibrato') return true;
    if (fx.type === 'Vocoder' || fx.type === 'Second Vocoder' || fx.type === 'Audio Chord' || fx.type === 'Bitcrusher' || fx.type === 'Crazy Diamond' || fx.type === 'Autotune') return true;
    if (fx.type === 'Wave Hammer') return !(fx.params.compBypass && fx.params.maxBypass);
    return false;
  });
}

function addAudioEffectFromSelect() {
  if (isExporting) return;
  const sel = document.getElementById('audioEffectTypeSelect');
  addAudioEffect(sel ? sel.value : 'Wave Hammer');
}

function addAudioEffect(type) {
  const t = type || 'Wave Hammer';
  audioEffects.push({ id: ++audioEffectCounter, type: t, params: audioEffectDefaults(t) });
  invalidateProcessedAudio();
  updateSourceGain();
  stopPitchSources();
  if (!video.paused && !isExporting && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
  renderAudioEffectList();
}

function removeAudioEffect(id) {
  audioEffects = audioEffects.filter(f => f.id !== id);
  invalidateProcessedAudio();
  updateSourceGain();
  stopPitchSources();
  if (!video.paused && !isExporting && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
  renderAudioEffectList();
}

function setAudioEffectParam(id, key, val) {
  if (isExporting) return;
  const fx = audioEffects.find(f => f.id === id);
  if (!fx) return;
  const n = parseFloat(val);
  if (isNaN(n)) return;
  fx.params[key] = n;
  invalidateProcessedAudio();
  if (!video.paused && !isExporting && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}

function setVocoderCarrier(id, choice) {
  if (isExporting) return;
  const fx = audioEffects.find(f => f.id === id && f.type === 'Vocoder');
  if (!fx) return;
  fx.params.carrier = Object.hasOwn(VOCODER_CARRIERS, choice) ? choice : 'saw';
  fx.carrierBuffer = null;
  invalidateProcessedAudio();
  renderAudioEffectList();
  if (!video.paused && !isExporting && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}

async function setVocoderCarrierFile(id, file) {
  if (isExporting) return;
  const fx = audioEffects.find(f => f.id === id && f.type === 'Vocoder');
  if (!fx || !file) return;
  try {
    ensureAudioCtx();
    if (!audioCtx) throw new Error('Audio decoding is unavailable.');
    fx.carrierBuffer = await audioCtx.decodeAudioData(await file.arrayBuffer());
    fx.params.carrier = 'custom';
    fx.params.customCarrierName = file.name;
    invalidateProcessedAudio();
    renderAudioEffectList();
    if (!video.paused && !isExporting && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
  } catch (err) {
    setStatus(`Could not load carrier: ${err.message}`);
  }
}

function setAudioEffectBool(id, key, val) {
  if (isExporting) return;
  const fx = audioEffects.find(f => f.id === id);
  if (!fx) return;
  fx.params[key] = !!val;
  invalidateProcessedAudio();
  if (!video.paused && !isExporting && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}

function resetAudioGraph(id) {
  const fx = audioEffects.find(f => f.id === id);
  if (!fx) return;
  fx.params.graph = null;
  invalidateProcessedAudio();
  if (!video.paused && !isExporting && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
  drawAudioGraph(fx, document.getElementById(`ae-graph-${id}`));
}

const AE_GRAPH_N = 96;

function drawAudioGraph(fx, cv) {
  if (!cv) return;
  const ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height, pad = 6;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = '#40000a';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(pad, H / 2); ctx.lineTo(W - pad, H / 2);
  ctx.moveTo(W / 2, pad); ctx.lineTo(W / 2, H - pad);
  ctx.stroke();
  // sine reference
  ctx.strokeStyle = 'rgba(255,64,32,0.35)';
  ctx.setLineDash([3, 4]);
  ctx.beginPath();
  for (let i = 0; i <= AE_GRAPH_N; i++) {
    const x = pad + ((W - 2 * pad) * i) / AE_GRAPH_N;
    const v = Math.sin(2 * Math.PI * i / AE_GRAPH_N);
    const y = pad + (H - 2 * pad) * (1 - (v + 1) / 2);
    i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
  }
  ctx.stroke();
  ctx.setLineDash([]);
  // graph
  const g = graphSamples(fx, AE_GRAPH_N);
  ctx.strokeStyle = '#ffd0a0';
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (let i = 0; i < g.length; i++) {
    const x = pad + ((W - 2 * pad) * i) / (g.length - 1);
    const y = pad + (H - 2 * pad) * (1 - (g[i] + 1) / 2);
    i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
  }
  ctx.stroke();
}

function graphSamples(fx, G) {
  let g = fx.params.graph && fx.params.graph.length === G ? fx.params.graph.slice() : null;
  if (!g) {
    g = [];
    for (let i = 0; i < G; i++) g.push(Math.sin(2 * Math.PI * i / G));
  }
  if (fx.params.blendEdges) {
    const k2 = Math.max(1, Math.floor(G * 0.02));
    if (k2 > 0) {
      for (let i = 0; i < k2; i++) {
        const t = i / (k2 - 1 || 1);
        const a = g[i], b = g[(G - k2 + i) % G];
        const mid = (a + b) / 2;
        g[i] = a + (mid - a) * t;
        g[(G - k2 + i) % G] = b + (mid - b) * t;
      }
    }
  }
  return g;
}

function initAudioGraphArray(fx) {
  const arr = new Array(AE_GRAPH_N);
  for (let i = 0; i < AE_GRAPH_N; i++) arr[i] = Math.sin(2 * Math.PI * i / AE_GRAPH_N);
  return arr;
}

function aeGraphPointer(id, cv, clientX) {
  const fx = audioEffects.find(f => f.id === id);
  if (!fx || isExporting) return;
  const r = cv.getBoundingClientRect();
  const xv = (clientX - r.left) / r.width;
  const idx = Math.max(0, Math.min(AE_GRAPH_N - 1, Math.round(xv * (AE_GRAPH_N - 1))));
  if (!fx.params.graph || fx.params.graph.length !== AE_GRAPH_N || fx.params.graph.some(v => !isFinite(v))) {
    fx.params.graph = initAudioGraphArray(fx);
  }
  return idx;
}

function aeGraphSet(id, cv, clientX, clientY) {
  const fx = audioEffects.find(f => f.id === id);
  if (!fx || isExporting) return;
  const r = cv.getBoundingClientRect();
  const idx = aeGraphPointer(id, cv, clientX);
  if (idx === undefined) return;
  const yv = (clientY - r.top) / Math.max(1, r.height);
  const val = Math.max(-1, Math.min(1, 1 - 2 * yv));
  fx.params.graph[idx] = val;
  drawAudioGraph(fx, cv);
  invalidateProcessedAudio();
  if (!video.paused && !isExporting && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}

function renderAudioEffectList() {
  const box = document.getElementById('audio-effects-list');
  if (!box) return;
  box.innerHTML = '';
  audioEffects.forEach((fx, idx) => {
    const div = document.createElement('div');
    div.className = 'ae-item';
    div.innerHTML = fx.type === 'Wave Hammer' ? renderWaveHammerBody(fx, idx)
      : fx.type === 'Vocoder' ? renderVocoderBody(fx, idx)
      : fx.type === 'Second Vocoder' ? renderSecondVocoderBody(fx, idx)
      : fx.type === 'Audio Chord' ? renderAudioChordBody(fx, idx)
      : fx.type === 'Bitcrusher' ? renderBitcrusherBody(fx, idx)
      : fx.type === 'Crazy Diamond' ? renderCrazyDiamondBody(fx, idx)
      : fx.type === 'Autotune' ? renderAutotuneBody(fx, idx)
      : renderVibratoBody(fx, idx);
    const header = div.querySelector('.ae-header');
    if (header) {
      const copy = document.createElement('button');
      copy.type = 'button'; copy.className = 'effect-copy-json'; copy.textContent = 'Copy Code';
      copy.title = 'Copy this effect implementation as JSON';
      copy.addEventListener('click', () => copyEffectCode('audio', fx.id));
      header.insertBefore(copy, header.querySelector('.ae-del'));
    }
    box.appendChild(div);
  });
  audioEffects.forEach(fx => {
    if (fx.type === 'Vibrato') drawAudioGraph(fx, document.getElementById(`ae-graph-${fx.id}`));
  });
}

function aeRow(label, ctrl) {
  return `<div class="ae-row"><span class="ae-label">${label}</span>${ctrl}</div>`;
}

function renderWaveHammerBody(fx, idx) {
  const id = fx.id, p = fx.params;
  const compi = (key, step, min, max) => `<input class="ae-input" type="number" value="${p[key]}" step="${step}" min="${min}" max="${max}" onchange="setAudioEffectParam(${id},'${key}',this.value)">`;
  const chk = (key) => `<label class="ae-toggle"><input type="checkbox" ${p[key] ? 'checked' : ''} onchange="setAudioEffectBool(${id},'${key}',this.checked)"><span>Bypass</span></label>`;
  const scanSel = `<select class="ae-select" onchange="setAudioEffectParam(${id},'compScan',(this.value==='rms'?1:0));renderAudioEffectList()">
      <option value="peak" ${p.compScan !== 'rms' ? 'selected' : ''}>Peak</option>
      <option value="rms" ${p.compScan === 'rms' ? 'selected' : ''}>RMS</option>
    </select>`;
  const toggle = (key, label) => `<label class="ae-toggle"><input type="checkbox" ${p[key] ? 'checked' : ''} onchange="setAudioEffectBool(${id},'${key}',this.checked)"><span>${label}</span></label>`;
  return `
    <div class="ae-header">
      <span class="ae-title">Wave Hammer ${idx + 1}</span>
      <button class="ae-del" onclick="removeAudioEffect(${id})">✕</button>
    </div>
    <div class="ae-module">
      <div class="ae-module-label">COMPRESSOR</div>
      <div class="ae-row">${chk('compBypass')}</div>
      ${aeRow('Threshold (dB)', compi('compThreshold', 1, -60, 0))}
      ${aeRow('Ratio (:1)', compi('compRatio', 1, 1, 100))}
      ${aeRow('Output Gain (dB)', compi('compOutput', 1, -30, 30))}
      ${aeRow('Scan Mode', scanSel)}
      <div class="ae-row">
        ${toggle('compAuto', 'Auto Gain Compensate')}
        ${toggle('compLonger', 'Longer Look-ahead')}
        ${toggle('compSmooth', 'Smooth Saturation')}
      </div>
      ${aeRow('Attack (ms)', compi('compAttack', 1, 2, 500))}
      ${aeRow('Release (ms)', compi('compRelease', 1, 0, 1000))}
      ${aeRow('Smart Release (ms)', compi('compSmart', 1, 0, 100))}
    </div>
    <div class="ae-module">
      <div class="ae-module-label">VOLUME MAXIMIZER</div>
      <div class="ae-row">${chk('maxBypass')}</div>
      ${aeRow('Threshold (dB)', compi('maxThreshold', 1, -60, 0))}
      ${aeRow('Output Gain (dB)', compi('maxOutput', 1, -30, 30))}
      <div class="ae-row">${toggle('maxLonger', 'Longer Look-ahead')}</div>
      ${aeRow('Release (ms)', compi('maxRelease', 1, 0, 1000))}
    </div>`;
}

function renderVibratoBody(fx, idx) {
  const id = fx.id, p = fx.params;
  const num = (key, step, min, max, cls) => `<input class="ae-input ${cls || ''}" type="number" value="${p[key]}" step="${step}" min="${min}" max="${max}" onchange="setAudioEffectParam(${id},'${key}',this.value)">`;
  return `
    <div class="ae-header">
      <span class="ae-title">Vibrato ${idx + 1}</span>
      <button class="ae-del" onclick="removeAudioEffect(${id})">✕</button>
    </div>
    <div class="ae-module">
      <div class="ae-module-label">VIBRATO</div>
      ${aeRow('Output Gain (dB)', num('gain', 1, -90, 24))}
      ${aeRow('Semitones', num('semitones', 1, -24, 24))}
      ${aeRow('Modulation Freq (Hz)', num('modFreq', 0.1, 0.001, 1000, 'ae-input-sm'))}
      <div class="ae-row">
        <label class="ae-toggle"><input type="checkbox" ${p.blendEdges ? 'checked' : ''} onchange="setAudioEffectBool(${id},'blendEdges',this.checked)"><span>Blend Graph Edges</span></label>
        <button class="effect-type-btn" onclick="resetAudioGraph(${id})">Reset Graph</button>
      </div>
      <canvas id="ae-graph-${id}" class="ae-graph" width="320" height="100"
        onpointerdown="aeGraphSet(${id},this,event.clientX,event.clientY)"
        onpointermove="if(event.buttons>0)aeGraphSet(${id},this,event.clientX,event.clientY)"
        onpointerup="aeGraphSet(${id},this,event.clientX,event.clientY)"></canvas>
    </div>`;
}

function renderCrazyDiamondBody(fx, idx) {
  const id = fx.id, p = fx.params;
  const input = (key, step, min, max) => `<input class="ae-input" type="number" value="${p[key]}" step="${step}" min="${min}" max="${max}" onchange="setAudioEffectParam(${id},'${key}',this.value)">`;
  return `
    <div class="ae-header"><span class="ae-title">Crazy Diamond ${idx + 1}</span><button class="ae-del" onclick="removeAudioEffect(${id})">✕</button></div>
    <div class="ae-module">
      <div class="ae-module-label">TWO-TRACK PITCH DISTORTION</div>
      ${aeRow('Normal track (%)', input('normalLevel', 1, 0, 200))}
      ${aeRow('Wobbly track (%)', input('wobbleLevel', 1, 0, 200))}
      ${aeRow('Pitch wobble (semitones)', input('semitones', 1, 0, 24))}
      ${aeRow('Wobble speed (Hz)', input('modFreq', 0.1, 0.1, 30))}
      <div class="ae-row"><button class="effect-type-btn" onclick="addCrazyDistortionLayer(${id})">+ Add distortion layer</button></div>
      ${(p.distortionLayers || []).map((layer, i) => `<div class="ae-row crazy-dist-row"><strong>Distortion ${i + 1}</strong><label>Level % <input class="ae-input" type="number" min="0" max="200" value="${layer.level}" onchange="setCrazyDistortionParam(${id},${i},'level',this.value)"></label><label>Drive <input class="ae-input" type="number" min="1" max="40" step="0.5" value="${layer.drive}" onchange="setCrazyDistortionParam(${id},${i},'drive',this.value)"></label><button class="ae-del" onclick="removeCrazyDistortionLayer(${id},${i})">✕</button></div>`).join('')}
    </div>`;
}

function renderAutotuneBody(fx, idx) {
  const id = fx.id, p = fx.params;
  const selected = new Set(Array.isArray(p.notes) ? p.notes.map(Number) : defaultAutotuneParams().notes);
  const keys = AUTOTUNE_NOTES.map((note, n) => `<button type="button" class="autotune-note ${selected.has(n) ? 'is-selected' : ''}" aria-pressed="${selected.has(n)}" onclick="setAutotuneNote(${id},${n})">${note}</button>`).join('');
  const strength = Math.max(0, Math.min(100, Number(p.strength ?? 80)));
  return `<div class="ae-header"><span class="ae-title">Autotune ${idx + 1}</span><button class="ae-del" onclick="removeAudioEffect(${id})">✕</button></div>
    <div class="ae-module autotune-module"><div class="ae-module-label">KEY NOTES</div>
      <div class="autotune-keys">${keys}</div>
      <label class="autotune-strength">Strength <input type="range" min="0" max="100" value="${strength}" oninput="setAutotuneStrength(${id},this.value)"><output id="autotune-strength-${id}">${Math.round(strength)}%</output></label>
    </div>`;
}

function renderSecondVocoderBody(fx, idx) {
  const id = fx.id, p = fx.params;
  const shapes = ['saw', 'square', 'sine', 'custom'];
  const labels = { saw: 'Saw', square: 'Square', sine: 'Sine', custom: 'Uploaded carrier' };
  const options = shapes.map(shape => '<option value="' + shape + '" ' + ((p.carrierType || 'saw') === shape ? 'selected' : '') + '>' + labels[shape] + '</option>').join('');
  const fileName = String(p.customCarrierName || (fx.carrierBuffer ? 'Carrier loaded' : 'No carrier uploaded')).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  return '<div class="ae-header"><span class="ae-title">Second Vocoder ' + (idx + 1) + '</span><button class="ae-del" onclick="removeAudioEffect(' + id + ')">✕</button></div>' +
    '<div class="ae-module"><div class="ae-module-label">32-BAND VOCODER</div>' +
    aeRow('Carrier', '<select class="ae-select" onchange="setSecondVocoderCarrier(' + id + ',this.value)">' + options + '</select>') +
    '<div class="ae-row"><input id="second-vocoder-carrier-' + id + '" class="ae-file-input" type="file" accept="audio/*,.mp3,.wav,.m4a" onchange="setSecondVocoderCarrierFile(' + id + ',this.files[0])"><label class="effect-type-btn" for="second-vocoder-carrier-' + id + '">Upload MP3 carrier</label><span class="ae-file-name">' + fileName + '</span></div>' +
    aeRow('Bands', '<input class="ae-input" type="number" value="' + p.bands + '" min="1" max="64" step="1" onchange="setAudioEffectParam(' + id + ',&quot;bands&quot;,this.value)">') +
    aeRow('Carrier Frequency (Hz)', '<input class="ae-input" type="number" value="' + p.carrierFreq + '" min="20" max="1000" step="1" onchange="setAudioEffectParam(' + id + ',&quot;carrierFreq&quot;,this.value)">') +
    '<label class="ae-row second-vocoder-mix"><span class="ae-label">Mix</span><input type="range" min="0" max="100" value="' + p.mix + '" oninput="setSecondVocoderMix(' + id + ',this.value)"><output id="second-vocoder-mix-' + id + '">' + Math.round(p.mix) + '%</output></label>' +
    '<label class="ae-row second-vocoder-mix"><span class="ae-label">Volume</span><input type="range" min="0" max="500" value="' + (p.volume ?? 100) + '" oninput="setSecondVocoderVolume(' + id + ',this.value)"><output id="second-vocoder-volume-' + id + '">' + Math.round(p.volume ?? 100) + '%</output></label>' +
    '<label class="ae-row second-vocoder-mix"><span class="ae-label">Pitch</span><input type="range" min="-24" max="24" step="1" value="' + (p.pitch ?? 0) + '" oninput="setSecondVocoderPitch(' + id + ',this.value)"><output id="second-vocoder-pitch-' + id + '">' + (Number(p.pitch ?? 0) > 0 ? '+' : '') + Math.round(p.pitch ?? 0) + ' st</output></label></div>';
}

function setSecondVocoderCarrier(id, shape) {
  const fx = audioEffects.find(item => item.id === id && item.type === 'Second Vocoder');
  if (!fx || isExporting) return;
  fx.params.carrierType = ['saw', 'square', 'sine', 'custom'].includes(shape) ? shape : 'saw';
  if (shape === 'custom' && !fx.carrierBuffer) setStatus('Upload an audio file to use a custom carrier.');
  invalidateProcessedAudio();
  if (!video.paused && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}

async function setSecondVocoderCarrierFile(id, file) {
  const fx = audioEffects.find(item => item.id === id && item.type === 'Second Vocoder');
  if (!fx || !file || isExporting) return;
  try {
    ensureAudioCtx();
    if (!audioCtx) throw new Error('Audio decoding is unavailable.');
    fx.carrierBuffer = await audioCtx.decodeAudioData(await file.arrayBuffer());
    fx.params.carrierType = 'custom';
    fx.params.customCarrierName = file.name;
    invalidateProcessedAudio();
    renderAudioEffectList();
    if (!video.paused && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
  } catch (error) {
    setStatus('Could not load carrier: ' + error.message);
  }
}

function setSecondVocoderPitch(id, value) {
  const fx = audioEffects.find(item => item.id === id && item.type === 'Second Vocoder');
  if (!fx || isExporting) return;
  fx.params.pitch = Math.max(-24, Math.min(24, Number(value) || 0));
  const output = document.getElementById('second-vocoder-pitch-' + id);
  if (output) output.textContent = (fx.params.pitch > 0 ? '+' : '') + Math.round(fx.params.pitch) + ' st';
  invalidateProcessedAudio();
  if (!video.paused && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}

function setSecondVocoderVolume(id, value) {
  const fx = audioEffects.find(item => item.id === id && item.type === 'Second Vocoder');
  if (!fx || isExporting) return;
  fx.params.volume = Math.max(0, Math.min(500, Number(value) || 0));
  const output = document.getElementById('second-vocoder-volume-' + id);
  if (output) output.textContent = Math.round(fx.params.volume) + '%';
  invalidateProcessedAudio();
  if (!video.paused && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}

function setSecondVocoderMix(id, value) {
  const fx = audioEffects.find(item => item.id === id && item.type === 'Second Vocoder');
  if (!fx || isExporting) return;
  fx.params.mix = Math.max(0, Math.min(100, Number(value) || 0));
  const output = document.getElementById('second-vocoder-mix-' + id);
  if (output) output.textContent = Math.round(fx.params.mix) + '%';
  invalidateProcessedAudio();
  if (!video.paused && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}

function renderAudioChordBody(fx, idx) {
  const id = fx.id, p = fx.params;
  const chord = String(p.chord || '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const waves = ['saw', 'square', 'triangle', 'sine'];
  const waveOptions = waves.map(wave => '<option value="' + wave + '" ' + ((p.waveform || 'saw') === wave ? 'selected' : '') + '>' + wave[0].toUpperCase() + wave.slice(1) + '</option>').join('');
  return '<div class="ae-header"><span class="ae-title">Audio Chord ' + (idx + 1) + '</span><button class="ae-del" onclick="removeAudioEffect(' + id + ')">✕</button></div>' +
    '<div class="ae-module"><div class="ae-module-label">CHORD VOCODER</div>' +
    aeRow('Chord notes', '<input class="ae-input" type="text" maxlength="100" value="' + chord + '" placeholder="C4,A4,F5" aria-label="Chord notes" onchange="setAudioChordNotes(' + id + ',this.value)">') +
    aeRow('Waveform', '<select class="ae-select" onchange="setAudioChordWaveform(' + id + ',this.value)">' + waveOptions + '</select>') +
    aeRow('Bands', '<input class="ae-input" type="number" min="1" max="64" step="1" value="' + (p.bands ?? 32) + '" onchange="setAudioEffectParam(' + id + ',&quot;bands&quot;,this.value)">') +
    aeRow('Envelope speed (Hz)', '<input class="ae-input" type="number" min="5" max="200" step="1" value="' + (p.envelopeSpeed ?? 30) + '" onchange="setAudioEffectParam(' + id + ',&quot;envelopeSpeed&quot;,this.value)">') +
    '<label class="ae-row second-vocoder-mix"><span class="ae-label">Mix</span><input type="range" min="0" max="100" value="' + (p.mix ?? 100) + '" oninput="setAudioChordMix(' + id + ',this.value)"><output id="audio-chord-mix-' + id + '">' + Math.round(p.mix ?? 100) + '%</output></label></div>';
}

function setAudioChordWaveform(id, waveform) {
  const fx = audioEffects.find(item => item.id === id && item.type === 'Audio Chord');
  if (!fx || isExporting) return;
  fx.params.waveform = ['saw', 'square', 'triangle', 'sine'].includes(waveform) ? waveform : 'saw';
  invalidateProcessedAudio();
  if (!video.paused && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}

function setAudioChordMix(id, value) {
  const fx = audioEffects.find(item => item.id === id && item.type === 'Audio Chord');
  if (!fx || isExporting) return;
  fx.params.mix = Math.max(0, Math.min(100, Number(value) || 0));
  const output = document.getElementById('audio-chord-mix-' + id);
  if (output) output.textContent = Math.round(fx.params.mix) + '%';
  invalidateProcessedAudio();
  if (!video.paused && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}

function setAudioChordNotes(id, value) {
  const fx = audioEffects.find(item => item.id === id && item.type === 'Audio Chord');
  if (!fx || isExporting) return;
  fx.params.chord = String(value || '').trim();
  invalidateProcessedAudio();
  if (!parseAudioChordNotes(fx.params.chord).length) setStatus('Enter notes such as C4,A4,C5.');
  if (!video.paused && isPitchActive()) startPitchSources(video.currentTime, currentRepMultiplier);
}

function renderBitcrusherBody(fx, idx) {
  const id = fx.id, p = fx.params;
  const sizes = [256, 512, 1024, 2048, 4096, 8192, 16384];
  const bufferOptions = sizes.map(size => `<option value="${size}" ${Number(p.bufferSize) === size ? 'selected' : ''}>${size}</option>`).join('');
  return `
    <div class="ae-header"><span class="ae-title">Bitcrusher ${idx + 1}</span><button class="ae-del" onclick="removeAudioEffect(${id})">✕</button></div>
    <div class="ae-module">
      <div class="ae-module-label">BITCRUSHER</div>
      ${aeRow('Bits', `<input class="ae-input" type="number" value="${p.bits}" step="1" min="1" max="16" onchange="setAudioEffectParam(${id},'bits',this.value)">`)}
      ${aeRow('Norm Freq', `<input class="ae-input" type="number" value="${p.normFreq}" step="0.01" min="0" max="1" onchange="setAudioEffectParam(${id},'normFreq',this.value)">`)}
      ${aeRow('Buffer Size', `<select class="ae-select" onchange="setAudioEffectParam(${id},'bufferSize',this.value)">${bufferOptions}</select>`)}
    </div>`;
}

function renderVocoderBody(fx, idx) {
  const id = fx.id, p = fx.params;
  const carrierName = String(p.customCarrierName || 'Custom carrier loaded')
    .replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const carrierOptions = Object.entries(VOCODER_CARRIERS).map(([key, carrier]) =>
    `<option value="${key}" ${p.carrier === key ? 'selected' : ''}>${carrier.label}</option>`
  ).join('');
  const customSelected = p.carrier === 'custom';
  const carrierFileRow = customSelected ? `
    <div class="ae-row">
      <input id="vocoder-carrier-${id}" class="ae-file-input" type="file" accept="audio/*,.mp3,.wav,.m4a,.mp4"
        onchange="setVocoderCarrierFile(${id},this.files[0])">
      <label class="effect-type-btn" for="vocoder-carrier-${id}">Choose carrier audio</label>
      <span class="ae-file-name">${fx.carrierBuffer ? carrierName : 'No custom carrier loaded'}</span>
    </div>` : '';
  return `
    <div class="ae-header">
      <span class="ae-title">Vocoder ${idx + 1}</span>
      <button class="ae-del" onclick="removeAudioEffect(${id})">✕</button>
    </div>
    <div class="ae-module">
      <div class="ae-module-label">VOCODER</div>
      ${aeRow('Carrier', `<select class="ae-select ae-carrier-select" onchange="setVocoderCarrier(${id},this.value)">${carrierOptions}</select>`)}
      ${carrierFileRow}
      ${aeRow('Amount of Bands', `<input class="ae-input" type="number" value="${p.bands}" step="1" min="1" max="64" onchange="setAudioEffectParam(${id},'bands',this.value)">`)}
      ${aeRow('Output Gain (dB)', `<input class="ae-input" type="number" value="${p.gain}" step="1" min="-60" max="24" onchange="setAudioEffectParam(${id},'gain',this.value)">`)}
      <div class="ae-row"><label class="ae-toggle"><input type="checkbox" ${p.normalize ? 'checked' : ''} onchange="setAudioEffectBool(${id},'normalize',this.checked)"><span>Normalize audio</span></label></div>
    </div>`;
}

// ---- DSP ----

function applyCrazyDiamond(buf, p) {
  const wobble = applyVibrato(buf, { gain: 0, semitones: p.semitones ?? 7, modFreq: p.modFreq ?? 4.5, blendEdges: false, graph: null });
  const out = audioCtx.createBuffer(buf.numberOfChannels, buf.length, buf.sampleRate);
  const normalGain = Math.max(0, Number(p.normalLevel ?? 70)) / 100;
  const wobbleGain = Math.max(0, Number(p.wobbleLevel ?? 70)) / 100;
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const dry = buf.getChannelData(c), wet = wobble.getChannelData(c), dst = out.getChannelData(c);
    for (let i = 0; i < buf.length; i++) {
      const mixed = dry[i] * normalGain + wet[i] * wobbleGain;
      let shaped = Math.tanh(mixed);
      for (const layer of (p.distortionLayers || [])) {
        const level = Math.max(0, Number(layer.level) || 0) / 100;
        const drive = Math.max(1, Number(layer.drive) || 1);
        shaped += Math.tanh(dry[i] * drive) * level * 0.45;
      }
      dst[i] = Math.tanh(shaped);
    }
  }
  return out;
}

function applyBitcrusher(buf, params) {
  const out = audioCtx.createBuffer(buf.numberOfChannels, buf.length, buf.sampleRate);
  const bits = Math.max(1, Math.min(16, Math.round(Number(params.bits) || 16)));
  const levels = Math.pow(2, bits - 1);
  const normFreq = Math.max(0.001, Math.min(1, Number(params.normFreq) || 0.05));
  const sampleStep = Math.max(1, Math.round(1 / normFreq));
  const blockSize = Math.max(256, Number(params.bufferSize) || 256);
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    const src = buf.getChannelData(ch), dst = out.getChannelData(ch);
    let held = 0;
    for (let block = 0; block < src.length; block += blockSize) {
      let nextSample = block;
      for (let i = block; i < Math.min(src.length, block + blockSize); i++) {
        if (i >= nextSample) {
          held = Math.round(src[i] * levels) / levels;
          nextSample = i + sampleStep;
        }
        dst[i] = held;
      }
    }
  }
  return out;
}

function detectAutotunePitch(buffer, center, frameSize) {
  const sr = buffer.sampleRate, half = Math.floor(frameSize / 2);
  const stride = 2, count = Math.floor(frameSize / stride);
  const minLag = Math.max(2, Math.floor(sr / 1000 / stride));
  const maxLag = Math.min(Math.floor(sr / 70 / stride), count - 2);
  let energy = 0;
  for (let i = 0; i < count; i++) {
    const index = center - half + i * stride;
    let sample = 0;
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const data = buffer.getChannelData(c);
      if (index >= 0 && index < data.length) sample += data[index] / buffer.numberOfChannels;
    }
    energy += sample * sample;
  }
  if (energy / count < 0.000015) return 0;
  let bestLag = 0, best = 0;
  const minSample = center - half;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let corr = 0, aEnergy = 0, bEnergy = 0;
    for (let i = 0; i < count - lag; i++) {
      const ia = minSample + i * stride, ib = minSample + (i + lag) * stride;
      let a = 0, b = 0;
      for (let c = 0; c < buffer.numberOfChannels; c++) {
        const data = buffer.getChannelData(c);
        if (ia >= 0 && ia < data.length) a += data[ia] / buffer.numberOfChannels;
        if (ib >= 0 && ib < data.length) b += data[ib] / buffer.numberOfChannels;
      }
      corr += a*b; aEnergy += a*a; bEnergy += b*b;
    }
    const score = corr / Math.sqrt(aEnergy * bEnergy + 1e-12);
    if (score > best) { best = score; bestLag = lag; }
  }
  if (best < 0.55 || !bestLag) return 0;
  return sr / (bestLag * stride);
}

function applyAutotune(buf, params = {}) {
  const notes = [...new Set((Array.isArray(params.notes) ? params.notes : defaultAutotuneParams().notes).map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < 12))];
  const strength = Math.max(0, Math.min(100, Number(params.strength ?? 80))) / 100;
  if (!strength || !notes.length) return buf;
  const frameSize = 2048, half = frameSize / 2, hop = 512, sr = buf.sampleRate;
  const out = audioCtx.createBuffer(buf.numberOfChannels, buf.length, sr);
  const weights = new Float32Array(buf.length);
  for (let center = 0; center < buf.length + half; center += hop) {
    const detected = detectAutotunePitch(buf, center, frameSize);
    let ratio = 1;
    if (detected) {
      const midi = 69 + 12 * Math.log2(detected / 440);
      let target = midi, distance = Infinity;
      for (let octave = Math.floor(midi / 12) - 1; octave <= Math.floor(midi / 12) + 1; octave++) {
        for (const pc of notes) { const candidate = octave * 12 + pc; const d = Math.abs(candidate - midi); if (d < distance) { distance = d; target = candidate; } }
      }
      ratio = Math.pow(2, ((target - midi) * strength) / 12);
      ratio = Math.max(0.5, Math.min(2, ratio));
    }
    for (let j = 0; j < frameSize; j++) {
      const destination = center - half + j;
      if (destination < 0 || destination >= buf.length) continue;
      const window = 0.5 - 0.5 * Math.cos(2 * Math.PI * j / (frameSize - 1));
      const sourcePos = center + (j - half) / ratio;
      const i0 = Math.floor(sourcePos), frac = sourcePos - i0;
      for (let c = 0; c < buf.numberOfChannels; c++) {
        const src = buf.getChannelData(c);
        const a = i0 >= 0 && i0 < src.length ? src[i0] : 0;
        const b = i0 + 1 >= 0 && i0 + 1 < src.length ? src[i0 + 1] : 0;
        out.getChannelData(c)[destination] += (a + (b - a) * frac) * window;
      }
      weights[destination] += window;
    }
  }
  for (let i = 0; i < buf.length; i++) {
    const divisor = weights[i] || 1;
    for (let c = 0; c < buf.numberOfChannels; c++) out.getChannelData(c)[i] /= divisor;
  }
  return out;
}

async function applyAudioEffects(buf) {
  if (!audioEffects.length || !buf) return buf;
  const cache = audioFxBufferCache;
  const cached = cache.get(buf);
  if (cached) return await cached;
  const processing = (async () => {
    let out = buf;
    for (const fx of audioEffects) {
      if (fx.type === 'Wave Hammer') out = applyWaveHammer(out, fx.params);
      else if (fx.type === 'Vibrato') out = applyVibrato(out, fx.params);
      else if (fx.type === 'Vocoder') out = await applyVocoder(out, fx);
      else if (fx.type === 'Second Vocoder') out = applySecondVocoder(out, fx);
      else if (fx.type === 'Audio Chord') out = applyAudioChord(out, fx.params);
      else if (fx.type === 'Bitcrusher') out = applyBitcrusher(out, fx.params);
      else if (fx.type === 'Crazy Diamond') out = applyCrazyDiamond(out, fx.params);
      else if (fx.type === 'Autotune') out = applyAutotune(out, fx.params);
    }
    return out;
  })();
  cache.set(buf, processing);
  try {
    const out = await processing;
    cache.set(buf, out);
    return out;
  } catch (error) {
    cache.delete(buf);
    throw error;
  }
}

async function getVocoderCarrier(fx) {
  const choice = fx.params.carrier;
  const carrier = VOCODER_CARRIERS[choice] || VOCODER_CARRIERS.saw;
  if (carrier.kind === 'wave') return null;
  if (carrier.kind === 'custom') return fx.carrierBuffer || null;
  if (fx.carrierBuffer) return fx.carrierBuffer;
  if (vocoderCarrierCache.has(choice)) {
    fx.carrierBuffer = await vocoderCarrierCache.get(choice);
    return fx.carrierBuffer;
  }
  ensureAudioCtx();
  if (!audioCtx) return null;
  const loading = fetch(carrier.url)
    .then(response => {
      if (!response.ok) throw new Error(`Could not load ${carrier.label} carrier (${response.status}).`);
      return response.arrayBuffer();
    })
    .then(bytes => audioCtx.decodeAudioData(bytes.slice(0)))
    .catch(error => {
      vocoderCarrierCache.delete(choice);
      throw error;
    });
  vocoderCarrierCache.set(choice, loading);
  fx.carrierBuffer = await loading;
  return fx.carrierBuffer;
}

function makeVocoderBandpass(center, q, sampleRate) {
  const w0 = 2 * Math.PI * center / sampleRate;
  const cos = Math.cos(w0), alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: alpha / a0, b1: 0, b2: -alpha / a0,
    a1: -2 * cos / a0, a2: (1 - alpha) / a0
  };
}

function filterVocoderBand(data, coeffs) {
  const out = new Float32Array(data.length);
  let z1 = 0, z2 = 0;
  for (let i = 0; i < data.length; i++) {
    const x = data[i];
    const y = coeffs.b0 * x + z1;
    z1 = coeffs.b1 * x - coeffs.a1 * y + z2;
    z2 = coeffs.b2 * x - coeffs.a2 * y;
    out[i] = y;
  }
  return out;
}

function makeSynthCarrier(length, sampleRate, shape) {
  const out = new Float32Array(length);
  const baseHz = 110;
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    const phase = (baseHz * t) % 1;
    if (shape === 'square') out[i] = Math.sin(2 * Math.PI * phase) >= 0 ? 0.65 : -0.65;
    else if (shape === 'triangle') out[i] = (2 / Math.PI) * Math.asin(Math.sin(2 * Math.PI * phase)) * 0.85;
    else out[i] = (2 * (phase - Math.floor(phase + 0.5))) * 0.65;
  }
  return out;
}

function resampleCarrierChannel(carrierBuffer, channel, length, sampleRate, pitchRatio = 1) {
  const src = carrierBuffer.getChannelData(channel % carrierBuffer.numberOfChannels);
  const out = new Float32Array(length);
  const ratio = carrierBuffer.sampleRate / sampleRate * pitchRatio;
  for (let i = 0; i < length; i++) {
    const pos = (i * ratio) % src.length;
    const i0 = Math.floor(pos), i1 = (i0 + 1) % src.length;
    const frac = pos - i0;
    out[i] = src[i0] * (1 - frac) + src[i1] * frac;
  }
  return out;
}

async function applyVocoder(buf, fx) {
  const p = fx.params || defaultVocoderParams();
  const choice = Object.hasOwn(VOCODER_CARRIERS, p.carrier) ? p.carrier : 'saw';
  const carrierSpec = VOCODER_CARRIERS[choice];
  let carrierBuffer = null;
  try {
    carrierBuffer = await getVocoderCarrier(fx);
  } catch (error) {
    console.warn('Vocoder carrier could not be decoded:', error);
    setStatus(error.message || 'Vocoder carrier could not be decoded.');
    return buf;
  }
  if (carrierSpec.kind !== 'wave' && !carrierBuffer) {
    setStatus(choice === 'custom' ? 'Choose an audio file for the custom vocoder carrier.' : `${carrierSpec.label} carrier is unavailable.`);
    return buf;
  }

  const sr = buf.sampleRate;
  const ch = buf.numberOfChannels;
  const length = buf.length;
  const bands = Math.max(1, Math.min(64, Math.round(Number(p.bands) || 16)));
  const gain = Math.pow(10, Math.max(-60, Math.min(24, Number(p.gain) || 0)) / 20);
  const out = audioCtx.createBuffer(ch, length, sr);
  const nyquist = sr * 0.5;
  const lowHz = Math.min(80, nyquist * 0.08);
  const highHz = Math.max(lowHz * 1.5, Math.min(12000, nyquist * 0.88));
  const logRange = Math.log(highHz / lowHz);
  const attack = Math.exp(-1 / (sr * 0.008));
  const release = Math.exp(-1 / (sr * 0.045));
  let inputPeak = 0;
  if (p.normalize) {
    for (let c = 0; c < ch; c++) {
      const source = buf.getChannelData(c);
      for (let i = 0; i < length; i++) inputPeak = Math.max(inputPeak, Math.abs(source[i]));
    }
  }
  const inputScale = inputPeak > 0 ? 0.98 / inputPeak : 1;

  for (let c = 0; c < ch; c++) {
    const source = buf.getChannelData(c);
    const input = p.normalize && inputPeak > 0 ? Float32Array.from(source, sample => sample * inputScale) : source;
    const carrier = carrierSpec.kind === 'wave'
      ? makeSynthCarrier(length, sr, choice)
      : resampleCarrierChannel(carrierBuffer, c, length, sr);
    const destination = out.getChannelData(c);
    for (let band = 0; band < bands; band++) {
      const center = lowHz * Math.exp(logRange * (band + 0.5) / bands);
      const coeffs = makeVocoderBandpass(center, 1.15, sr);
      const modBand = filterVocoderBand(input, coeffs);
      const carrierBand = filterVocoderBand(carrier, coeffs);
      let envelope = 0;
      for (let i = 0; i < length; i++) {
        const level = Math.abs(modBand[i]);
        const coef = level > envelope ? attack : release;
        envelope = level + (envelope - level) * coef;
        destination[i] += envelope * carrierBand[i];
      }
    }
    const level = gain * (4 / Math.sqrt(bands));
    for (let i = 0; i < length; i++) {
      destination[i] = Math.tanh(destination[i] * level);
    }
  }
  if (p.normalize) {
    let peak = 0;
    for (let c = 0; c < ch; c++) {
      const data = out.getChannelData(c);
      for (let i = 0; i < length; i++) peak = Math.max(peak, Math.abs(data[i]));
    }
    if (peak > 0) {
      const normalizeGain = 0.98 / peak;
      for (let c = 0; c < ch; c++) {
        const data = out.getChannelData(c);
        for (let i = 0; i < length; i++) data[i] *= normalizeGain;
      }
    }
  }
  return out;
}

function applySecondVocoder(buf, fx = {}) {
  const params = fx.params || {};
  const sr = buf.sampleRate, channels = buf.numberOfChannels, length = buf.length;
  const bands = Math.max(1, Math.min(64, Math.round(Number(params.bands) || 32)));
  const pitch = Math.max(-24, Math.min(24, Number(params.pitch) || 0));
  const pitchRatio = Math.pow(2, pitch / 12);
  const carrierFreq = Math.max(20, Math.min(1000, (Number(params.carrierFreq) || 110) * pitchRatio));
  const mix = Math.max(0, Math.min(1, Number(params.mix ?? 100) / 100));
  const volume = Math.max(0, Math.min(500, Number(params.volume ?? 100))) / 100;
  const shape = ['saw', 'square', 'sine'].includes(params.carrierType) ? params.carrierType : 'saw';
  const customCarrier = params.carrierType === 'custom' ? fx.carrierBuffer : null;
  const nyquist = sr * 0.5;
  const low = Math.min(100, nyquist * 0.2);
  const high = Math.max(low * 1.01, Math.min(8000, sr * 0.45));
  const logRange = Math.log(high / low);
  let inputPeak = 0;
  for (let c = 0; c < channels; c++) {
    const data = buf.getChannelData(c);
    for (let i = 0; i < length; i++) inputPeak = Math.max(inputPeak, Math.abs(data[i]));
  }
  const inputScale = inputPeak > 1e-9 ? 1 / inputPeak : 1;
  const out = audioCtx.createBuffer(channels, length, sr);
  const smoothCoef = Math.exp(-2 * Math.PI * 30 / sr);

  for (let c = 0; c < channels; c++) {
    const src = buf.getChannelData(c), dst = out.getChannelData(c);
    const vocal = Float32Array.from(src, sample => sample * inputScale);
    const carrier = customCarrier
      ? resampleCarrierChannel(customCarrier, c, length, sr, pitchRatio)
      : new Float32Array(length);
    if (!customCarrier) {
      let phase = 0;
      const phaseStep = carrierFreq / sr;
      for (let i = 0; i < length; i++) {
        carrier[i] = shape === 'square'
          ? (Math.sin(2 * Math.PI * phase) >= 0 ? 1 : -1)
          : shape === 'sine' ? Math.sin(2 * Math.PI * phase) : 2 * phase - 1;
        phase += phaseStep;
        if (phase >= 1) phase -= 1;
      }
    }
    const wet = new Float32Array(length);
    for (let band = 0; band < bands; band++) {
      const lowEdge = low * Math.exp(logRange * band / bands);
      const highEdge = low * Math.exp(logRange * (band + 1) / bands);
      const center = Math.sqrt(lowEdge * highEdge);
      const q = Math.max(0.5, center / Math.max(1, highEdge - lowEdge));
      const coeffs = makeVocoderBandpass(center, q, sr);
      const vocalBand = filterVocoderBand(vocal, coeffs);
      const carrierBand = filterVocoderBand(carrier, coeffs);
      let envelope = 0;
      for (let i = 0; i < length; i++) {
        const level = Math.abs(vocalBand[i]);
        envelope = level * (1 - smoothCoef) + envelope * smoothCoef;
        wet[i] += carrierBand[i] * envelope;
      }
    }
    dst.set(wet);
  }

  let wetPeak = 0;
  for (let c = 0; c < channels; c++) {
    const data = out.getChannelData(c);
    for (let i = 0; i < length; i++) wetPeak = Math.max(wetPeak, Math.abs(data[i]));
  }
  const wetScale = wetPeak > 1e-9 ? 1 / wetPeak : 1;
  let finalPeak = 0;
  for (let c = 0; c < channels; c++) {
    const dst = out.getChannelData(c), src = buf.getChannelData(c);
    for (let i = 0; i < length; i++) {
      dst[i] = dst[i] * wetScale * mix + src[i] * inputScale * (1 - mix);
      finalPeak = Math.max(finalPeak, Math.abs(dst[i]));
    }
  }
  if (finalPeak > 1e-9) {
    const scale = 1 / finalPeak;
    for (let c = 0; c < channels; c++) {
      const data = out.getChannelData(c);
      for (let i = 0; i < length; i++) data[i] *= scale;
    }
  }
  if (volume !== 1) {
    for (let c = 0; c < channels; c++) {
      const data = out.getChannelData(c);
      for (let i = 0; i < length; i++) data[i] *= volume;
    }
  }
  return out;
}

function parseAudioChordNotes(value) {
  const pitchClasses = { C: 0, 'C#': 1, DB: 1, D: 2, 'D#': 3, EB: 3, E: 4, F: 5, 'F#': 6, GB: 6, G: 7, 'G#': 8, AB: 8, A: 9, 'A#': 10, BB: 10, B: 11 };
  const notes = [];
  for (const part of String(value || '').split(',')) {
    const match = part.trim().match(/^([A-Ga-g])([#b]?)(-?\d+)$/);
    if (!match) continue;
    const name = (match[1].toUpperCase() + match[2].toUpperCase());
    const octave = Number(match[3]);
    if (octave < -1 || octave > 9 || !Object.hasOwn(pitchClasses, name)) continue;
    const midi = (octave + 1) * 12 + pitchClasses[name];
    if (!notes.includes(midi)) notes.push(midi);
  }
  return notes;
}

function makeVocoderLowpass(cutoff, sampleRate) {
  const w0 = 2 * Math.PI * cutoff / sampleRate;
  const cos = Math.cos(w0), sin = Math.sin(w0), q = Math.SQRT1_2;
  const alpha = sin / (2 * q), a0 = 1 + alpha;
  return {
    b0: ((1 - cos) * 0.5) / a0, b1: (1 - cos) / a0, b2: ((1 - cos) * 0.5) / a0,
    a1: (-2 * cos) / a0, a2: (1 - alpha) / a0
  };
}

function makeChordCarrier(notes, length, sampleRate, waveform) {
  const carrier = new Float32Array(length);
  const frequencies = notes.map(midi => 440 * Math.pow(2, (midi - 69) / 12));
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    let sum = 0;
    for (const freq of frequencies) {
      const phase = (freq * t) % 1;
      if (waveform === 'saw') sum += 2 * phase - 1;
      else if (waveform === 'square') sum += Math.sin(2 * Math.PI * phase) >= 0 ? 1 : -1;
      else if (waveform === 'triangle') sum += 2 * Math.abs(2 * phase - 1) - 1;
      else sum += Math.sin(2 * Math.PI * phase);
    }
    carrier[i] = sum / frequencies.length;
  }
  return carrier;
}

function applyAudioChord(buf, params = {}) {
  const notes = parseAudioChordNotes(params.chord);
  if (!notes.length) return buf;
  const sr = buf.sampleRate, length = buf.length, channels = buf.numberOfChannels;
  const bands = Math.max(1, Math.min(64, Math.round(Number(params.bands) || 32)));
  const mix = Math.max(0, Math.min(1, Number(params.mix ?? 100) / 100));
  const smoothHz = Math.max(5, Math.min(sr * 0.4, Number(params.envelopeSpeed) || 30));
  const waveform = ['saw', 'square', 'triangle', 'sine'].includes(params.waveform) ? params.waveform : 'saw';
  const low = Math.min(100, sr * 0.2);
  const high = Math.max(low * 1.01, Math.min(8000, sr * 0.45));
  const logRange = Math.log(high / low);
  const carrier = makeChordCarrier(notes, length, sr, waveform);
  const smoothCoeffs = makeVocoderLowpass(smoothHz, sr);
  const out = audioCtx.createBuffer(channels, length, sr);

  for (let c = 0; c < channels; c++) {
    const vocal = buf.getChannelData(c), destination = out.getChannelData(c);
    for (let band = 0; band < bands; band++) {
      const lowEdge = low * Math.exp(logRange * band / bands);
      const highEdge = low * Math.exp(logRange * (band + 1) / bands);
      const center = Math.sqrt(lowEdge * highEdge);
      const q = Math.max(0.5, center / Math.max(1, highEdge - lowEdge));
      const bandCoeffs = makeVocoderBandpass(center, q, sr);
      const vocalBand = filterVocoderBand(vocal, bandCoeffs);
      const carrierBand = filterVocoderBand(carrier, bandCoeffs);
      const absoluteBand = Float32Array.from(vocalBand, sample => Math.abs(sample));
      const envelope = filterVocoderBand(absoluteBand, smoothCoeffs);
      for (let i = 0; i < length; i++) destination[i] += carrierBand[i] * envelope[i];
    }
  }

  let wetPeak = 0;
  for (let c = 0; c < channels; c++) {
    const data = out.getChannelData(c);
    for (let i = 0; i < length; i++) wetPeak = Math.max(wetPeak, Math.abs(data[i]));
  }
  if (wetPeak > 1e-9) {
    const wetScale = 1 / wetPeak;
    for (let c = 0; c < channels; c++) {
      const data = out.getChannelData(c);
      for (let i = 0; i < length; i++) data[i] *= wetScale;
    }
  }

  let finalPeak = 0;
  for (let c = 0; c < channels; c++) {
    const dry = buf.getChannelData(c), data = out.getChannelData(c);
    for (let i = 0; i < length; i++) {
      data[i] = data[i] * mix + dry[i] * (1 - mix);
      finalPeak = Math.max(finalPeak, Math.abs(data[i]));
    }
  }
  if (finalPeak > 1e-9) {
    const scale = 1 / finalPeak;
    for (let c = 0; c < channels; c++) {
      const data = out.getChannelData(c);
      for (let i = 0; i < length; i++) data[i] *= scale;
    }
  }
  return out;
}

function waveHammerChannel(data, p, sr) {
  const out = new Float32Array(data.length);
  const compBypass = !!p.compBypass, maxBypass = !!p.maxBypass;
  if (compBypass && maxBypass) { out.set(data); return out; }

  const compThreshLin = Math.pow(10, (p.compThreshold ?? -20) / 20);
  const ratio = Math.max(1, p.compRatio ?? 4);
  const attackMs  = Math.max(0.5, p.compAttack ?? 50);
  const releaseMs = Math.max(1, p.compRelease ?? 200);
  const smartMs   = Math.max(0, p.compSmart ?? 0);
  const attackCoef  = 1 - Math.exp(-1 / (sr * attackMs / 1000));
  const releaseCoef = 1 - Math.exp(-1 / (sr * releaseMs / 1000));
  const relCoef = Math.max(releaseCoef, 0.0001);
  const smartCoef = smartMs > 0 ? 1 - Math.exp(-1 / (sr * smartMs / 1000)) : 0;

  let compOutGain = Math.pow(10, (p.compOutput ?? 0) / 20);
  if (p.compAuto) compOutGain *= Math.pow(10, -(p.compThreshold ?? -20) * (1 - 1 / ratio) / 20);

  const lookahead = ((p.compLonger || p.maxLonger) ? 0.010 : 0.002);
  const laSamples = Math.max(0, Math.min(data.length, Math.round(sr * lookahead)));

  const maxThreshLin = Math.pow(10, (p.maxThreshold ?? -2) / 20);
  const maxReleaseMs = Math.max(1, p.maxRelease ?? 100);
  const maxRelCoef = 1 - Math.exp(-1 / (sr * maxReleaseMs / 1000));
  const maxOutGain = Math.pow(10, (p.maxOutput ?? 0) / 20);

  const rmsWin = Math.max(1, Math.round(sr * 0.015));
  const rmsBuf = new Float32Array(rmsWin);
  let rmsAcc = 0, rmsIdx = 0;

  let env = 0, curGain = 1;
  let maxEnv = 0, curMaxGain = 1;

  for (let i = 0; i < data.length; i++) {
    const x = data[i];
    let level = Math.abs(x);
    if (p.compScan === 'rms') {
      rmsAcc -= rmsBuf[rmsIdx];
      rmsBuf[rmsIdx] = x * x;
      rmsAcc += x * x;
      rmsIdx = (rmsIdx + 1) % rmsWin;
      level = Math.sqrt(rmsAcc / rmsWin);
    }
    if (level > env) env += (level - env) * attackCoef;
    else env += (level - env) * relCoef;

    let g = 1;
    if (!compBypass && env > compThreshLin) {
      const overDb = 20 * Math.log10(env / compThreshLin);
      const redDb = Math.max(0, overDb) * (1 - 1 / ratio);
      g = 1 / Math.pow(10, redDb / 20);
    }
    if (g < curGain) curGain += (g - curGain) * attackCoef;
    else {
      const coef = (!compBypass && smartMs > 0 && (env - level) > 0.03) ? smartCoef : relCoef;
      curGain += (g - curGain) * Math.max(coef, relCoef * 0.001);
    }

    const inIdx = i >= laSamples ? data[i - laSamples] : x;
    let y = inIdx;
    if (!compBypass) {
      y *= curGain;
      if (p.compSmooth) y = Math.tanh(y * 1.35) / 1.35;
      y *= compOutGain;
    }

    if (!maxBypass) {
      let m = Math.abs(y);
      let maxG = 1;
      if (m > maxThreshLin) maxG = maxThreshLin / Math.max(m, 1e-9);
      if (maxG < curMaxGain) curMaxGain = maxG;
      else curMaxGain += (maxG - curMaxGain) * maxRelCoef;
      y *= curMaxGain * maxOutGain;
    }

    out[i] = y;
  }
  return out;
}

function applyWaveHammer(buf, p) {
  const ch = buf.numberOfChannels;
  const out = audioCtx.createBuffer(ch, buf.length, buf.sampleRate);
  for (let c = 0; c < ch; c++) out.getChannelData(c).set(waveHammerChannel(buf.getChannelData(c), p, buf.sampleRate));
  return out;
}

function vibratoShapeValue(fx, phi) {
  const g = graphSamples(fx, AE_GRAPH_N);
  const x = phi * g.length;
  const i0 = Math.floor(x) % g.length;
  const f = x - Math.floor(x);
  return g[i0] * (1 - f) + g[(i0 + 1) % g.length] * f;
}

function applyVibrato(buf, p) {
  const sr = buf.sampleRate;
  const ch = buf.numberOfChannels;
  const fxProxy = { params: { ...p } };
  const gainLin = Math.pow(10, Math.min(24, (p.gain ?? 0)) / 20);
  if (gainLin <= 0) {
    const silent = audioCtx.createBuffer(ch, buf.length, sr);
    return silent;
  }
  const depth = Math.max(0, Math.min(24, Math.abs(Number(p.semitones) || 0)));
  const lfoHz = Math.max(0.001, Number(p.modFreq) || 5);
  const D0 = Math.round(sr * 0.006) + 64;
  const ringLen = Math.max(D0 * 2 + 1024, Math.round(sr * 0.06));
  const ring = new Float32Array(ringLen);
  let wp = 0;
  let delayAcc = 0;
  let leak = 0.0001;
  let phi = 0;
  const phStep = lfoHz / sr;
  const out = audioCtx.createBuffer(ch, buf.length, sr);

  for (let c = 0; c < ch; c++) {
    const src = buf.getChannelData(c);
    const dst = out.getChannelData(c);
    wp = 0; delayAcc = 0; phi = 0;
    const fill0 = src.length ? src[0] : 0;
    ring.fill(fill0);
    for (let i = 0; i < buf.length; i++) {
      ring[wp] = src[i];
      wp = (wp + 1) % ringLen;
      const shape = vibratoShapeValue(fxProxy, phi);
      const semi = depth * shape;
      const ratio = Math.pow(2, semi / 12);
      delayAcc += (1 - ratio);
      delayAcc -= delayAcc * leak;
      let delay = D0 + delayAcc;
      delay = Math.max(2, Math.min(ringLen - 4, delay));
      let rp = (wp - delay) % ringLen;
      if (rp < 0) rp += ringLen;
      const i1 = Math.floor(rp);
      const i2 = (i1 + 1) % ringLen;
      const frac = rp - i1;
      const s = ring[i1] + (ring[i2] - ring[i1]) * frac;
      dst[i] = s * gainLin;
      phi += phStep;
      if (phi >= 1) phi -= 1;
    }
  }
  return out;
}

// Render audio effects (async, async-friendly) for offline/export use.
async function renderAudioEffectsBuffer(buf) {
  if (!anyAudioEffectActive() || !buf) return buf;
  return await new Promise((res, rej) => setTimeout(() => {
    applyAudioEffects(buf).then(res, rej);
  }, 0));
}

// =====================================================================
// BACKGROUND MUSIC + UI SOUNDS
// =====================================================================
const bgmAudio   = new Audio(encodeURI('Roblox 3008 OST - Friday Theme.mp3'));
const clickSfx   = new Audio(encodeURI('mouse-click-290204.mp3'));
const tadaSfx    = new Audio(encodeURI('tada.wav'));
bgmAudio.loop    = true;
bgmAudio.volume  = 0.55;
bgmAudio.preload = 'auto';

const themeSelect = document.getElementById('themeSelect');
let activeTheme = 'october';
try {
  const savedTheme = localStorage.getItem('ihtx-theme');
  if (savedTheme === 'bliss' || savedTheme === 'october') activeTheme = savedTheme;
} catch (_) {}
document.body.dataset.theme = activeTheme;
if (themeSelect) themeSelect.value = activeTheme;
if (activeTheme === 'bliss') bgmAudio.src = 'assets/windows-xp-theme.mp3';
if (themeSelect) themeSelect.addEventListener('change', () => {
  activeTheme = themeSelect.value === 'bliss' ? 'bliss' : 'october';
  document.body.dataset.theme = activeTheme;
  try { localStorage.setItem('ihtx-theme', activeTheme); } catch (_) {}
  bgmAudio.pause();
  bgmAudio.src = activeTheme === 'bliss' ? 'assets/windows-xp-theme.mp3' : 'Roblox 3008 OST - Friday Theme.mp3';
  bgmAudio.load();
  // Changing themes is a deliberate user gesture; use it to start the selected soundtrack.
  unlockBgm();
  updateMusicState();
});
clickSfx.volume  = 0.6;  clickSfx.preload = 'auto';
tadaSfx.volume   = 0.85; tadaSfx.preload = 'auto';

let musicUserMuted  = false;
let bgmUnlocked     = false;

function musicBlocked() {
  return isExporting || document.getElementById('output-strip').classList.contains('visible');
}

function setMusicBtn() {
  const btn = document.getElementById('musicBtn');
  if (!btn) return;
  btn.textContent = musicUserMuted ? 'Music: ✕' : 'Music: ♪';
  btn.disabled = musicBlocked();
}

function updateMusicState() {
  const blocked = musicBlocked();
  setMusicBtn();
  if (blocked) {
    bgmAudio.pause();
  } else {
    bgmAudio.muted = musicUserMuted;
    if (!musicUserMuted && bgmUnlocked && bgmAudio.paused) bgmAudio.play().catch(() => {});
  }
}

function unlockBgm() {
  if (bgmUnlocked) return;
  bgmUnlocked = true;
  if (!musicBlocked() && !musicUserMuted && bgmAudio.paused) bgmAudio.play().catch(() => {});
}

function toggleMusic() {
  musicUserMuted = !musicUserMuted;
  updateMusicState();
}

document.addEventListener('click', () => {
  if (clickSfx.paused) { try { clickSfx.currentTime = 0; } catch (_) {} clickSfx.play().catch(() => {}); }
  unlockBgm();
}, { capture: true });

function playTada() {
  try { tadaSfx.currentTime = 0; } catch (_) {}
  tadaSfx.play().catch(() => {});
}

const introScreen = document.getElementById('introScreen');
document.getElementById('makeIhtxBtn').addEventListener('click', () => {
  introScreen.classList.add('is-hidden');
  introScreen.setAttribute('aria-hidden', 'true');
});
document.getElementById('seeCommunityBtn').addEventListener('click', () => {
  introScreen.classList.add('is-hidden');
  introScreen.setAttribute('aria-hidden', 'true');
  document.getElementById('communityOpenBtn').click();
});
if (gl) {
  initWebGL();
  fetch('uploads/youtube-effect-lut.cube')
    .then(response => { if (!response.ok) throw new Error('Could not load bundled luminosity LUT'); return response.text(); })
    .then(text => { const lut = parseCubeLUT(text); invertLuminosityTexture = createLutTexture(lut.size, lut.data); })
    .catch(error => console.warn('Invert Luminosity LUT unavailable:', error));
}

