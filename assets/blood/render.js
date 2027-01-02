import {
  STRIDE, QUAD, QUAD_KIND, STROKE, STROKE_KIND, CAP_ROUND, CAP_DASH, RUN, CLIP, BINDING, FACE, ROLE,
  CTRL_OVERLAY, QUAD_OVERLAY, QUAD_CLIP_INDEX, QUAD_FIELD_MARK, QUAD_OVERLAY_BAND_SHIFT, QUAD_OVERLAY_BAND_MASK, RUN_BANDED, RUN_CLIP_INDEX, RUN_OVERLAY, NO_CLIP,
} from './abi.js'

const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

// The font files of the app itself, under their own names.
const FACES = {
  16: '{s}px blood-body',
  17: '{s}px blood-figures',
  18: '{s}px blood-medium',
  19: '{s}px blood-strong',
  20: '{s}px blood-bold',
  21: '{s}px blood-heading',
  22: '{s}px blood-display',
}
FACES[0] = FACES[16]
export const fonts = () => Promise.all(Object.values(FACES).map(f => document.fonts.load(f.replace('{s}', '16'))))

export const load = async path => {
  const r = await fetch(path)
  if (!r.ok) throw Error(`${path}: HTTP ${r.status}`)
  return r
}

// Decodes an IEEE 754 binary16 word, preserving ±Infinity and NaN.
export function decodeHalf(word) {
  const sign = word & 0x8000 ? -1 : 1
  const exponent = (word >> 10) & 0x1f
  const frac = word & 0x03ff
  if (exponent === 0x1f) return frac ? NaN : sign * Infinity
  if (exponent === 0) return sign * frac * 2 ** -24
  return sign * (1024 + frac) * 2 ** (exponent - 25)
}

function linToSrgbByte(c) {
  if (!(c > 0)) return 0
  if (c >= 1) return 255
  const s = c < 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055
  return Math.min(255, Math.max(0, Math.round(255 * s)))
}

function decodePremulRgba(data, off) {
  const rawA = decodeHalf(data.getUint16(off + 6, true))
  if (!(rawA > 0) || !Number.isFinite(rawA)) return null
  return [
    linToSrgbByte(decodeHalf(data.getUint16(off, true)) / rawA),
    linToSrgbByte(decodeHalf(data.getUint16(off + 2, true)) / rawA),
    linToSrgbByte(decodeHalf(data.getUint16(off + 4, true)) / rawA),
    Math.min(1, rawA),
  ]
}

function formatRgba(c, a = c[3]) {
  return `rgba(${c[0]},${c[1]},${c[2]},${a})`
}

function decodePremulColor(data, off) {
  const c = decodePremulRgba(data, off)
  return c ? formatRgba(c) : 'transparent'
}

// Canvas 2D interpolates gradient stops in non-premultiplied sRGB, so a transparent stop must
// carry the other stop's RGB instead of rgba(0,0,0,0) to avoid fading through grey.
function decodeGradientStops(data, off0, off1) {
  const c0 = decodePremulRgba(data, off0)
  const c1 = decodePremulRgba(data, off1)
  if (!c0 && !c1) return ['transparent', 'transparent']
  return [
    c0 ? formatRgba(c0) : formatRgba(c1, 0),
    c1 ? formatRgba(c1) : formatRgba(c0, 0),
  ]
}

function finiteNonNeg(v) {
  return Number.isFinite(v) && v > 0 ? v : 0
}

function emptyClip() {
  return { rect: [-1, -1, 0, 0], radii: null }
}

function validCount(view, count, stride) {
  if (!ArrayBuffer.isView(view) || typeof count !== 'number' || !Number.isFinite(count) || count <= 0) {
    return 0
  }
  return Math.min(Math.floor(count), Math.floor(view.byteLength / stride))
}

// Matches `inst_clip_ok` in pkg/ui/ui_clips.h: drop indexed clips past the frame's clip table.
function instClipOk(flags, clipCount) {
  return (flags & QUAD_CLIP_INDEX) === 0 || (flags >>> 16) < clipCount
}

const flagBand = flags => (flags & QUAD_OVERLAY_BAND_MASK) >>> QUAD_OVERLAY_BAND_SHIFT
const runBand = r => (r && Number.isInteger(r.band) && r.band >= 0 && r.band <= 255) ? r.band : 0

const TAU = Math.PI * 2
const HALF_PI = Math.PI / 2

// Matches `clip_ok` in pkg/ui/ui_clips.h: drop indexed clips past the frame's clip table.
function strokeClipOk(clipIx, clipCount) {
  return clipIx === NO_CLIP || clipIx < clipCount
}

function bandCount(counts, total, b) {
  return counts ? counts[b] : (b === 0 ? total : 0)
}

function hasRunBand(info, b) {
  return info.count > 0 && (info.present ? info.present[b] !== 0 : b === 0)
}

function buildBandOffsets(counts, maxBand, baseOffset) {
  const first = new Uint32Array(maxBand + 1)
  let acc = baseOffset
  for (let b = 0; b <= maxBand; b++) {
    first[b] = acc
    acc += counts[b]
  }
  return first
}

// Returns -1 for unfiltered (omitted/null/finite negative integer, e.g. -1), 0..255 for an
// exact band, or -2 for invalid values (NaN, +/-Infinity, non-integers, > 255, non-numbers)
// that match none.
function parseBandFilter(band) {
  if (band == null) return -1
  if (typeof band !== 'number' || !Number.isInteger(band)) return -2
  if (band < 0) return -1
  return band <= 255 ? band : -2
}

function reset2dPaintState(ctx) {
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'source-over'
  ctx.shadowColor = 'rgba(0,0,0,0)'
  ctx.shadowBlur = 0
  ctx.shadowOffsetX = 0
  ctx.shadowOffsetY = 0
  ctx.filter = 'none'
  if (typeof ctx.setLineDash === 'function') ctx.setLineDash([])
  ctx.lineDashOffset = 0
}

const FOCUS_OUTSET = 3.5
const FOCUS_BORDER = 1.5
const GEOM_EPS = 0.01
const QUAD_SQUIRCLE = 1
const FOCUS_RING_ALLOWED_FLAGS = QUAD_SQUIRCLE | QUAD_OVERLAY | QUAD_CLIP_INDEX | QUAD_OVERLAY_BAND_MASK

function isHalfZero(data, off) {
  return (data.getUint16(off, true) & 0x7fff) === 0
}

function isHalf4Zero(data, off) {
  return isHalfZero(data, off) && isHalfZero(data, off + 2) && isHalfZero(data, off + 4) && isHalfZero(data, off + 6)
}

function approxEq(a, b) {
  return Math.abs(a - b) <= GEOM_EPS
}

function suppressionTargets(frame) {
  if (!frame || !frame.focus || !frame.controls) return [null, null]
  for (let i = 0; i < frame.controls.length; i++) {
    const c = frame.controls[i]
    if (c.id === frame.focus) {
      const target = { rect: c.rect, overlay: !!(c.overlay || (c.flags & CTRL_OVERLAY)) }
      return [c.role === ROLE.textField ? target : null, frame.pointerFocus ? target : null]
    }
  }
  return [null, null]
}

