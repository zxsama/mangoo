import type { PoolableBitmap } from "./previewBitmapPool";
import type { PreviewRenderFilter } from "./previewRenderSettings";

export type GpuResampleFilter = Exclude<PreviewRenderFilter, "bilinear" | "nearest">;

const KERNEL_LANCZOS3 = 0;
const KERNEL_MANGA_DOWN = 1;
const KERNEL_MANGA_UP = 2;

const VERTEX_SHADER_SOURCE = `#version 300 es
precision highp float;
out vec2 v_uv;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  gl_Position = vec4(pos, 0.0, 1.0);
  v_uv = (pos + 1.0) * 0.5;
}
`;

// Separable 1D resampler supporting Lanczos3 and linear-light adaptive manga
// kernels (Nyquist-scaled Mitchell downscale for halftone anti-moire;
// linear-light Lanczos2 upscale for crisp ink lines).
const RESAMPLE_FRAGMENT_SOURCE = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform ivec2 u_srcSize;
uniform ivec2 u_dstSize;
uniform int u_axis;       // 0 = horizontal, 1 = vertical
uniform int u_kernel;     // 0 = lanczos3, 1 = manga down, 2 = manga up
uniform int u_decodeSrgb; // 1 = convert input sRGB -> linear
uniform int u_encodeSrgb; // 1 = convert output linear -> sRGB
uniform int u_flipY;      // 1 = flip vertical sampling when targeting screen canvas
in vec2 v_uv;
out vec4 outColor;

const float PI = 3.14159265358979323846;

vec3 srgbToLinear(vec3 c) {
  vec3 low = c / 12.92;
  vec3 high = pow((c + 0.055) / 1.055, vec3(2.4));
  return mix(low, high, step(vec3(0.04045), c));
}

vec3 linearToSrgb(vec3 c) {
  vec3 clamped = clamp(c, 0.0, 1.0);
  vec3 low = clamped * 12.92;
  vec3 high = 1.055 * pow(clamped, vec3(1.0 / 2.4)) - 0.055;
  return mix(low, high, step(vec3(0.0031308), clamped));
}

float cubicWeight(float x, float B, float C) {
  x = abs(x);
  if (x < 1.0) {
    return ((12.0 - 9.0 * B - 6.0 * C) * x * x * x +
            (-18.0 + 12.0 * B + 6.0 * C) * x * x +
            (6.0 - 2.0 * B)) / 6.0;
  }
  if (x < 2.0) {
    return ((-B - 6.0 * C) * x * x * x +
            (6.0 * B + 30.0 * C) * x * x +
            (-12.0 * B - 48.0 * C) * x +
            (8.0 * B + 24.0 * C)) / 6.0;
  }
  return 0.0;
}

float sinc(float x) {
  float px = PI * x;
  return abs(x) < 1e-5 ? 1.0 : sin(px) / px;
}

float lanczosWeight(float x, float a) {
  x = abs(x);
  if (x >= a) return 0.0;
  return sinc(x) * sinc(x / a);
}

float evalKernel(float x, int kernel) {
  if (kernel == 0) {
    return lanczosWeight(x, 3.0);
  }
  if (kernel == 1) {
    return cubicWeight(x, 1.0 / 3.0, 1.0 / 3.0);
  }
  return lanczosWeight(x, 2.0);
}

float kernelBaseRadius(int kernel) {
  return kernel == 0 ? 3.0 : 2.0;
}