// Suppress Blood's internal caret/selection/preedit marks for the focused single-line textField
// (tagged `QUAD_FIELD_MARK` by `emit_paint_rect(..., own_clip = true)` in paint_rect.blood, on
// the matching overlay layer) and the focus-ring quad when focus came from a pointer
// (`gpu_encode.blood:449-461`: same overlay bit, clear fill, 1.5 pt border, outset 3.5 pt on all
// four sides, radii >= 3.5 pt, zero shadow, no frost).
export function isSuppressedQuad(data, p, field, pointerFocus = null) {
  const kind = data.getUint32(p + QUAD.kind, true)
  if (kind !== QUAD_KIND.rect) return false
  const flags = data.getUint32(p + QUAD.flags, true)
  const lowFlags = flags & 0xffff
  const quadOverlay = (flags & QUAD_OVERLAY) !== 0
  if (field && (flags & QUAD_FIELD_MARK) !== 0 && quadOverlay === !!field.overlay) {
    return true
  }
  if (pointerFocus && quadOverlay === !!pointerFocus.overlay && (lowFlags & ~FOCUS_RING_ALLOWED_FLAGS) === 0
      && isHalfZero(data, p + QUAD.fill + 6) && isHalf4Zero(data, p + QUAD.shadow)
      && isHalfZero(data, p + QUAD.border + 2) && isHalfZero(data, p + QUAD.border + 4) && isHalfZero(data, p + QUAD.border + 6)) {
    const x = data.getFloat32(p + QUAD.rect, true)
    const y = data.getFloat32(p + QUAD.rect + 4, true)
    const w = data.getFloat32(p + QUAD.rect + 8, true)
    const h = data.getFloat32(p + QUAD.rect + 12, true)
    const [fx, fy, fw, fh] = pointerFocus.rect
    const border = decodeHalf(data.getUint16(p + QUAD.border, true))
    if (Number.isFinite(fx) && Number.isFinite(fy) && Number.isFinite(fw) && Number.isFinite(fh)
        && approxEq(border, FOCUS_BORDER)
        && approxEq(x, fx - FOCUS_OUTSET) && approxEq(y, fy - FOCUS_OUTSET)
        && approxEq(x + w, fx + fw + FOCUS_OUTSET) && approxEq(y + h, fy + fh + FOCUS_OUTSET)) {
      const minR = FOCUS_OUTSET - GEOM_EPS
      if (decodeHalf(data.getUint16(p + QUAD.radii, true)) >= minR
          && decodeHalf(data.getUint16(p + QUAD.radii + 2, true)) >= minR
          && decodeHalf(data.getUint16(p + QUAD.radii + 4, true)) >= minR
          && decodeHalf(data.getUint16(p + QUAD.radii + 6, true)) >= minR) {
        return true
      }
    }
  }
  return false
}

function sanitizeRadii(radii) {
  if (!radii) return null
  const r0 = finiteNonNeg(radii[0])
  const r1 = finiteNonNeg(radii[1])
  const r2 = finiteNonNeg(radii[2])
  const r3 = finiteNonNeg(radii[3])
  return (r0 || r1 || r2 || r3) ? [r0, r1, r2, r3] : null
}

function readClipSlot(clips, clipCount, slot) {
  if (
    !ArrayBuffer.isView(clips) ||
    !Number.isInteger(slot) ||
    slot < 0 ||
    !(slot < clipCount) ||
    (slot + 1) * STRIDE.clip > clips.byteLength
  ) {
    return emptyClip()
  }
  const data = new DataView(clips.buffer, clips.byteOffset + slot * STRIDE.clip, STRIDE.clip)
  const x = data.getFloat32(CLIP.rect, true)
  const y = data.getFloat32(CLIP.rect + 4, true)
  const w = data.getFloat32(CLIP.rect + 8, true)
  const h = data.getFloat32(CLIP.rect + 12, true)
  if (x === 0 && y === 0 && w === 0 && h === 0) return { rect: [0, 0, 0, 0], radii: null }
  const cw = finiteNonNeg(w)
  const ch = finiteNonNeg(h)
  if (!Number.isFinite(x) || !Number.isFinite(y) || cw === 0 || ch === 0) return emptyClip()
  const r0 = finiteNonNeg(data.getFloat32(CLIP.radii, true))
  const r1 = finiteNonNeg(data.getFloat32(CLIP.radii + 4, true))
  const r2 = finiteNonNeg(data.getFloat32(CLIP.radii + 8, true))
  const r3 = finiteNonNeg(data.getFloat32(CLIP.radii + 12, true))
  const radii = (r0 || r1 || r2 || r3) ? [r0, r1, r2, r3] : null
  return { rect: [x, y, cw, ch], radii }
}

function clip(ctx, [x, y, w, h], radii = null) {
  if (x === 0 && y === 0 && w === 0 && h === 0) return 'none'
  const cw = finiteNonNeg(w)
  const ch = finiteNonNeg(h)
  const safeRadii = sanitizeRadii(radii)
  const empty = !Number.isFinite(x) || !Number.isFinite(y) || cw === 0 || ch === 0
  ctx.beginPath()
  if (empty) {
    ctx.rect(-1, -1, 0, 0)
  } else if (safeRadii) {
    ctx.roundRect(x, y, cw, ch, safeRadii)
  } else {
    ctx.rect(x, y, cw, ch)
  }
  ctx.clip()
  return empty ? 'empty' : 'box'
}

function readQuadFlags(data, off, clipCount, field, pointerFocus) {
  const flags = data.getUint32(off + QUAD.flags, true)
  if (!instClipOk(flags, clipCount)) return -1
  if ((field || pointerFocus) && isSuppressedQuad(data, off, field, pointerFocus)) return -1
  return flags
}

function readStrokeCaps(data, off, clipCount) {
  if (!strokeClipOk(data.getUint32(off + STROKE.meta, true), clipCount)) return -1
  return data.getUint32(off + STROKE.meta + 8, true)
}

// Partitions a plane whose per-instance u32 flags carry QUAD_OVERLAY and QUAD_OVERLAY_BAND_MASK
// (abi_check.js pins STROKE_OVERLAY and STROKE_BAND_* to match). readFlags returns -1 to skip.
function scanBanded(view, count, stride, readFlags) {
  if (!count) {
    return { baseCount: 0, overlayCount: 0, direct: true, baseMaxBand: 0, ovMaxBand: 0, baseCounts: null, ovCounts: null }
  }
  const data = new DataView(view.buffer, view.byteOffset, count * stride)
  let baseCount = 0
  let overlayCount = 0
  let seenOverlay = false
  let direct = true
  let baseMaxBand = 0, ovMaxBand = 0
  let baseCounts = null, ovCounts = null
  for (let i = 0; i < count; i++) {
    const flags = readFlags(data, i * stride)
    if (flags < 0) {
      direct = false
      continue
    }
    const b = flagBand(flags)
    if (flags & QUAD_OVERLAY) {
      seenOverlay = true
      if (b < ovMaxBand) direct = false
      else if (b > ovMaxBand) ovMaxBand = b
      if (b > 0 && !ovCounts) {
        ovCounts = new Uint32Array(256)
        ovCounts[0] = overlayCount
      }
      if (ovCounts) ovCounts[b]++
      overlayCount++
    } else {
      if (b < baseMaxBand) direct = false
      else if (b > baseMaxBand) baseMaxBand = b
      if (b > 0 && !baseCounts) {
        baseCounts = new Uint32Array(256)
        baseCounts[0] = baseCount
      }
      if (baseCounts) baseCounts[b]++
      baseCount++
      if (seenOverlay) direct = false
    }
  }
  return { baseCount, overlayCount, direct, baseMaxBand, ovMaxBand, baseCounts, ovCounts }
}

function scanQuads(quads, count, clipCount, field = null, pointerFocus = null) {
  return scanBanded(quads, count, STRIDE.quad, (data, off) => readQuadFlags(data, off, clipCount, field, pointerFocus))
}

function scanStrokes(strokes, count, clipCount) {
  return scanBanded(strokes, count, STRIDE.stroke, (data, off) => readStrokeCaps(data, off, clipCount))
}

function hasRunBox(r) {
  return Number.isFinite(r.x) && Number.isFinite(r.y) &&
    Number.isFinite(r.w) && Number.isFinite(r.h) && r.w > 0 && r.h > 0
}

// Knuth TwoSum rounding residual for s = fl(a + b).
function sumError(a, b, s) {
  const v = s - a
  return (a - (s - v)) + (b - v)
}

// Returns true when a + aw > b + bw in exact arithmetic, or conservatively on f64 overflow,
// so cancellation or rounding never hides a parent clip that extends past the run box.
function endExceeds(a, aw, b, bw) {
  const ae = a + aw
  const be = b + bw
  if (!Number.isFinite(ae) || !Number.isFinite(be)) return true
  if (ae !== be) return ae > be
  const aErr = sumError(a, aw, ae)
  const bErr = sumError(b, bw, be)
  return !Number.isFinite(aErr) || !Number.isFinite(bErr) || aErr > bErr
}

function scanRuns(runs, wantOverlay) {
  const info = { count: 0, minBand: 256, maxBand: 0, ordered: true, present: null }
  if (!runs || !runs.length) return info
  for (const r of runs) {
    if (!!r.overlay !== wantOverlay || !hasRunBox(r)) continue
    const b = runBand(r)
    if (b < info.maxBand) info.ordered = false
    else if (b > info.maxBand) info.maxBand = b
    if (b < info.minBand) info.minBand = b
    if (b > 0 && !info.present) {
      info.present = new Uint8Array(256)
      if (info.count > 0) info.present[0] = 1
    }
    if (info.present) info.present[b] = 1
    info.count++
  }
  return info
}

function needsInterleave(shapeCount, maxShapeBand, runsInfo) {
  return !!(runsInfo && shapeCount > 0 && runsInfo.count > 0 && maxShapeBand > runsInfo.minBand)
}

function crossesLayer(baseRuns, shapeCount) {
  return !!(baseRuns && shapeCount > 0 && baseRuns.count > 0)
}

function bucketRunsByBand(runs, wantOverlay, info) {
  const buckets = new Array(Math.max(info.maxBand, 0) + 1)
  if (!runs || !runs.length || !info.count) return buckets
  for (const r of runs) {
    if (!!r.overlay !== wantOverlay || !hasRunBox(r)) continue
    const b = runBand(r)
    if (b > info.maxBand) continue
    ;(buckets[b] ??= []).push(r)
  }
  return buckets
}

export function partitionQuads(quads, count) {
  const { baseCount, overlayCount, direct } = scanQuads(quads, count, 0x10000)
  return { baseCount, overlayCount, ordered: direct }
}

export function hasOverlayQuads(frame) {
  const count = validCount(frame.quads, frame.count, STRIDE.quad)
  if (!count) return false
  const fbClipCount = validCount(frame.clips, frame.clipCount, STRIDE.clip)
  const [field, pointerFocus] = suppressionTargets(frame)
  const data = new DataView(frame.quads.buffer, frame.quads.byteOffset, count * STRIDE.quad)
  for (let i = 0; i < count; i++) {
    const off = i * STRIDE.quad
    const flags = data.getUint32(off + QUAD.flags, true)
    if ((flags & QUAD_OVERLAY) !== 0 && instClipOk(flags, fbClipCount) &&
        !((field || pointerFocus) && isSuppressedQuad(data, off, field, pointerFocus))) {
      return true
    }
  }
  return false
}

// Rounded rectangles, rounded clips, and linear gradients for browsers without WebGPU, sharing
// the quad-rendering body with the pre-bucketed interleaved Canvas 2D pass.
function createQuadPainter(ctx, frame, data, fbClipCount, field, pointerFocus, scale) {
  const half = p => decodeHalf(data.getUint16(p, true))
  const snap = v => Math.round(v * scale) / scale
  // Canvas expects straight sRGB; the GPU records contain premultiplied linear color.
  const color = p => decodePremulColor(data, p)
  return function drawOne(p, flags) {
    if ((field || pointerFocus) && isSuppressedQuad(data, p, field, pointerFocus)) return
    let x = data.getFloat32(p + QUAD.rect, true)
    let y = data.getFloat32(p + QUAD.rect + 4, true)
    let w = data.getFloat32(p + QUAD.rect + 8, true)
    let h = data.getFloat32(p + QUAD.rect + 12, true)
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || !(w > 0 && h > 0)) return
    const kind = data.getUint32(p + QUAD.kind, true)
    const radii = [
      finiteNonNeg(half(p + QUAD.radii)),
      finiteNonNeg(half(p + QUAD.radii + 2)),
      finiteNonNeg(half(p + QUAD.radii + 4)),
      finiteNonNeg(half(p + QUAD.radii + 6)),
    ]
    const border = finiteNonNeg(half(p + QUAD.border))
    ctx.save()
    try {
      reset2dPaintState(ctx)
      if (flags & QUAD_CLIP_INDEX) {
        const c = readClipSlot(frame.clips, fbClipCount, flags >>> 16)
        clip(ctx, c.rect, c.radii)
      } else {
        clip(ctx, [
          data.getFloat32(p + QUAD.clip, true),
          data.getFloat32(p + QUAD.clip + 4, true),
          data.getFloat32(p + QUAD.clip + 8, true),
          data.getFloat32(p + QUAD.clip + 12, true),
        ])
      }
      let hasShadow = false
      let blur = 0, dy = 0, sa = 0
      let strokeStyle = null
      // Whole device pixels: a flat block and a fade side by side leave no line between them.
      if (kind === QUAD_KIND.gradient || (kind === QUAD_KIND.rect && border === 0 && w > 2 && h > 2 && !radii.some(Boolean))) {
        ;[x, y, w, h] = [snap(x), snap(y), snap(x + w) - snap(x), snap(y + h) - snap(y)]
      }
      if (kind === QUAD_KIND.gradient) {
        const vertical = half(p + QUAD.shadow) > 0.5
        const g = vertical
          ? ctx.createLinearGradient(x, y, x, y + h)
          : ctx.createLinearGradient(x, y, x + w, y)
        const [stop0, stop1] = decodeGradientStops(data, p + QUAD.fill, p + QUAD.secondInk)
        g.addColorStop(0, stop0)
        g.addColorStop(1, stop1)
        ctx.fillStyle = g
        const rimAlpha = Math.min(1, finiteNonNeg(half(p + QUAD.shadow + 2)))
        if (border > 0 && rimAlpha > 0.001) strokeStyle = `rgba(255,255,255,${rimAlpha})`
      } else {
        ctx.fillStyle = color(p + QUAD.fill)
        if (kind === QUAD_KIND.rect) {
          blur = finiteNonNeg(half(p + QUAD.shadow))
          const rawDy = half(p + QUAD.shadow + 2)
          dy = Number.isFinite(rawDy) ? rawDy : 0
          sa = Math.min(1, finiteNonNeg(half(p + QUAD.shadow + 6)))
          hasShadow = blur > 0.01 && sa > 0.001
        }
        if (border > 0 && kind !== QUAD_KIND.glow && kind !== QUAD_KIND.vibrancy) {
          strokeStyle = color(p + QUAD.secondInk)
        }
      }
      // Canvas multiplies shadow alpha by fill alpha, so cast clear-fill shadows from an offscreen opaque path.
      const clearShadow = hasShadow && finiteNonNeg(half(p + QUAD.fill + 6)) === 0
      const shadowShift = clearShadow ? Math.ceil(Math.max(0, x) + w + blur * 4 + 64) + 4096 : 0
      const skipShadowFill = clearShadow && (x - shadowShift + w >= 0 || !Number.isFinite(shadowShift * scale))
      ctx.beginPath()
      ctx.roundRect(skipShadowFill ? x : x - shadowShift, y, w, h, radii)
      if (hasShadow && !skipShadowFill) {
        ctx.save()
        try {
          if (clearShadow) ctx.fillStyle = '#000'
          ctx.shadowColor = `rgba(0,0,0,${sa})`
          ctx.shadowBlur = blur * scale
          ctx.shadowOffsetX = shadowShift * scale
          ctx.shadowOffsetY = dy * scale
          ctx.fill()
        } finally {
          ctx.restore()
        }
        reset2dPaintState(ctx)
        if (clearShadow && strokeStyle) {
          ctx.beginPath()
          ctx.roundRect(x, y, w, h, radii)
        }
      } else if (!hasShadow) {
        ctx.fill()
      }
      if (strokeStyle) {
        ctx.clip()
        ctx.lineWidth = 2 * border
        ctx.strokeStyle = strokeStyle
        ctx.stroke()
      }
    } finally {
      ctx.restore()
    }
  }
}