void main() {
  int srcDim = u_axis == 0 ? u_srcSize.x : u_srcSize.y;
  int dstDim = u_axis == 0 ? u_dstSize.x : u_dstSize.y;
  float uvY = u_flipY == 1 ? (1.0 - v_uv.y) : v_uv.y;
  float coord = (u_axis == 0 ? v_uv.x : uvY) * float(srcDim) - 0.5;
  int fixedCoord = u_axis == 0
    ? clamp(int(floor(uvY * float(u_srcSize.y))), 0, u_srcSize.y - 1)
    : clamp(int(floor(v_uv.x * float(u_srcSize.x))), 0, u_srcSize.x - 1);

  float ratio = float(srcDim) / max(1.0, float(dstDim));
  float supportScale = ratio > 1.0 ? min(ratio, 6.0) : 1.0;
  float baseRadius = kernelBaseRadius(u_kernel);
  float radius = baseRadius * supportScale;

  int minTap = max(0, int(floor(coord - radius)));
  int maxTap = min(srcDim - 1, int(ceil(coord + radius)));

  vec3 accumRgb = vec3(0.0);
  float accumA = 0.0;
  float weightSum = 0.0;

  for (int tap = minTap; tap <= maxTap; tap++) {
    float dist = (coord - float(tap)) / supportScale;
    float w = evalKernel(dist, u_kernel);
    if (w == 0.0) continue;
    ivec2 samplePos = u_axis == 0 ? ivec2(tap, fixedCoord) : ivec2(fixedCoord, tap);
    vec4 texel = texelFetch(u_tex, samplePos, 0);
    vec3 rgb = u_decodeSrgb == 1 ? srgbToLinear(texel.rgb) : texel.rgb;
    float a = texel.a;
    // Pass 1 premultiplies alpha when reading raw RGBA8; Pass 2 receives already
    // premultiplied RGBA16F/RGBA8 from Pass 1.
    if (u_axis == 0) {
      accumRgb += rgb * (a * w);
    } else {
      accumRgb += rgb * w;
    }
    accumA += a * w;
    weightSum += w;
  }

  float invWeight = abs(weightSum) > 1e-6 ? 1.0 / weightSum : 1.0;
  vec3 resultRgb = accumRgb * invWeight;
  float resultA = clamp(accumA * invWeight, 0.0, 1.0);

  if (u_axis == 1) {
    vec3 unpremul = resultA > 1e-5 ? resultRgb / resultA : vec3(0.0);
    vec3 encoded = u_encodeSrgb == 1 ? linearToSrgb(unpremul) : clamp(unpremul, 0.0, 1.0);
    outColor = vec4(encoded, resultA);
  } else {
    outColor = vec4(resultRgb, resultA);
  }
}
`;

// Lightweight Anime4K-inspired 3x3 edge-directed dark-line restoration pass
// applied only when upscaling in Manga mode. Strictly clamped to local [min, max]
// so ink lines and speech-bubble text crisp cleanly with zero ringing halos.
const MANGA_LINE_ENHANCE_FRAGMENT_SOURCE = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform ivec2 u_size;
uniform float u_strength;
in vec2 v_uv;
out vec4 outColor;

vec3 srgbToLinear(vec3 c) {
  vec3 low = c / 12.92;
  vec3 high = pow((c + 0.055) / 1.055, vec3(2.4));
  return mix(low, high, step(vec3(0.04045), c));
}

vec3 linearToSrgb(vec3 c) {
  vec3 clamped = clamp(c, 0.0, 1.0);
  vec3 low = clamped * 12.92;
  vec3 high = 1.055 * pow(clamped, vec3(1.0 / 2.4)) - 0.055;
  return mix(low, high, step(vec3(0.0031308), clamped));
}

float luma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

vec4 fetchClamped(ivec2 p) {
  return texelFetch(u_tex, clamp(p, ivec2(0), u_size - 1), 0);
}

void main() {
  vec2 uv = vec2(v_uv.x, 1.0 - v_uv.y);
  ivec2 p = clamp(ivec2(floor(uv * vec2(u_size))), ivec2(0), u_size - 1);
  vec4 c4 = fetchClamped(p);
  vec3 c  = srgbToLinear(c4.rgb);
  vec3 tl = srgbToLinear(fetchClamped(p + ivec2(-1, -1)).rgb);
  vec3 tc = srgbToLinear(fetchClamped(p + ivec2( 0, -1)).rgb);
  vec3 tr = srgbToLinear(fetchClamped(p + ivec2( 1, -1)).rgb);
  vec3 ml = srgbToLinear(fetchClamped(p + ivec2(-1,  0)).rgb);
  vec3 mr = srgbToLinear(fetchClamped(p + ivec2( 1,  0)).rgb);
  vec3 bl = srgbToLinear(fetchClamped(p + ivec2(-1,  1)).rgb);
  vec3 bc = srgbToLinear(fetchClamped(p + ivec2( 0,  1)).rgb);
  vec3 br = srgbToLinear(fetchClamped(p + ivec2( 1,  1)).rgb);

  float lC  = luma(c);
  float lTL = luma(tl), lTC = luma(tc), lTR = luma(tr);
  float lML = luma(ml),                 lMR = luma(mr);
  float lBL = luma(bl), lBC = luma(bc), lBR = luma(br);

  float gx = (lTR + 2.0 * lMR + lBR) - (lTL + 2.0 * lML + lBL);
  float gy = (lBL + 2.0 * lBC + lBR) - (lTL + 2.0 * lTC + lTR);
  float grad = sqrt(gx * gx + gy * gy);

  // Only engage on real line/text edges, leaving flat paper & gentle gradients untouched.
  float edgeMask = smoothstep(0.06, 0.34, grad);
  vec3 blur = (tc + bc + ml + mr) * 0.25;
  vec3 min3 = min(c, min(min(tc, bc), min(ml, mr)));
  vec3 max3 = max(c, max(max(tc, bc), max(ml, mr)));

  // Contrast-adaptive unsharp clamped strictly to [min3, max3] + subtle dark-ink pull.
  vec3 sharpened = clamp(c + (c - blur) * (0.48 * u_strength * edgeMask), min3, max3);
  float darkBias = smoothstep(0.55, 0.12, lC) * edgeMask * 0.18 * u_strength;
  vec3 finalLin = mix(sharpened, min3, darkBias);
  outColor = vec4(linearToSrgb(finalLin), c4.a);
}
`;