// Rounded rectangles, rounded clips, and linear gradients for browsers without WebGPU.
// `layer` selects `'all'` (base then overlay), `'base'`, or `'overlay'`. `band` defaults to `-1`:
// `null`/`undefined` or any finite negative integer draws all bands in stable ascending 8-bit band
// order per layer pass; integer `0..255` filters to that exact band; all other values (including
// `NaN`, `±Infinity`, non-integers, and values `> 255`) match none (still honoring `clear`).
export function drawQuads2d(ctx, frame, width, height, scale, layer = 'all', clear = true, band = -1) {
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  if (clear) ctx.clearRect(0, 0, width, height)
  const wantBand = parseBandFilter(band)
  if (wantBand === -2) return
  const count = validCount(frame.quads, frame.count, STRIDE.quad)
  if (!count) return
  const fbClipCount = validCount(frame.clips, frame.clipCount, STRIDE.clip)
  const data = new DataView(frame.quads.buffer, frame.quads.byteOffset, count * STRIDE.quad)
  const [field, pointerFocus] = suppressionTargets(frame)
  const drawOne = createQuadPainter(ctx, frame, data, fbClipCount, field, pointerFocus, scale)
  const passes = layer === 'base' ? [false] : layer === 'overlay' ? [true] : [false, true]
  if (wantBand >= 0) {
    for (const wantOverlay of passes) {
      for (let i = 0; i < count; i++) {
        const p = STRIDE.quad * i
        const flags = data.getUint32(p + QUAD.flags, true)
        if (((flags & QUAD_OVERLAY) !== 0) !== wantOverlay) continue
        if (flagBand(flags) !== wantBand || !instClipOk(flags, fbClipCount)) continue
        drawOne(p, flags)
      }
    }
    return
  }
  const part = scanQuads(frame.quads, count, fbClipCount, field, pointerFocus)
  if (!part.baseCount && !part.overlayCount) return
  const order = part.direct ? null : buildQuadBuckets(data, count, fbClipCount, field, pointerFocus, part).order
  for (const wantOverlay of passes) {
    const layerCount = wantOverlay ? part.overlayCount : part.baseCount
    if (!layerCount) continue
    if (order) {
      const start = wantOverlay ? part.baseCount : 0
      for (let i = 0; i < layerCount; i++) {
        const p = order[start + i]
        drawOne(p, data.getUint32(p + QUAD.flags, true))
      }
    } else {
      for (let i = 0; i < count; i++) {
        const p = STRIDE.quad * i
        const flags = data.getUint32(p + QUAD.flags, true)
        if (((flags & QUAD_OVERLAY) !== 0) !== wantOverlay) continue
        if (!instClipOk(flags, fbClipCount) || ((field || pointerFocus) && isSuppressedQuad(data, p, field, pointerFocus))) continue
        drawOne(p, flags)
      }
    }
  }
}

// Canvas 2D quadratic Bezier arc-length helpers matching stroke_fs on the GPU.
function bezierSpeedInt(x, d2, eps) {
  const r = Math.sqrt(x * x + d2)
  let lt = 0
  if (d2 > eps) {
    lt = d2 * Math.sign(x) * Math.log(Math.max((Math.abs(x) + r) / Math.sqrt(d2), 1))
  }
  return 0.5 * (x * r + lt)
}

function bezierArcLen(ax, ay, bx, by, t) {
  const c2 = ax * ax + ay * ay
  const a2 = bx * bx + by * by
  if (a2 <= 1e-4 * c2) return t * Math.hypot(ax + 0.5 * t * bx, ay + 0.5 * t * by)
  const sa = Math.sqrt(a2)
  const u0 = (ax * bx + ay * by) / sa
  const u1 = u0 + sa * t
  const d2 = Math.max(c2 - u0 * u0, 0)
  const eps = 1e-10 * Math.max(c2, a2)
  return Math.max((bezierSpeedInt(u1, d2, eps) - bezierSpeedInt(u0, d2, eps)) / sa, 0)
}

function bezierTForS(ax, ay, bx, by, total, sNorm) {
  if (sNorm <= 0 || sNorm >= 1 || total <= 1e-6) return sNorm
  const goal = sNorm * total
  let lo = 0
  let hi = 1
  let t = sNorm
  for (let i = 0; i < 6; i++) {
    const err = bezierArcLen(ax, ay, bx, by, t) - goal
    if (Math.abs(err) <= 1e-5 * total) return t
    if (err < 0) lo = t
    else hi = t
    const spd = Math.hypot(ax + t * bx, ay + t * by)
    const mid = 0.5 * (lo + hi)
    const cand = spd > 1e-5 ? t - err / spd : mid
    t = cand > lo && cand < hi ? cand : mid
  }
  return t
}