interface GlResamplerResources {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  maxTextureSize: number;
  supportsFloatFbo: boolean;
  resampleProgram: WebGLProgram;
  enhanceProgram: WebGLProgram;
  srcTex: WebGLTexture;
  midTex: WebGLTexture;
  outTex: WebGLTexture;
  midFbo: WebGLFramebuffer;
  outFbo: WebGLFramebuffer;
  midWidth: number;
  midHeight: number;
  outWidth: number;
  outHeight: number;
  uResample: {
    tex: WebGLUniformLocation | null;
    srcSize: WebGLUniformLocation | null;
    dstSize: WebGLUniformLocation | null;
    axis: WebGLUniformLocation | null;
    kernel: WebGLUniformLocation | null;
    decodeSrgb: WebGLUniformLocation | null;
    encodeSrgb: WebGLUniformLocation | null;
    flipY: WebGLUniformLocation | null;
  };
  uEnhance: {
    tex: WebGLUniformLocation | null;
    size: WebGLUniformLocation | null;
    strength: WebGLUniformLocation | null;
  };
}

let sharedResources: GlResamplerResources | null = null;
let webglUnavailable = false;

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function linkProgram(
  gl: WebGL2RenderingContext,
  vsSource: string,
  fsSource: string
): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSource);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSource);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