function subdivideQuadBezier(x0, y0, cx, cy, x1, y1, t0, t1) {
  const lerp = (a, b, t) => a + (b - a) * t
  const ax = lerp(x0, cx, t0), ay = lerp(y0, cy, t0)
  const bx = lerp(cx, x1, t0), by = lerp(cy, y1, t0)
  const px = lerp(ax, bx, t0), py = lerp(ay, by, t0)
  const t = t0 >= 1 ? 0 : (t1 - t0) / (1 - t0)
  const c1x = lerp(px, bx, t), c1y = lerp(py, by, t)
  const r2x = lerp(bx, x1, t), r2y = lerp(by, y1, t)
  return [px, py, c1x, c1y, lerp(c1x, r2x, t), lerp(c1y, r2y, t)]
}

function trimBezier2d(x0, y0, cx, cy, x1, y1, lo, hi) {
  if (lo === 0 && hi === 1) return [x0, y0, cx, cy, x1, y1]
  const ax = cx - x0, ay = cy - y0
  const bx = x0 - 2 * cx + x1, by = y0 - 2 * cy + y1
  let curved = false
  let total = 0
  if (bx * bx + by * by > 1e-4 * (ax * ax + ay * ay)) {
    total = bezierArcLen(ax, ay, bx, by, 1)
    curved = Number.isFinite(total) && total > 1e-6
  }
  const t0 = curved ? bezierTForS(ax, ay, bx, by, total, lo) : lo
  const t1 = curved ? Math.max(t0, bezierTForS(ax, ay, bx, by, total, hi)) : hi
  return subdivideQuadBezier(x0, y0, cx, cy, x1, y1, t0, t1)
}

function bezierEndTangent(tx, ty, dx, dy) {
  const t2 = tx * tx + ty * ty
  return t2 < 1e-8 && dx * dx + dy * dy > t2 ? [dx, dy] : [tx, ty]
}

function fillDisc(ctx, x, y, r) {
  ctx.beginPath()
  ctx.arc(x, y, r, 0, TAU)
  ctx.fill()
}

function fillRoundCap(ctx, x, y, r, outAngle) {
  ctx.beginPath()
  ctx.arc(x, y, r, outAngle - HALF_PI, outAngle + HALF_PI)
  ctx.fill()
}

function fillSector(ctx, x, y, r, a0, a1, ccw) {
  ctx.beginPath()
  ctx.moveTo(x, y)
  ctx.arc(x, y, r, a0, a1, ccw)
  ctx.fill()
}

// Canvas 2D stroke fallback approximating WebGPU's stroke_fs. Remaining approximations:
// - Per-pixel tail feather alpha (arc.z) and IGN dither are WebGPU-only.
// - [s0, s1] is clamped to [0, 1] (no extrapolated caps for s0 < 0 or s1 > 1), and s1 <= s0 is
//   skipped (including s0 === s1 with CAP_ROUND).
// - STROKE_KIND.line draws p0 -> p2 directly (Ctx.line sets ctrl to the midpoint).
// - STROKE_KIND.bezier with coincident endpoints and a distinct control point (p0 === p2 !== ctrl)
//   traces the folded curve via quadraticCurveTo, whereas WGSL bezier_t starts Newton iteration at
//   t = 0.5 where the derivative is zero and stays at t = 0.5.
// - STROKE_KIND.arc skips sweep === 0 (also rejected by Ctx.arc; raw stroke_fs uses t = 0) and
//   draws the trimmed [start, end] span clamped to one full turn, whereas stroke_fs wraps angles
//   into the first turn when |sweep| > 2*pi.
// - setLineDash advances along geometric path length rather than |end_w.w| when a caller supplies
//   a mismatched lenPt (including r === 0 arcs with lenPt !== 0, which gate on dash phase at lo);
//   non-finite lenPt is normalized to 0 (solid), whereas WGSL stroke_fs reads raw end_w.w.
// - CAP_ROUND | CAP_DASH strokes the dashed body with butt caps and fills outward endpoint
//   semicircles separately, which can leave a sub-pixel AA seam on translucent ink or overlap on
//   degenerate, tight-curvature (e.g. hw > r), or self-overlapping curves.
function createStrokePainter(ctx, frame, data, fbClipCount) {
  return function drawOne(p) {
    const clipIx = data.getUint32(p + STROKE.meta, true)
    if (!strokeClipOk(clipIx, fbClipCount)) return
    const kind = data.getUint32(p + STROKE.meta + 12, true)
    if (kind !== STROKE_KIND.line && kind !== STROKE_KIND.bezier && kind !== STROKE_KIND.arc) return
    const x0 = data.getFloat32(p + STROKE.ctrl, true)
    const y0 = data.getFloat32(p + STROKE.ctrl + 4, true)
    const cx = data.getFloat32(p + STROKE.ctrl + 8, true)
    const cy = data.getFloat32(p + STROKE.ctrl + 12, true)
    const x1 = data.getFloat32(p + STROKE.endW, true)
    const y1 = data.getFloat32(p + STROKE.endW + 4, true)
    const hw = data.getFloat32(p + STROKE.endW + 8, true)
    const lenPt = data.getFloat32(p + STROKE.endW + 12, true)
    if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(hw) || !(hw > 0)) return
    const isArc = kind === STROKE_KIND.arc
    const sweep = isArc ? cy - cx : 0
    if (isArc) {
      if (!Number.isFinite(x1) || x1 < 0 || !Number.isFinite(sweep) || sweep === 0) return
    } else if (!Number.isFinite(x1) || !Number.isFinite(y1)) return
    const s0 = decodeHalf(data.getUint16(p + STROKE.arc, true))
    const s1 = decodeHalf(data.getUint16(p + STROKE.arc + 2, true))
    const period = decodeHalf(data.getUint16(p + STROKE.arc + 6, true))
    if (!Number.isFinite(s0) || !Number.isFinite(s1) || !(s1 > s0)) return
    const lo = Math.max(0, s0)
    const hi = Math.min(1, s1)
    if (!(hi > lo)) return
    const col = decodePremulColor(data, p + STROKE.ink)
    if (col === 'transparent') return
    const dutyQ8 = data.getUint32(p + STROKE.meta + 4, true)
    const caps = data.getUint32(p + STROKE.meta + 8, true)
    const roundCap = (caps & CAP_ROUND) !== 0
    const dashed = (caps & CAP_DASH) !== 0 && Number.isFinite(period) && period > 0.01
    const duty = dashed ? Math.min(255, dutyQ8) / 255 : 1
    // lenPt === 0 gives fract(0) = 0 <= duty in stroke_fs (solid); substituting 0 for non-finite
    // lenPt is defensive normalization matching pkg/ui/inspect/layout_lint.blood (WGSL stroke_fs
    // uses raw end_w.w).
    const useLen = Number.isFinite(lenPt) ? lenPt : 0
    const activeDash = dashed && useLen !== 0 && duty < 1
    const dashOn = s => {
      const raw = s * useLen / period
      return Number.isFinite(raw) && raw - Math.floor(raw) <= duty
    }

    // Resolve geometry and drop empty strokes before ctx.save().
    let disc = null
    let sector = null
    let bez = null
    let arcStart = 0, arcEnd = 0, fullCircle = false
    if (isArc) {
      arcStart = cx + sweep * lo
      arcEnd = cx + sweep * hi
      fullCircle = Math.abs(arcEnd - arcStart) >= TAU - 1e-6
      if (fullCircle) arcEnd = arcStart + (sweep > 0 ? TAU : -TAU)
      if (x1 === 0) {
        const onLo = !activeDash || dashOn(lo)
        const drawIn = !activeDash || (duty > 0 && onLo)
        const drawOut = roundCap && !fullCircle && onLo
        if (drawIn && (fullCircle || drawOut)) disc = [x0, y0]
        else if (drawIn) sector = [arcStart, arcEnd, sweep < 0]
        else if (drawOut) sector = [arcEnd, arcStart, sweep < 0]
        else return
      }
    } else {
      const zeroLen = kind === STROKE_KIND.line
        ? (x0 === x1 && y0 === y1)
        : (x0 === cx && y0 === cy && cx === x1 && cy === y1)
      if (zeroLen) {
        // stroke_fs leaves bezier_t at 0.5, covering a disc of radius hw when 0.5 lies in [lo, hi]
        // (even for butt caps); round caps outside that window fall back to t = lo (d0 <= d1).
        const hasMid = lo <= 0.5 && 0.5 <= hi
        if (!roundCap && !hasMid) return
        if (activeDash && !dashOn(hasMid ? 0.5 : lo)) return
        disc = [x0, y0]
      } else if (kind === STROKE_KIND.bezier) {
        bez = trimBezier2d(x0, y0, cx, cy, x1, y1, lo, hi)
        if (bez[0] === bez[2] && bez[1] === bez[3] && bez[2] === bez[4] && bez[3] === bez[5]) {
          if (!roundCap || (activeDash && !dashOn(lo))) return
          disc = [bez[0], bez[1]]
        }
      }
    }

    const drawBody = !disc && !sector && (!activeDash || duty > 0)
    const wantEndCaps = !disc && !sector && activeDash && roundCap && !(isArc && fullCircle)
    const cap0 = wantEndCaps && dashOn(lo)
    const cap1 = wantEndCaps && dashOn(hi)
    if (!disc && !sector && !drawBody && !cap0 && !cap1) return

    ctx.save()
    try {
      reset2dPaintState(ctx)
      if (clipIx !== NO_CLIP) {
        const c = readClipSlot(frame.clips, fbClipCount, clipIx)
        clip(ctx, c.rect, c.radii)
      }
      if (disc) {
        ctx.fillStyle = col
        fillDisc(ctx, disc[0], disc[1], hw)
        return
      }
      if (sector) {
        ctx.fillStyle = col
        fillSector(ctx, x0, y0, hw, sector[0], sector[1], sector[2])
        return
      }
      if (drawBody) {
        ctx.strokeStyle = col
        ctx.lineWidth = hw * 2
        ctx.lineCap = roundCap && !activeDash ? 'round' : 'butt'
        ctx.lineJoin = 'round'
        if (activeDash) {
          ctx.setLineDash?.([period * duty, period * (1 - duty)])
          // Negative lenPt runs fract(t * lenPt / period) backwards, shifting the on-interval by duty.
          ctx.lineDashOffset = useLen > 0
            ? (lo * useLen) % period
            : (lo * -useLen + period * duty) % period
        }
        ctx.beginPath()
        if (kind === STROKE_KIND.line) {
          ctx.moveTo(x0 + (x1 - x0) * lo, y0 + (y1 - y0) * lo)
          ctx.lineTo(x0 + (x1 - x0) * hi, y0 + (y1 - y0) * hi)
        } else if (kind === STROKE_KIND.bezier) {
          ctx.moveTo(bez[0], bez[1])
          ctx.quadraticCurveTo(bez[2], bez[3], bez[4], bez[5])
        } else {
          ctx.arc(x0, y0, x1, arcStart, arcEnd, sweep < 0)
        }
        ctx.stroke()
      }
      if (cap0 || cap1) {
        ctx.fillStyle = col
        if (kind === STROKE_KIND.line) {
          const dx = x1 - x0, dy = y1 - y0
          if (cap0) fillRoundCap(ctx, x0 + dx * lo, y0 + dy * lo, hw, Math.atan2(-dy, -dx))
          if (cap1) fillRoundCap(ctx, x0 + dx * hi, y0 + dy * hi, hw, Math.atan2(dy, dx))
        } else if (kind === STROKE_KIND.bezier) {
          const [sx0, sy0, scx, scy, sx1, sy1] = bez
          const dx = sx1 - sx0, dy = sy1 - sy0
          if (cap0) {
            const [tx, ty] = bezierEndTangent(scx - sx0, scy - sy0, dx, dy)
            fillRoundCap(ctx, sx0, sy0, hw, Math.atan2(-ty, -tx))
          }
          if (cap1) {
            const [tx, ty] = bezierEndTangent(sx1 - scx, sy1 - scy, dx, dy)
            fillRoundCap(ctx, sx1, sy1, hw, Math.atan2(ty, tx))
          }
        } else {
          const dir = sweep > 0 ? 1 : -1
          if (cap0) fillRoundCap(ctx, x0 + x1 * Math.cos(arcStart), y0 + x1 * Math.sin(arcStart), hw, arcStart - dir * HALF_PI)
          if (cap1) fillRoundCap(ctx, x0 + x1 * Math.cos(arcEnd), y0 + x1 * Math.sin(arcEnd), hw, arcEnd + dir * HALF_PI)
        }
      }
    } finally {
      ctx.restore()
    }
  }
}

function buildLayerOffsets(part) {
  const baseFirst = part.baseCounts && part.baseMaxBand > 0
    ? buildBandOffsets(part.baseCounts, part.baseMaxBand, 0)
    : null
  const ovFirst = part.ovCounts && part.ovMaxBand > 0
    ? buildBandOffsets(part.ovCounts, part.ovMaxBand, part.baseCount)
    : null
  return { baseFirst, ovFirst }
}

function scatterByBand(data, count, stride, readFlags, part, baseFirst, ovFirst, emit) {
  const baseCur = baseFirst ? baseFirst.slice() : null
  const ovCur = ovFirst ? ovFirst.slice() : null
  let baseSlot = 0
  let ovSlot = part.baseCount
  for (let i = 0; i < count; i++) {
    const off = i * stride
    const flags = readFlags(data, off)
    if (flags < 0) continue
    const b = flagBand(flags)
    const slot = (flags & QUAD_OVERLAY)
      ? (ovCur ? ovCur[b]++ : ovSlot++)
      : (baseCur ? baseCur[b]++ : baseSlot++)
    emit(slot, off)
  }
}

function scatterQuadsByBand(data, count, clipCount, field, pointerFocus, part, baseFirst, ovFirst, emit) {
  scatterByBand(data, count, STRIDE.quad, (d, off) => readQuadFlags(d, off, clipCount, field, pointerFocus), part, baseFirst, ovFirst, emit)
}

function buildQuadBuckets(data, count, clipCount, field, pointerFocus, part) {
  const { baseFirst, ovFirst } = buildLayerOffsets(part)
  const order = new Uint32Array(part.baseCount + part.overlayCount)
  scatterQuadsByBand(data, count, clipCount, field, pointerFocus, part, baseFirst, ovFirst, (slot, off) => {
    order[slot] = off
  })
  return { order, baseFirst, ovFirst }
}