function createNearestTexture(gl: WebGL2RenderingContext): WebGLTexture | null {
  const tex = gl.createTexture();
  if (!tex) return null;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

function acquireResources(): GlResamplerResources | null {
  if (webglUnavailable || typeof document === "undefined") {
    return null;
  }
  if (sharedResources) {
    if (!sharedResources.gl.isContextLost()) {
      return sharedResources;
    }
    sharedResources = null;
  }

  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2", {
    alpha: true,
    antialias: false,
    depth: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: true,
    stencil: false
  });
  if (!gl) {
    webglUnavailable = true;
    return null;
  }

  const resampleProgram = linkProgram(gl, VERTEX_SHADER_SOURCE, RESAMPLE_FRAGMENT_SOURCE);
  const enhanceProgram = linkProgram(gl, VERTEX_SHADER_SOURCE, MANGA_LINE_ENHANCE_FRAGMENT_SOURCE);
  const srcTex = createNearestTexture(gl);
  const midTex = createNearestTexture(gl);
  const outTex = createNearestTexture(gl);
  const midFbo = gl.createFramebuffer();
  const outFbo = gl.createFramebuffer();

  if (!resampleProgram || !enhanceProgram || !srcTex || !midTex || !outTex || !midFbo || !outFbo) {
    webglUnavailable = true;
    return null;
  }

  const supportsFloatFbo = Boolean(gl.getExtension("EXT_color_buffer_float"));
  const maxTextureSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 4096;

  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
  gl.disable(gl.BLEND);
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.CULL_FACE);

  sharedResources = {
    canvas,
    gl,
    maxTextureSize,
    supportsFloatFbo,
    resampleProgram,
    enhanceProgram,
    srcTex,
    midTex,
    outTex,
    midFbo,
    outFbo,
    midWidth: 0,
    midHeight: 0,
    outWidth: 0,
    outHeight: 0,
    uResample: {
      tex: gl.getUniformLocation(resampleProgram, "u_tex"),
      srcSize: gl.getUniformLocation(resampleProgram, "u_srcSize"),
      dstSize: gl.getUniformLocation(resampleProgram, "u_dstSize"),
      axis: gl.getUniformLocation(resampleProgram, "u_axis"),
      kernel: gl.getUniformLocation(resampleProgram, "u_kernel"),
      decodeSrgb: gl.getUniformLocation(resampleProgram, "u_decodeSrgb"),
      encodeSrgb: gl.getUniformLocation(resampleProgram, "u_encodeSrgb"),
      flipY: gl.getUniformLocation(resampleProgram, "u_flipY")
    },
    uEnhance: {
      tex: gl.getUniformLocation(enhanceProgram, "u_tex"),
      size: gl.getUniformLocation(enhanceProgram, "u_size"),
      strength: gl.getUniformLocation(enhanceProgram, "u_strength")
    }
  };
  return sharedResources;
}