function scatterStrokesByBand(data, count, clipCount, part, baseFirst, ovFirst, emit) {
  scatterByBand(data, count, STRIDE.stroke, (d, off) => readStrokeCaps(d, off, clipCount), part, baseFirst, ovFirst, emit)
}

function buildStrokeBuckets(data, count, clipCount, part) {
  const { baseFirst, ovFirst } = buildLayerOffsets(part)
  const order = new Uint32Array(part.baseCount + part.overlayCount)
  scatterStrokesByBand(data, count, clipCount, part, baseFirst, ovFirst, (slot, off) => {
    order[slot] = off
  })
  return { order, baseFirst, ovFirst }
}

// The pictures of the demo: number -> file, loaded once, when first drawn.
const pictures = new Map()
let ids = []
let onPicture = () => {}
export function setPictures(list, then) { ids = list; onPicture = then }
export function pictureUrl(n) {
  const id = ids[(n - 1) >> 1]
  return id ? new URL(`img/${id}${n % 2 ? '' : '-wide'}.webp`, import.meta.url).href : null
}
function picture(n) {
  let p = pictures.get(n)
  if (!p) {
    const url = pictureUrl(n)
    if (!url) return null
    p = new Image()
    p.decoding = 'async'
    pictures.set(n, p)
    p.src = url
    p.decode().then(() => { p.ready = true; onPicture() }, () => {})
  }
  return p.ready ? p : null
}

// The native window gets pictures already cut to their place, so the cut happens here.
function drawPicture(ctx, frame, data, p, fbClipCount, scale) {
  const f = o => data.getFloat32(p + o, true)
  const snap = v => Math.round(v * scale) / scale
  const x = snap(f(0)), y = snap(f(4)), w = snap(f(0) + f(8)) - x, h = snap(f(4) + f(12)) - y
  const img = picture(data.getUint32(p + 56, true))
  if (!img || !(w > 0 && h > 0)) return
  const flags = data.getUint32(p + 60, true)
  ctx.save()
  const c = flags & QUAD_CLIP_INDEX
    ? readClipSlot(frame.clips, fbClipCount, flags >>> 16)
    : { rect: [f(16), f(20), f(24), f(28)], radii: null }
  clip(ctx, c.rect, c.radii)
  ctx.globalAlpha = Math.min(1, finiteNonNeg(decodeHalf(data.getUint16(p + 54, true))))
  const k = Math.max(w / img.naturalWidth, h / img.naturalHeight)
  const sw = w / k, sh = h / k
  const sx = (img.naturalWidth - sw) / 2, sy = (img.naturalHeight - sh) / 2
  const [u0, v0, u1, v1] = [f(32), f(36), f(40), f(44)]
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(img, sx + u0 * sw, sy + v0 * sh, (u1 - u0) * sw, (v1 - v0) * sh, x, y, w, h)
  ctx.restore()
}

// Neighbours with one ink and one clip become one path, all wound the same way, so no seam shows.
function drawTris(ctx, frame, data, list, fbClipCount) {
  for (let i = 0; i < list.length;) {
    const key = p => `${data.getUint32(p + 24, true)},${data.getUint32(p + 28, true)},${data.getUint32(p + 48, true)}`
    const k = key(list[i])
    const slot = data.getUint32(list[i] + 48, true)
    ctx.save()
    if (slot !== NO_CLIP) { const c = readClipSlot(frame.clips, fbClipCount, slot); clip(ctx, c.rect, c.radii) }
    ctx.fillStyle = decodePremulColor(data, list[i] + 24)
    ctx.beginPath()
    for (; i < list.length && key(list[i]) === k; i++) {
      const [ax, ay, bx, by, cx, cy] = [0, 4, 8, 12, 16, 20].map(o => data.getFloat32(list[i] + o, true))
      const turn = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax) < 0
      ctx.moveTo(ax, ay)
      ctx.lineTo(turn ? cx : bx, turn ? cy : by)
      ctx.lineTo(turn ? bx : cx, turn ? by : cy)
      ctx.closePath()
    }
    ctx.fill()
    ctx.restore()
  }
}

const view = (bytes, n, stride) => n ? new DataView(bytes.buffer, bytes.byteOffset, n * stride) : null

// One plane sorted into bands, drawing order kept: [band] -> byte offsets.
function bands(data, n, stride, flagsAt, overlay) {
  const out = []
  for (let p = 0; p < n * stride; p += stride) {
    const flags = data.getUint32(p + flagsAt, true)
    if (!!(flags & QUAD_OVERLAY) === overlay) (out[flagBand(flags)] ??= []).push(p)
  }
  return out
}

// Everything goes on the two label canvases, in the order of the app: shapes, triangles, pictures, lines, text.
export async function renderer() {
  const draw = (frame, w, h, scale, { baseInk, overlayInk }) => {
    const nq = validCount(frame.quads, frame.count, STRIDE.quad)
    const nt = validCount(frame.tris, frame.triCount, STRIDE.tri)
    const ni = validCount(frame.images, frame.imageCount, STRIDE.image)
    const ns = validCount(frame.strokes, frame.strokeCount, STRIDE.stroke)
    const nc = validCount(frame.clips, frame.clipCount, STRIDE.clip)
    const [field, pointerFocus] = suppressionTargets(frame)
    const q = view(frame.quads, nq, STRIDE.quad), t = view(frame.tris, nt, STRIDE.tri)
    const im = view(frame.images, ni, STRIDE.image), s = view(frame.strokes, ns, STRIDE.stroke)
    for (const overlay of [false, true]) {
      const ctx = overlay ? overlayInk : baseInk
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
      ctx.clearRect(0, 0, w, h)
      ctx.fontKerning = 'none'
      ctx.textRendering = 'geometricPrecision'
      const info = scanRuns(frame.runs, overlay)
      const runs = bucketRunsByBand(frame.runs, overlay, info)
      const qs = bands(q, nq, STRIDE.quad, QUAD.flags, overlay)
      const ts = bands(t, nt, STRIDE.tri, 52, overlay)
      const is = bands(im, ni, STRIDE.image, 60, overlay)
      const ss = bands(s, ns, STRIDE.stroke, STROKE.meta + 8, overlay)
      const quad = createQuadPainter(ctx, frame, q, nc, field, pointerFocus, scale)
      const stroke = createStrokePainter(ctx, frame, s, nc)
      const top = Math.max(qs.length, ts.length, is.length, ss.length, runs.length)
      for (let b = 0; b < top; b++) {
        for (const p of qs[b] ?? []) {
          const flags = q.getUint32(p + QUAD.flags, true)
          if (instClipOk(flags, nc)) quad(p, flags)
        }
        if (ts[b]) drawTris(ctx, frame, t, ts[b], nc)
        for (const p of is[b] ?? []) drawPicture(ctx, frame, im, p, nc, scale)
        for (const p of ss[b] ?? []) stroke(p)
        paintRunBand(ctx, runs[b], scale)
      }
    }
    return false
  }
  return ['Canvas 2D', draw, () => {}]
}

// A text of several lines comes whole, with the box it was measured for.
function wrapped(ink, text, w) {
  const out = []
  for (const part of text.split('\n')) {
    let line = ''
    for (const word of part.split(' ')) {
      const next = line ? `${line} ${word}` : word
      if (line && ink.measureText(next).width > w + 0.5) { out.push(line); line = word } else line = next
    }
    out.push(line)
  }
  return out
}

function paintRun(ink, r, scale) {
  if (!hasRunBox(r)) return
  const { text, face, size, scaleY = 1, align, ink: fill, x, y, w, h, bounds, radii } = r
  ink.save()
  try {
    reset2dPaintState(ink)
    const clipState = clip(ink, bounds, radii)
    if (clipState === 'empty') return
    // Intersect with the shifted screen-space run box (before scaleY) instead of passing `w`
    // as fillText's maxWidth, which horizontally squeezes overflowing text.
    if (
      clipState === 'none' ||
      bounds[0] < x || bounds[1] < y ||
      endExceeds(bounds[0], bounds[2], x, w) || endExceeds(bounds[1], bounds[3], y, h)
    ) {
      ink.beginPath()
      ink.rect(x, y, w + 4, h) // A sign from another font may be a little wider than measured.
      ink.clip()
    }
    ink.font = (FACES[face] ?? FACES[0]).replace('{s}', String(size))
    ink.textAlign = ['left', 'center', 'right'][align] ?? 'left'
    ink.fillStyle = fill
    const tx = x + (align & 3) * w / 2
    const cy = Math.round((y + h / 2) * scale) / scale
    if (scaleY !== 1) {
      ink.translate(0, cy)
      ink.scale(1, scaleY)
      ink.fillText(text, tx, 0)
    } else {
      const list = h > size * 2 ? wrapped(ink, text, w) : [text]
      const step = h / list.length
      list.forEach((line, i) => ink.fillText(line, tx, list.length > 1 ? Math.round((y + step * (i + 0.5)) * scale) / scale : cy))
    }
  } finally {
    ink.restore()
  }
}

function paintRunBand(ink, list, scale) {
  if (!list || !list.length) return
  ink.setTransform(scale, 0, 0, scale, 0, 0)
  ink.textBaseline = 'middle'
  for (const r of list) paintRun(ink, r, scale)
}

// Paints decoded text runs. `layer` selects `'all'` (base then overlay), `'base'`, or `'overlay'`.
// `band` defaults to `-1`: `null`/`undefined` or any finite negative integer draws all bands in
// stable ascending 8-bit band order per layer pass; integer `0..255` filters to that exact band;
// all other values (including `NaN`, `±Infinity`, non-integers, and values `> 255`) match none
// (still honoring `clear`).
export function labels(ink, runs, width, height, scale, layer = 'all', clear = true, band = -1) {
  ink.setTransform(scale, 0, 0, scale, 0, 0)
  if (clear) ink.clearRect(0, 0, width, height)
  const wantBand = parseBandFilter(band)
  if (wantBand === -2 || !runs || !runs.length) return
  ink.textBaseline = 'middle'
  const passes = layer === 'base' ? [false] : layer === 'overlay' ? [true] : [false, true]
  const paint = r => paintRun(ink, r, scale)
  for (const wantOverlay of passes) {
    if (wantBand >= 0) {
      for (const r of runs) {
        if (!!r.overlay !== wantOverlay || runBand(r) !== wantBand) continue
        paint(r)
      }
      continue
    }
    const info = scanRuns(runs, wantOverlay)
    if (!info.count) continue
    if (info.ordered) {
      for (const r of runs) {
        if (!!r.overlay !== wantOverlay) continue
        paint(r)
      }
    } else {
      const buckets = bucketRunsByBand(runs, wantOverlay, info)
      for (let b = info.minBand; b <= info.maxBand; b++) {
        const list = buckets[b]
        if (!list) continue
        for (const r of list) paint(r)
      }
    }
  }
}

export function readRuns(buffer, r, nr, text, nt, clips = null, clipCount = 0) {
  if (!nr || !r) return []
  const validClips = validCount(clips, clipCount, STRIDE.clip)
  const data = new DataView(buffer)
  const runs = []
  for (let i = 0; i < nr; i++) {
    const p = r + i * STRIDE.run
    const [x, y, w, h] = new Float32Array(buffer, p + RUN.rect, 4)
    const start = data.getUint32(p + RUN.byteOff, true), length = data.getUint32(p + RUN.byteLen, true)
    if (start + length > nt) throw Error('Invalid text range')
    const sizeMilli = data.getUint16(p + RUN.sizeMilli, true)
    if (sizeMilli === 0) continue
    const [red, green, blue, alpha] = new Uint8Array(buffer, p + RUN.rgba, 4)
    const rawAlign = data.getUint8(p + RUN.align)
    const banded = (rawAlign & (RUN_BANDED | RUN_CLIP_INDEX)) === (RUN_BANDED | RUN_CLIP_INDEX)
    let bounds, radii = null
    if (rawAlign & RUN_CLIP_INDEX) {
      const slot = data.getUint32(p + RUN.clip, true)
      if (banded && slot === NO_CLIP) {
        bounds = new Float32Array(4)
      } else {
        const c = readClipSlot(clips, validClips, slot)
        bounds = c.rect
        radii = c.radii
      }
    } else {
      bounds = new Float32Array(buffer, p + RUN.clip, 4).slice()
    }
    const band = banded ? (data.getUint32(p + RUN.clip + 4, true) & 0xff) : 0
    // Matches `ui_run_scale` / `ui_run_scale_y` in pkg/ui/ui_clips.h: lane 2 is X/uniform scale
    // (0 is 1:1), lane 3 is total Y scale (0 inherits lane 2).
    const rawScale = banded ? data.getFloat32(p + RUN.clip + 8, true) : 1
    const runScale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1
    const rawScaleY = banded ? data.getFloat32(p + RUN.clip + 12, true) : 0
    const runScaleY = Number.isFinite(rawScaleY) && rawScaleY > 0 ? rawScaleY : runScale
    const face = data.getUint8(p + RUN.face)
    runs.push({
      x: x + data.getFloat32(p + RUN.shift, true), y: y + data.getFloat32(p + RUN.shift + 4, true), w, h,
      bounds, radii, band,
      size: (sizeMilli / 64) * runScale,
      scaleY: runScaleY / runScale,
      face,
      weight: face === 1 ? 500 : face === 2 ? 600 : face === 3 ? 700 : face === 5 ? 300 : 400,
      align: rawAlign & 3,
      overlay: (rawAlign & RUN_OVERLAY) !== 0,
      ink: `rgba(${red},${green},${blue},${alpha / 255})`,
      text: decoder.decode(new Uint8Array(buffer, text + start, length)),
    })
  }
  return runs
}

// Converts linear-premultiplied (C_lin * a, a) loaded from an *-srgb offscreen target
// (hardware sRGB -> linear decode and [0, 1] blend clamping) into sRGB-encoded premultiplied
// (sRGB(C_lin) * a, a) as expected by WebGPU canvas alphaMode: 'premultiplied' and Canvas 2D
// drawImage. Writing directly to an *-srgb swapchain view stores sRGB(C_lin * a).