function ensureFramebufferTexture(
  gl: WebGL2RenderingContext,
  fbo: WebGLFramebuffer,
  tex: WebGLTexture,
  width: number,
  height: number,
  useFloat: boolean
): boolean {
  gl.bindTexture(gl.TEXTURE_2D, tex);
  if (useFloat) {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
  } else {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  return gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
}

/**
 * Resamples `bitmap` into `targetCanvas` using the selected WebGL2 kernel.
 * Returns `true` on success, or `false` so the caller can fall back cleanly to
 * Canvas2D `drawImage`.
 */
export function resampleBitmapToCanvas(
  bitmap: PoolableBitmap,
  targetCanvas: HTMLCanvasElement,
  targetWidth: number,
  targetHeight: number,
  filter: GpuResampleFilter
): boolean {
  const resources = acquireResources();
  if (!resources) {
    return false;
  }
  const { gl } = resources;
  const srcWidth = bitmap.width;
  const srcHeight = bitmap.height;
  if (
    srcWidth <= 0 ||
    srcHeight <= 0 ||
    targetWidth <= 0 ||
    targetHeight <= 0 ||
    srcWidth > resources.maxTextureSize ||
    srcHeight > resources.maxTextureSize ||
    targetWidth > resources.maxTextureSize ||
    targetHeight > resources.maxTextureSize
  ) {
    return false;
  }

  const scaleX = targetWidth / srcWidth;
  const scaleY = targetHeight / srcHeight;
  const isMangaUpscale = filter === "manga" && Math.max(scaleX, scaleY) > 1.02;
  const useLinearLight = filter === "manga" && resources.supportsFloatFbo;
  const useFloatMid = resources.supportsFloatFbo;

  const kernelId =
    filter === "lanczos3"
      ? KERNEL_LANCZOS3
      : isMangaUpscale
        ? KERNEL_MANGA_UP
        : KERNEL_MANGA_DOWN;

  if (resources.canvas.width !== targetWidth || resources.canvas.height !== targetHeight) {
    resources.canvas.width = targetWidth;
    resources.canvas.height = targetHeight;
  }

  // Upload decoded bitmap to source texture.
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, resources.srcTex);
  try {
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      bitmap as unknown as TexImageSource
    );
  } catch {
    return false;
  }

  if (resources.midWidth !== targetWidth || resources.midHeight !== srcHeight) {
    if (
      !ensureFramebufferTexture(
        gl,
        resources.midFbo,
        resources.midTex,
        targetWidth,
        srcHeight,
        useFloatMid
      )
    ) {
      return false;
    }
    resources.midWidth = targetWidth;
    resources.midHeight = srcHeight;
  }

  const needsEnhancePass = isMangaUpscale;
  if (needsEnhancePass && (resources.outWidth !== targetWidth || resources.outHeight !== targetHeight)) {
    if (
      !ensureFramebufferTexture(
        gl,
        resources.outFbo,
        resources.outTex,
        targetWidth,
        targetHeight,
        false
      )
    ) {
      return false;
    }
    resources.outWidth = targetWidth;
    resources.outHeight = targetHeight;
  }

  // Pass 1: Horizontal resample src (srcWidth x srcHeight) -> mid (targetWidth x srcHeight)
  gl.bindFramebuffer(gl.FRAMEBUFFER, resources.midFbo);
  gl.viewport(0, 0, targetWidth, srcHeight);
  gl.useProgram(resources.resampleProgram);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, resources.srcTex);
  gl.uniform1i(resources.uResample.tex, 0);
  gl.uniform2i(resources.uResample.srcSize, srcWidth, srcHeight);
  gl.uniform2i(resources.uResample.dstSize, targetWidth, srcHeight);
  gl.uniform1i(resources.uResample.axis, 0);
  gl.uniform1i(resources.uResample.kernel, kernelId);
  gl.uniform1i(resources.uResample.decodeSrgb, useLinearLight ? 1 : 0);
  gl.uniform1i(resources.uResample.encodeSrgb, 0);
  gl.uniform1i(resources.uResample.flipY, 0);
  gl.drawArrays(gl.TRIANGLES, 0, 3);

  // Pass 2: Vertical resample mid (targetWidth x srcHeight) -> outFbo or screen (targetWidth x targetHeight)
  gl.bindFramebuffer(gl.FRAMEBUFFER, needsEnhancePass ? resources.outFbo : null);
  gl.viewport(0, 0, targetWidth, targetHeight);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, resources.midTex);
  gl.uniform1i(resources.uResample.tex, 0);
  gl.uniform2i(resources.uResample.srcSize, targetWidth, srcHeight);
  gl.uniform2i(resources.uResample.dstSize, targetWidth, targetHeight);
  gl.uniform1i(resources.uResample.axis, 1);
  gl.uniform1i(resources.uResample.kernel, kernelId);
  gl.uniform1i(resources.uResample.decodeSrgb, 0);
  gl.uniform1i(resources.uResample.encodeSrgb, useLinearLight ? 1 : 0);
  gl.uniform1i(resources.uResample.flipY, needsEnhancePass ? 0 : 1);
  gl.drawArrays(gl.TRIANGLES, 0, 3);

  // Pass 3 (Manga upscale only): subtle edge-directed ink-line sharpening.
  if (needsEnhancePass) {
    const upscaleRatio = Math.max(scaleX, scaleY);
    const strength = Math.min(1.0, Math.max(0.25, (upscaleRatio - 1.0) * 0.9));
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, targetWidth, targetHeight);
    gl.useProgram(resources.enhanceProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, resources.outTex);
    gl.uniform1i(resources.uEnhance.tex, 0);
    gl.uniform2i(resources.uEnhance.size, targetWidth, targetHeight);
    gl.uniform1f(resources.uEnhance.strength, strength);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  if (targetCanvas.width !== targetWidth || targetCanvas.height !== targetHeight) {
    targetCanvas.width = targetWidth;
    targetCanvas.height = targetHeight;
  }
  const ctx = targetCanvas.getContext("2d");
  if (!ctx) {
    return false;
  }
  ctx.clearRect(0, 0, targetWidth, targetHeight);
  ctx.drawImage(resources.canvas, 0, 0, targetWidth, targetHeight);
  return true;
}
