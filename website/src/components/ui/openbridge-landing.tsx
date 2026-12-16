"use client"

import * as React from "react"
import logoWhiteUrl from "../../../assets/logo-white.svg"

/* OpenBridge landing page.
   The hero is a cobalt field of live toggle switches, edge to edge. The word OPENBRIDGE is spelled
   by the switches that are on, in hand-drawn letters one switch per cell, and it flips on in a wave
   when the page appears. Switches lean towards a mouse, and press-and-drag flips them like a paint
   tool; what you flip stays flipped. The copy sits in quiet zones the board leaves empty.
   Below: OpenBridge specimens shown as live interfaces, the request pipeline as scroll steps,
   a CLI reference with the demo, and the install lifecycle. */

export type OpenBridgeLandingProps = {
  /** Minimum height of the hero. A definite length, never a percentage. */
  height?: string
  /** The word the board spells, in the letters the board knows. */
  word?: string
  /** Letter index where the second line starts when the word stacks (OPEN / BRIDGE). */
  splitAt?: number
  name?: string
  /** Repository URL used by every GitHub link. */
  repo?: string
  /** Stylesheet for the three web fonts. Pass "" to use the system fallbacks. */
  fontHref?: string
  className?: string
  style?: React.CSSProperties
}

const FONT_HREF =
  "https://fonts.googleapis.com/css2?family=Funnel+Display:wght@500;600&family=Funnel+Sans:wght@400;500&family=Martian+Mono:wght@400;500&display=swap"
const DISPLAY = "\"Funnel Display\",\"Funnel Sans\",\"Segoe UI\",system-ui,sans-serif"
const SANS = "\"Funnel Sans\",\"Segoe UI\",system-ui,sans-serif"
const MONO = "\"Martian Mono\",ui-monospace,\"SF Mono\",Menlo,Consolas,monospace"

const useIso = typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect

// #region motion
/* Pure helpers, exported so the geometry can be checked without a browser. */

export function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x
}

/** Frame-rate independent approach of cur to target, with time constant tau seconds. */
export function damp(cur: number, target: number, dt: number, tau: number): number {
  return cur + (target - cur) * (1 - Math.exp(-dt / tau))
}

export function easeInOut(t: number): number {
  const x = clamp01(t)
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2
}

/** How long one switch takes to flip, in seconds. */
export const FLIP = 0.34

/** Hand-drawn letters, 7 switches wide and 11 tall, two-switch strokes. */
export const GLYPHS: Record<string, string[]> = {
  K: ["##...##", "##..##.", "##..##.", "##.##..", "####...", "###....", "####...", "##.##..", "##..##.", "##..##.", "##...##"],
  E: ["#######", "#######", "##.....", "##.....", "######.", "######.", "##.....", "##.....", "##.....", "#######", "#######"],
  D: ["#####..", "######.", "##..###", "##...##", "##...##", "##...##", "##...##", "##...##", "##..###", "######.", "#####.."],
  H: ["##...##", "##...##", "##...##", "##...##", "#######", "#######", "##...##", "##...##", "##...##", "##...##", "##...##"],
  A: ["..###..", ".#####.", "###.###", "##...##", "##...##", "#######", "#######", "##...##", "##...##", "##...##", "##...##"],
  R: ["######.", "#######", "##...##", "##...##", "#######", "######.", "##.##..", "##..##.", "##..##.", "##...##", "##...##"],
  O: [".#####.", "##...##", "##...##", "##...##", "##...##", "##...##", "##...##", "##...##", "##...##", "##...##", ".#####."],
  P: ["######.", "#######", "##...##", "##...##", "#######", "######.", "##.....", "##.....", "##.....", "##.....", "##....."],
  N: ["##...##", "###..##", "####.##", "####.##", "##.####", "##..###", "##..###", "##...##", "##...##", "##...##", "##...##"],
  B: ["######.", "#######", "##...##", "##...##", "#######", "######.", "##...##", "##...##", "##...##", "#######", "######."],
  I: ["#######", "#######", "..###..", "..###..", "..###..", "..###..", "..###..", "..###..", "..###..", "#######", "#######"],
  G: [".#####.", "##...##", "##.....", "##.....", "##.....", "##..###", "##...##", "##...##", "##...##", "##...##", ".#####."],
}
export const GW = 7
export const GH = 11

export type Rect = { x: number; y: number; w: number; h: number }
export type BoardLayout = {
  /** Cell pitch in device pixels (a whole number) and in CSS pixels. */
  pDev: number
  pitch: number
  cols: number
  rows: number
  /** Grid origin in CSS pixels (the top-left of cell 0,0). */
  ox: number
  oy: number
  /** Letter cells, as row * cols + col. */
  lit: number[]
  /** Cells the copy keeps empty. */
  quiet: Uint8Array
  /** Bounding box of the word in CSS pixels. */
  word: Rect
  lines: number
}

/** The word as a bitmap: one line when there is room, else split over two lines (at splitAt when given). */
export function wordBitmap(word: string, lines: number, splitAt?: number): { w: number; h: number; on: [number, number][] } {
  const letters = Array.from(word.toUpperCase()).filter((ch) => GLYPHS[ch])
  const per = lines === 1 ? letters.length : splitAt && splitAt > 0 && splitAt < letters.length ? splitAt : Math.ceil(letters.length / 2)
  const rowsOf = [letters.slice(0, per), letters.slice(per)].filter((r) => r.length)
  const w = Math.max(...rowsOf.map((r) => r.length * GW + (r.length - 1)))
  const h = rowsOf.length * GH + (rowsOf.length - 1) * 2
  const on: [number, number][] = []
  rowsOf.forEach((r, li) => {
    const lw = r.length * GW + (r.length - 1)
    const x0 = Math.floor((w - lw) / 2)
    r.forEach((ch, i) => {
      GLYPHS[ch].forEach((row, y) => {
        for (let x = 0; x < GW; x++) if (row[x] === "#") on.push([x0 + i * (GW + 1) + x, li * (GH + 2) + y])
      })
    })
  })
  return { w, h, on }
}

const hit = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/** Lays the board out over a W x H hero. `quiet` are the copy's boxes in hero CSS pixels: the board leaves
    every cell that touches one empty, and the word sits in the largest free band. */
export function layoutBoard(W: number, H: number, quiet: Rect[], dpr: number, word: string, splitAt?: number): BoardLayout {
  // on phones the copy spans the column, so its quiet zones run edge to edge (no slivers of switches beside it)
  if (W < 600) quiet = quiet.map((q) => ({ x: 0, y: q.y, w: W, h: q.h }))
  // The word sits in the largest full-width band free of copy. Classifying zones by screen half breaks
  // on phones, where the stacked copy starts above the midpoint and would be mistaken for header copy.
  const intervals = quiet
    .map((q): [number, number] => [Math.max(0, q.y), Math.min(H, q.y + q.h)])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0])
  const merged: [number, number][] = []
  for (const [s, e] of intervals) {
    const lastIv = merged[merged.length - 1]
    if (lastIv && s <= lastIv[1]) lastIv[1] = Math.max(lastIv[1], e)
    else merged.push([s, e])
  }
  let bandTop = 0
  let bandBottom = H
  let bestGap = -1
  let prevEnd = 0
  for (const [s, e] of [...merged, [H, H]]) {
    if (s - prevEnd > bestGap) {
      bestGap = s - prevEnd
      bandTop = prevEnd
      bandBottom = s
    }
    prevEnd = Math.max(prevEnd, e)
  }
  if (bestGap < 40) {
    bandTop = 0
    bandBottom = H
  }
  const band = Math.max(40, bandBottom - bandTop)
  let best: { pitch: number; lines: number } = { pitch: 0, lines: 1 }
  for (const lines of [1, 2]) {
    const bm = wordBitmap(word, lines, splitAt)
    const pw = (W * (lines === 1 ? 0.9 : 0.86)) / bm.w
    const ph = band / (bm.h + 2)
    const p = Math.min(pw, ph, 34)
    // the name reads best on one line: stack it only when that makes the switches clearly bigger (phones)
    if (p > best.pitch * 1.35) best = { pitch: p, lines }
  }
  const bm = wordBitmap(word, best.lines, splitAt)
  let pDev = Math.max(6, Math.floor(best.pitch * dpr))
  // device-pixel rounding must never push the word off the sides of a narrow hero
  const maxDevByWidth = Math.floor((W * 0.96 * dpr) / bm.w)
  if (maxDevByWidth >= 6) pDev = Math.min(pDev, maxDevByWidth)
  const pitch = pDev / dpr
  const cols = Math.floor(W / pitch)
  const ox = (W - cols * pitch) / 2
  // rows are placed so the word is centred in the band, then the grid repeats up and down from it
  const wordTopWanted = bandTop + (band - bm.h * pitch) / 2
  const firstRow = Math.ceil(wordTopWanted / pitch)
  const oy = wordTopWanted - firstRow * pitch
  const rows = Math.floor((H - oy) / pitch)
  const c0 = Math.floor((cols - bm.w) / 2)
  const quietMask = new Uint8Array(cols * rows)
  const pad = pitch * 0.9
  const zones = quiet.map((q) => ({ x: q.x - pad, y: q.y - pad, w: q.w + pad * 2, h: q.h + pad * 2 }))
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const cell = { x: ox + c * pitch, y: oy + r * pitch, w: pitch, h: pitch }
      if (cell.y < 0 || zones.some((z) => hit(cell, z))) quietMask[r * cols + c] = 1
    }
  const lit: number[] = []
  for (const [x, y] of bm.on) {
    const c = c0 + x
    const r = firstRow + y
    if (c >= 0 && c < cols && r >= 0 && r < rows && !quietMask[r * cols + c]) lit.push(r * cols + c)
  }
  return {
    pDev, pitch, cols, rows, ox, oy, lit, quiet: quietMask, lines: best.lines,
    word: { x: ox + c0 * pitch, y: oy + firstRow * pitch, w: bm.w * pitch, h: bm.h * pitch },
  }
}

/** When letter cell (c, r) starts flipping on in the opening wave: left to right, a hair later per row. */
export function waveDelay(c: number, r: number, c0: number, w: number): number {
  return 0.25 + clamp01((c - c0) / Math.max(1, w)) * 1.05 + (r % 13) * 0.012
}

/** Scroll progress of a step row: 0 while its top is below 85% of the screen, 1 once it reaches 50%. */
export function stepProgress(top: number, vh: number): number {
  return clamp01((vh * 0.85 - top) / (vh * 0.35))
}

/** Copy text with the async Clipboard API, falling back to a hidden textarea on plain http. */
export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {
      /* permission denied: fall through to the legacy path */
    }
  }
  const area = document.createElement("textarea")
  area.value = text
  area.setAttribute("readonly", "")
  area.style.position = "fixed"
  area.style.opacity = "0"
  document.body.appendChild(area)
  area.select()
  const ok = document.execCommand("copy")
  area.remove()
  if (!ok) throw new Error("copy failed")
}
// #endregion

/* ---------------------------------------------------------------------------------------------------- */

const OFF_TRACK = [27, 43, 184]
const OFF_KNOB = [122, 139, 246]
const ON_TRACK = [244, 245, 250]
const ON_KNOB = [34, 54, 217]

function mix(a: number[], b: number[], t: number) {
  return "rgb(" + a.map((v, i) => Math.round(v + (b[i] - v) * t)).join(",") + ")"
}
const STEPS = 48
const TRACKS = Array.from({ length: STEPS + 1 }, (_, i) => mix(OFF_TRACK, ON_TRACK, i / STEPS))
const KNOBS = Array.from({ length: STEPS + 1 }, (_, i) => mix(OFF_KNOB, ON_KNOB, i / STEPS))

const reduced = () => typeof window !== "undefined" && !!window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches

/** Offset box of el inside host, ignoring transforms (the copy is still rising when the board is laid out). */
function boxIn(el: HTMLElement, host: HTMLElement): Rect {
  let x = 0
  let y = 0
  let n: HTMLElement | null = el
  while (n && n !== host) {
    x += n.offsetLeft
    y += n.offsetTop
    n = n.offsetParent as HTMLElement | null
  }
  return { x, y, w: el.offsetWidth, h: el.offsetHeight }
}

function Board({ hostRef, word, splitAt, armed, onReady }: { hostRef: React.RefObject<HTMLElement | null>; word: string; splitAt?: number; armed: boolean; onReady: () => void }) {
  const canvasRef = React.useRef(null as HTMLCanvasElement | null)

  React.useEffect(() => {
    const host = hostRef.current
    const cv = canvasRef.current
    // wait for the web fonts: laying the board out around fallback type makes its quiet zones jump later
    if (!host || !cv || !armed) return
    const ctx = cv.getContext("2d")
    if (!ctx) return
    const still = reduced()
    let L: BoardLayout | null = null
    let n = 0
    let on = new Uint8Array(0)
    let from = new Float32Array(0)
    let start = new Float32Array(0)
    let lean = new Float32Array(0)
    let drawn = new Float32Array(0)
    let raf = 0
    let last = performance.now()
    let clock = 0
    let opened = false
    let waveAt = -1
    let visible = true
    const ptr = { x: -1e4, y: -1e4, inside: false, fine: false }
    let stroke: { mode: number; seen: Set<number>; lx: number; ly: number } | null = null

    // the field powers up in a diagonal sweep (0 to 0.55 s) before the letters flip on
    const shownAt = (i: number) => {
      if (!L || still) return -9
      const c = i % L.cols
      return waveAt + ((c + (i - c) / L.cols) / (L.cols + L.rows)) * 0.55
    }
    const pos = (i: number) => {
      const t = clock - start[i]
      const base = t <= 0 ? from[i] : from[i] + (on[i] - from[i]) * (still ? 1 : easeInOut(t / FLIP))
      return clamp01(base + lean[i] * (on[i] ? -0.42 : 0.42))
    }

    const drawCell = (i: number, p: number, a = 1) => {
      if (!L) return
      const P = L.pDev
      const dpr = P / L.pitch
      const c = i % L.cols
      const r = (i - c) / L.cols
      const x0 = Math.round((L.ox + c * L.pitch) * dpr)
      const y0 = Math.round((L.oy + r * L.pitch) * dpr)
      ctx.clearRect(x0, y0, P, P)
      drawn[i] = p + a * 2
      if (a <= 0) return
      ctx.globalAlpha = a
      const w = Math.max(5, Math.round(P * 0.76))
      const h = Math.max(3, Math.round(P * 0.44))
      const tx = x0 + Math.round((P - w) / 2)
      const ty = y0 + Math.round((P - h) / 2)
      const rad = h / 2
      const k = Math.round(p * STEPS)
      ctx.fillStyle = TRACKS[k]
      ctx.beginPath()
      ctx.moveTo(tx + rad, ty)
      ctx.lineTo(tx + w - rad, ty)
      ctx.arc(tx + w - rad, ty + rad, rad, -Math.PI / 2, Math.PI / 2)
      ctx.lineTo(tx + rad, ty + h)
      ctx.arc(tx + rad, ty + rad, rad, Math.PI / 2, Math.PI * 1.5)
      ctx.fill()
      const inset = Math.max(1, Math.round(h * 0.13))
      const kr = rad - inset
      ctx.fillStyle = KNOBS[k]
      ctx.beginPath()
      ctx.arc(tx + rad + (w - h) * p, ty + rad, kr, 0, Math.PI * 2)
      ctx.fill()
      ctx.globalAlpha = 1
    }
    const alphaOf = (i: number) => clamp01((clock - shownAt(i)) / 0.22)

    const layout = () => {
      const W = host.clientWidth
      const H = host.clientHeight
      if (!W || !H) return
      const dpr = Math.min(3, window.devicePixelRatio || 1)
      const quiet = Array.from(host.querySelectorAll("[data-quiet]")).map((el) => boxIn(el as HTMLElement, host))
      const prev = L
      const prevOn = on
      L = layoutBoard(W, H, quiet, dpr, word, splitAt)
      cv.width = Math.round(W * dpr)
      cv.height = Math.round(H * dpr)
      cv.style.width = W + "px"
      cv.style.height = H + "px"
      cv.dataset.pitch = String(L.pitch)
      cv.dataset.word = [L.word.x, L.word.y, L.word.w, L.word.h].map((v) => v.toFixed(1)).join(",")
      n = L.cols * L.rows
      on = new Uint8Array(n)
      from = new Float32Array(n)
      start = new Float32Array(n)
      lean = new Float32Array(n)
      drawn = new Float32Array(n).fill(-1)
      const c0 = Math.round((L.word.x - L.ox) / L.pitch)
      const wCells = Math.round(L.word.w / L.pitch)
      if (waveAt < 0) waveAt = clock
      // relayouts during the opening wave (fonts arriving, the first resize) keep the wave's timing
      const waving = !still && clock < waveAt + 2
      for (const i of L.lit) {
        on[i] = 1
        if (waving) {
          const c = i % L.cols
          start[i] = waveAt + waveDelay(c, (i - c) / L.cols, c0, wCells)
        } else start[i] = -9
      }
      // a resize keeps the visitor's flips when the grid kept its shape
      if (prev && !waving && prev.cols === L.cols && prev.rows === L.rows && prev.pDev === L.pDev && prevOn.length === n) on.set(prevOn)
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, cv.width, cv.height)
      for (let i = 0; i < n; i++) if (!L.quiet[i]) drawCell(i, pos(i), alphaOf(i))
      if (!opened) {
        opened = true
        onReady()
      }
    }

    const cellAt = (x: number, y: number) => {
      if (!L) return -1
      const c = Math.floor((x - L.ox) / L.pitch)
      const r = Math.floor((y - L.oy) / L.pitch)
      if (c < 0 || r < 0 || c >= L.cols || r >= L.rows) return -1
      const i = r * L.cols + c
      return L.quiet[i] ? -1 : i
    }

    const flip = (i: number, to: number) => {
      if (i < 0 || on[i] === to) return
      from[i] = pos(i)
      lean[i] = 0
      on[i] = to
      start[i] = clock
    }

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame)
      const dt = Math.min(0.05, (now - last) / 1000)
      last = now
      clock += dt
      if (!L || !visible) return
      const R = L.pitch * 3.4
      // an ambient front crosses the board every 9 s, diagonally, and leans what it passes
      const cyc = clock % 9
      const front = still ? -1 : (cyc - 2.6) / 2.6
      const span = L.cols + L.rows
      for (let i = 0; i < n; i++) {
        if (L.quiet[i]) continue
        let target = 0
        if (!still) {
          const c = i % L.cols
          const r = (i - c) / L.cols
          if (ptr.inside && ptr.fine && !stroke) {
            const dx = L.ox + (c + 0.5) * L.pitch - ptr.x
            const dy = L.oy + (r + 0.5) * L.pitch - ptr.y
            const d = Math.sqrt(dx * dx + dy * dy) / R
            if (d < 1) target = (1 - d) * (1 - d)
          }
          if (front >= 0 && front <= 1.3) {
            const u = Math.abs((c + r) / span - front)
            if (u < 0.06) target = Math.max(target, 0.32 * (1 - u / 0.06))
          }
          if (target > 0 || lean[i] > 0.001) lean[i] = damp(lean[i], target, dt, 0.16)
          else lean[i] = 0
        }
        const p = pos(i)
        const a = alphaOf(i)
        if (Math.abs(p + a * 2 - drawn[i]) > 0.004) drawCell(i, p, a)
      }
    }

    const local = (e: PointerEvent) => {
      const b = host.getBoundingClientRect()
      return { x: e.clientX - b.left, y: e.clientY - b.top }
    }
    const isCopy = (e: PointerEvent) => !!(e.target as HTMLElement).closest("a,button,[data-quiet]")
    const onMove = (e: PointerEvent) => {
      const p = local(e)
      ptr.x = p.x
      ptr.y = p.y
      ptr.inside = true
      ptr.fine = e.pointerType === "mouse" || e.pointerType === "pen"
      if (stroke) {
        // walk the segment so a fast drag never skips cells
        const steps = Math.max(1, Math.ceil(Math.hypot(p.x - stroke.lx, p.y - stroke.ly) / ((L ? L.pitch : 10) * 0.4)))
        for (let s = 1; s <= steps; s++) {
          const i = cellAt(stroke.lx + ((p.x - stroke.lx) * s) / steps, stroke.ly + ((p.y - stroke.ly) * s) / steps)
          if (i >= 0 && !stroke.seen.has(i)) {
            stroke.seen.add(i)
            flip(i, stroke.mode)
          }
        }
        stroke.lx = p.x
        stroke.ly = p.y
      }
    }
    const onDown = (e: PointerEvent) => {
      if (isCopy(e) || e.button > 0) return
      const p = local(e)
      const i = cellAt(p.x, p.y)
      if (i < 0) return
      const mode = on[i] ? 0 : 1
      if (e.pointerType === "touch") {
        // a tap flips the cell and its four neighbours; scrolling stays the page's
        if (!L) return
        const cols = L.cols
        for (const j of [i, i - 1, i + 1, i - cols, i + cols]) if (j >= 0 && j < n && Math.abs((j % cols) - (i % cols)) <= 1 && !L.quiet[j]) flip(j, mode)
        return
      }
      stroke = { mode, seen: new Set([i]), lx: p.x, ly: p.y }
      flip(i, mode)
      try {
        host.setPointerCapture(e.pointerId)
      } catch {
        /* synthetic pointers cannot be captured */
      }
      e.preventDefault()
    }
    const onUp = () => {
      stroke = null
    }
    const onLeave = () => {
      ptr.inside = false
    }

    const ro = new ResizeObserver(() => layout())
    ro.observe(host)
    // the copy's boxes change when the web fonts swap in, and the board has to make room again
    host.querySelectorAll("[data-quiet]").forEach((el) => ro.observe(el))
    const io = new IntersectionObserver((es) => {
      visible = es[0].isIntersecting
    })
    io.observe(host)
    host.addEventListener("pointermove", onMove)
    host.addEventListener("pointerdown", onDown)
    host.addEventListener("pointerup", onUp)
    host.addEventListener("pointercancel", onUp)
    host.addEventListener("pointerleave", onLeave)
    const fonts = (document as Document & { fonts?: { ready: Promise<unknown> } }).fonts
    if (fonts) fonts.ready.then(() => layout())
    layout()
    raf = requestAnimationFrame(frame)
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      io.disconnect()
      host.removeEventListener("pointermove", onMove)
      host.removeEventListener("pointerdown", onDown)
      host.removeEventListener("pointerup", onUp)
      host.removeEventListener("pointercancel", onUp)
      host.removeEventListener("pointerleave", onLeave)
    }
  }, [hostRef, word, splitAt, armed, onReady])

  return <canvas ref={canvasRef} className="ob-board" aria-hidden="true" />
}

/* ---- shared bits for the specimens ---- */
function CopyButton({ text, label }: { text: string; label?: string }) {
  const [state, setState] = React.useState("idle")
  const timer = React.useRef(0)
  React.useEffect(() => () => window.clearTimeout(timer.current), [])
  const onCopy = () => {
    copyText(text).then(
      () => setState("done"),
      () => setState("fail"),
    )
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setState("idle"), 1400)
  }
  return (
    <button type="button" className="ob-mini" onClick={onCopy} aria-label={"Copy: " + text}>
      {state === "done" ? "Copied" : state === "fail" ? "Failed" : label || "Copy"}
    </button>
  )
}

/* ---- specimen 01: the local gateway, one command ---- */
const GATEWAY_STEPS: [string, string][] = [
  ["[gateway]", "listening 127.0.0.1:<port>"],
  ["[route]", "claude-code/opencode/big-pickle"],
  ["[stream]", "200 · SSE forwarded live"],
  ["[state]", "pin written · session 7f3a"],
]
function GatewaySpecimen() {
  const [n, setN] = React.useState(0)
  const [running, setRunning] = React.useState(false)
  const timers = React.useRef<number[]>([])
  const logRef = React.useRef<HTMLDivElement | null>(null)
  const run = () => {
    timers.current.forEach((t) => window.clearTimeout(t))
    timers.current = []
    setN(0)
    setRunning(true)
    const step = reduced() ? 40 : 460
    GATEWAY_STEPS.forEach((_, i) => {
      timers.current.push(
        window.setTimeout(() => {
          setN(i + 1)
          if (i === GATEWAY_STEPS.length - 1) setRunning(false)
        }, step * (i + 1)),
      )
    })
  }
  React.useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), [])
  React.useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [n])
  return (
    <div className="ob-spec ob-spec-card ob-gateway">
      <div className={"ob-card ob-flow-card" + (running ? " is-running" : "")}>
        <div className="ob-card-head ob-meta">
          <span>openbridge claude</span>
          <span className="ob-live">● live</span>
        </div>
        <div className="ob-flow">
          <div className="ob-node">
            <strong>Claude Code</strong>
            <span>/v1/messages</span>
          </div>
          <div className="ob-wire" aria-hidden="true">
            <i />
            <i />
          </div>
          <div className="ob-node ob-node-mid">
            <strong>127.0.0.1 proxy</strong>
            <span>translate · route · SSE</span>
          </div>
          <div className="ob-wire" aria-hidden="true">
            <i />
            <i />
          </div>
          <div className="ob-node">
            <strong>OpenCode providers</strong>
            <span>auth.json · models.dev</span>
          </div>
        </div>
        <button type="button" className="ob-mini ob-run" onClick={run} disabled={running}>
          {n > 0 ? "Run again" : "Run openbridge claude"}
        </button>
        <div className="ob-log" aria-live="polite" ref={logRef}>
          {n === 0 && <div className="ob-logline ob-dim">Press to start the gateway.</div>}
          {GATEWAY_STEPS.slice(0, n).map(([k, v]) => (
            <div className="ob-logline" key={k}>
              <span className="ob-logkey">{k}</span>
              <span>{v}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

/* ---- specimen 02: per-session model isolation ---- */
const MODELS = ["opencode/big-pickle", "nvidia/meta/llama-3.3-70b-instruct", "opencode-go/glm-5.3"]
function SessionRow({ id, model, onSwitch, wrote }: { id: string; model: string; onSwitch: () => void; wrote: boolean }) {
  return (
    <div className={"ob-session" + (wrote ? " is-write" : "")}>
      <div className="ob-session-id ob-meta">
        <span>{id}</span>
        <button type="button" className="ob-mini" onClick={onSwitch} aria-label={"Switch model for " + id}>
          Switch model
        </button>
      </div>
      <code className="ob-model">{model}</code>
    </div>
  )
}
function SessionsSpecimen() {
  const [a, setA] = React.useState(0)
  const [b, setB] = React.useState(2)
  const [wrote, setWrote] = React.useState("")
  const timer = React.useRef(0)
  React.useEffect(() => () => window.clearTimeout(timer.current), [])
  const bump = (which: string) => {
    setWrote(which)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setWrote(""), 900)
  }
  return (
    <div className="ob-spec ob-spec-card ob-sessions">
      <div className="ob-card">
        <div className="ob-card-head ob-meta">
          <span>~/.cache/openbridge/state.json</span>
          <span className="ob-live">2 sessions</span>
        </div>
        <SessionRow
          id="Session A · 7f3a"
          model={MODELS[a]}
          wrote={wrote === "a"}
          onSwitch={() => {
            setA((x) => (x + 1) % MODELS.length)
            bump("a")
          }}
        />
        <SessionRow
          id="Session B · c21d"
          model={MODELS[b]}
          wrote={wrote === "b"}
          onSwitch={() => {
            setB((x) => (x + 1) % MODELS.length)
            bump("b")
          }}
        />
        <p className="ob-note ob-meta">Each pick is written under its own session id. Switching A never touches B.</p>
      </div>
    </div>
  )
}

/* ---- specimen 03: silent failover ---- */
const PROVIDERS = [
  { name: "opencode-go", model: "glm-5.3" },
  { name: "nvidia", model: "meta/llama-3.3-70b-instruct" },
  { name: "opencode", model: "big-pickle" },
]
function FailoverSpecimen() {
  const [failed, setFailed] = React.useState(false)
  const logRef = React.useRef<HTMLDivElement | null>(null)
  React.useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [failed])
  return (
    <div className="ob-spec ob-spec-card ob-failover">
      <div className="ob-card">
        <div className="ob-card-head ob-meta">
          <span>route</span>
          <span className={"ob-live" + (failed ? " is-warn" : "")}>{failed ? "failover → nvidia" : "● route healthy"}</span>
        </div>
        <div className="ob-providers">
          {PROVIDERS.map((p, i) => {
            const down = failed && i === 0
            const active = failed ? i === 1 : i === 0
            const state = down ? "401" : active ? "200" : "idle"
            return (
              <div className={"ob-provider" + (down ? " is-down" : active ? " is-active" : "")} key={p.name}>
                <span className="ob-pdot" aria-hidden="true" />
                <span className="ob-pname">{p.name}</span>
                <span className="ob-pmodel">{p.model}</span>
                <span className="ob-pstate">{state}</span>
              </div>
            )
          })}
        </div>
        <button type="button" className="ob-mini ob-run" onClick={() => setFailed((x) => !x)}>
          {failed ? "Reset route" : "Simulate expired key"}
        </button>
        <div className="ob-log" aria-live="polite" ref={logRef}>
          <div className="ob-logline">
            <span className="ob-logkey">[route]</span>
            <span>session 7f3a → opencode-go / glm-5.3</span>
          </div>
          {failed ? (
            <>
              <div className="ob-logline">
                <span className="ob-logkey">[route]</span>
                <span>opencode-go → 401 · marked invalid</span>
              </div>
              <div className="ob-logline">
                <span className="ob-logkey">[route]</span>
                <span>failover → nvidia / meta/llama-3.3-70b-instruct</span>
              </div>
              <div className="ob-logline">
                <span className="ob-logkey">[state]</span>
                <span>pin healed · session 7f3a → nvidia</span>
              </div>
              <div className="ob-logline">
                <span className="ob-logkey">[tui]</span>
                <span>stderr clean · no corruption</span>
              </div>
            </>
          ) : (
            <div className="ob-logline">
              <span className="ob-logkey">[route]</span>
              <span>/v1/messages 200 · 1.2s</span>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}


const STEPS_COPY: [string, string][] = [
  ["Detect", "Finds your OpenCode binary, auth.json, opencode.json[c], the models cache and the claude executable."],
  ["Translate", "Turns Anthropic /v1/messages into OpenAI chat completions, including tool schemas, tool-call repair and SSE frames."],
  ["Stream", "Forwards the foreground stream live. A truncated stream recovers through a local opencode serve session before an error is shown."],
  ["Restore", "Pins each session's /model pick in ~/.cache/openbridge/state.json; --resume brings it back and the proxy exits with Claude Code."],
]

const CLI_ROWS: [string, string][] = [
  ["openbridge claude", "Launch Claude Code through the local OpenBridge gateway"],
  ["openbridge --list", "List all discovered OpenCode providers and models"],
  ["openbridge --model <id> claude", "Start a session with an explicit model"],
  ["openbridge claude --resume", "Resume a session and restore its isolated /model pick"],
  ["openbridge --verbose claude", "Stream routing/translation logs to stderr without touching the TUI"],
  ["openbridge --version", "Print the installed OpenBridge version"],
]

const INSTALL_ROWS: [string, string][] = [
  ["Try without installing (npx)", "npx github:d-kavinraja/openbridge claude"],
  ["Install globally", "npm install -g github:d-kavinraja/openbridge"],
  ["Local clone & link", "git clone https://github.com/d-kavinraja/openbridge.git && cd openbridge && npm install && npm link --force"],
  ["Update (global or npx)", "npm install -g github:d-kavinraja/openbridge"],
  ["Uninstall (global)", "npm uninstall -g openbridge"],
  ["Uninstall (local clone)", "npm unlink -g openbridge"],
]

const FAQ: { q: string; a: React.ReactNode }[] = [
  {
    q: "“No connected providers”",
    a: <>OpenCode has no credential yet. Run <code>opencode auth login</code>, then <code>openbridge --list</code>. A provider environment variable such as <code>OPENROUTER_API_KEY</code> also counts.</>,
  },
  {
    q: "401 or 403 from a provider",
    a: <>Refresh the credential with <code>opencode auth login</code>, or start on another provider with <code>openbridge --provider &lt;name&gt; claude</code>. During a session the proxy fails over silently and heals the session pin.</>,
  },
  {
    q: "The /model list is empty",
    a: <>The session must be launched through OpenBridge. Run <code>openbridge claude</code>; a hand-set <code>ANTHROPIC_BASE_URL</code> has no local proxy to serve the catalog.</>,
  },
  {
    q: "“Claude Code CLI not found”",
    a: <>Install it with <code>npm i -g @anthropic-ai/claude-code</code>, or point OpenBridge at the binary with <code>CLAUDE_PATH=/absolute/path/to/claude</code>.</>,
  },
  {
    q: "Resume doesn't restore my model",
    a: <>Use <code>openbridge claude --resume</code> from the terminal. Claude Code's in-session <code>/resume</code> uses a background daemon that cannot reach the local gateway.</>,
  },
  {
    q: "Windows prints DEP0190",
    a: <>OpenBridge never combines an args array with <code>shell: true</code>; Windows shims go through <code>cmd.exe /d /s /c</code>. If it appears, a wrapper around OpenBridge prints it. Node 20+ is required.</>,
  },
]

/* ---- closing CTA: giant underlined action, command, cascade ---- */
function ClosingCta() {
  const cmd = "npx github:d-kavinraja/openbridge claude"
  const [copied, setCopied] = React.useState(false)
  const timer = React.useRef(0)
  React.useEffect(() => () => window.clearTimeout(timer.current), [])
  const onCopy = () => {
    copyText(cmd).then(
      () => {
        setCopied(true)
        window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setCopied(false), 1600)
      },
      () => {},
    )
  }
  return (
    <>
      <button type="button" className="ob-mail ob-mail-btn" onClick={onCopy} data-ob-reveal aria-label="Copy the npx command">
        openbridge.
      </button>
      <div className="ob-command" data-ob-reveal>
        <button type="button" className="ob-command-cta" onClick={onCopy}>
          {cmd}
        </button>
        <span className={"ob-copied ob-meta" + (copied ? " is-on" : "")} role="status" aria-live="polite">
          Copied!
        </span>
      </div>
    </>
  )
}

function CascadeRow() {
  const [flipped, setFlipped] = React.useState<Record<number, boolean>>({})
  return (
    <div className="ob-row" data-ob-reveal aria-hidden="true">
      {Array.from({ length: 22 }, (_, i) => {
        const forced = flipped[i]
        return (
          <button
            type="button"
            tabIndex={-1}
            key={i}
            className={"ob-sw ob-sw-s" + (forced === true ? " is-on" : forced === false ? " is-off" : "")}
            style={{ "--i": i } as React.CSSProperties}
            onClick={() => setFlipped((f) => ({ ...f, [i]: !(f[i] ?? true) }))}
          >
            <span className="ob-sw-knob" />
          </button>
        )
      })}
    </div>
  )
}

export default function OpenBridgeLanding({
  height = "100svh",
  word = "OPENBRIDGE",
  splitAt = 4,
  name = "openbridge",
  repo = "https://github.com/d-kavinraja/openbridge",
  fontHref = FONT_HREF,
  className,
  style,
}: OpenBridgeLandingProps) {
  const rootRef = React.useRef(null as HTMLDivElement | null)
  const heroRef = React.useRef(null as HTMLElement | null)
  const [ready, setReady] = React.useState(false)
  const [fontsOk, setFontsOk] = React.useState(!fontHref)
  // the board waits for the three faces (or 1.6 s at most), so it is laid out once, around the real type
  React.useEffect(() => {
    if (fontsOk) return
    const t = window.setTimeout(() => setFontsOk(true), 1600)
    return () => window.clearTimeout(t)
  }, [fontsOk])
  // safety net: never leave the hero copy hidden if the board cannot mount
  React.useEffect(() => {
    if (ready) return
    const t = window.setTimeout(() => setReady(true), 2200)
    return () => window.clearTimeout(t)
  }, [ready])
  const onFonts = React.useCallback(() => {
    const f = (document as Document & { fonts?: { load: (s: string) => Promise<unknown> } }).fonts
    if (!f) return setFontsOk(true)
    Promise.all(["600 40px \"Funnel Display\"", "400 17px \"Funnel Sans\"", "400 13px \"Martian Mono\""].map((x) => f.load(x))).then(
      () => setFontsOk(true),
      () => setFontsOk(true),
    )
  }, [])
  const onReady = React.useCallback(() => setReady(true), [])

  // keep hero right card same height as left card on desktop row layout
  useIso(() => {
    const root = rootRef.current
    if (!root) return
    const h1 = root.querySelector(".ob-h1") as HTMLElement | null
    const side = root.querySelector(".ob-side") as HTMLElement | null
    const copy = root.querySelector(".ob-copy") as HTMLElement | null
    if (!h1 || !side || !copy) return
    const sync = () => {
      side.style.height = ""
      side.style.justifyContent = ""
      side.style.gap = ""
      if (getComputedStyle(copy).flexDirection !== "row") return
      const h = h1.getBoundingClientRect().height
      const natural = side.getBoundingClientRect().height
      if (h <= 0) return
      if (natural <= h + 8) {
        side.style.height = h + "px"
        side.style.justifyContent = "space-between"
        side.style.gap = "0px"
      }
    }
    const ro = new ResizeObserver(() => sync())
    ro.observe(h1)
    ro.observe(side)
    window.addEventListener("resize", sync)
    const fonts = (document as Document & { fonts?: { ready: Promise<unknown> } }).fonts
    if (fonts) fonts.ready.then(() => sync())
    sync()
    return () => {
      ro.disconnect()
      window.removeEventListener("resize", sync)
    }
  }, [])

  // reveal sections as they arrive
  useIso(() => {
    const root = rootRef.current
    if (!root) return
    const els = Array.from(root.querySelectorAll("[data-ob-reveal]"))
    if (reduced() || !("IntersectionObserver" in window)) {
      els.forEach((el) => el.classList.add("is-in"))
      return
    }
    const io = new IntersectionObserver(
      (es) => {
        for (const e of es)
          if (e.isIntersecting) {
            e.target.classList.add("is-in")
            io.unobserve(e.target)
          }
      },
      { rootMargin: "0px 0px -12% 0px" },
    )
    els.forEach((el) => io.observe(el))
    return () => io.disconnect()
  }, [])

  // the steps unfold and switch on with scroll (damped, so a fling still reads)
  React.useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const rows = Array.from(root.querySelectorAll(".ob-step")) as HTMLElement[]
    const cur = rows.map(() => 0)
    const shown = rows.map(() => 0)
    const still = reduced()
    let raf = 0
    let last = performance.now()
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick)
      const dt = Math.min(0.05, (now - last) / 1000)
      last = now
      const vh = window.innerHeight
      rows.forEach((row, i) => {
        const b = row.getBoundingClientRect()
        if (b.top > vh * 1.5 && cur[i] === 0) return
        const target = stepProgress(b.top, vh)
        let next = still ? target : damp(cur[i], target, dt, 0.45)
        if (Math.abs(next - target) < 0.002) next = target
        cur[i] = next
        // write only real changes; the snap above guarantees the last write is the target itself
        if (Math.abs(next - shown[i]) > 0.0005 || (next === target && shown[i] !== target)) {
          shown[i] = next
          row.style.setProperty("--p", next.toFixed(4))
        }
      })
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [])

  const vars = {
    "--ob-display": DISPLAY,
    "--ob-sans": SANS,
    "--ob-mono": MONO,
    ...style,
  } as React.CSSProperties

  return (
    <div ref={rootRef} className={"ob-root" + (ready ? " is-ready" : "") + (className ? " " + className : "")} style={vars}>
      <style>{CSS}</style>
      {fontHref && <link rel="stylesheet" href={fontHref} onLoad={onFonts} onError={() => setFontsOk(true)} />}

      <section ref={heroRef} className="ob-hero" style={{ minHeight: height }} id="top">
        <Board hostRef={heroRef} word={word} splitAt={splitAt} armed={fontsOk} onReady={onReady} />
        <header className="ob-head">
          <a className="ob-logo ob-in" href="#top" data-quiet style={{ "--d": "0.1s" } as React.CSSProperties}>
            <img className="ob-logo-img" src={logoWhiteUrl} alt="openbridge" />
          </a>
          <nav className="ob-nav ob-in" aria-label="Sections" data-quiet style={{ "--d": "0.2s" } as React.CSSProperties}>
            <a href="#bridge">How it works</a>
            <a href="#capabilities">Capabilities</a>
            <a href="#cli">CLI</a>
            <a href="#install">Install</a>
            <a href={repo} target="_blank" rel="noreferrer">
              GitHub
            </a>
          </nav>
        </header>
        <div className="ob-copy">
          <h1 className="ob-h1" data-quiet>
            <span className="ob-vh">{name}, </span>
            <span className="ob-line ob-in" style={{ "--d": "1.15s" } as React.CSSProperties}>
              Your OpenCode models.
            </span>
            <span className="ob-line ob-in" style={{ "--d": "1.5s" } as React.CSSProperties}>
              Inside Claude Code.
            </span>
          </h1>
          <div className="ob-side" data-quiet>
            <p className="ob-lede ob-in" style={{ "--d": "1.3s" } as React.CSSProperties}>
              OpenBridge starts a short-lived local proxy, points Claude Code at it, and tears it down when Claude Code exits. Every provider connected in OpenCode shows up in <code>/model</code>.            </p>
            <div className="ob-hero-actions ob-in" style={{ "--d": "1.5s" } as React.CSSProperties}>
              <a className="ob-cta" href="#install">
                Get started
              </a>
              <a className="ob-ghost" href={repo} target="_blank" rel="noreferrer">
                View on GitHub
              </a>
            </div>
          </div>
        </div>
      </section>

      <main className="ob-page">
        <section className="ob-work" id="capabilities" aria-label="Capabilities">
          <article className="ob-project" data-ob-reveal>
            <div className="ob-ptext">
              <p className="ob-meta ob-kicker">01 · Architecture · Local Gateway</p>
              <h2 className="ob-h2">A local bridge that answers in one command.</h2>
              <p className="ob-body">Claude Code talks to an ephemeral 127.0.0.1 proxy; the proxy translates, routes and streams to the providers OpenCode already knows. Run it.</p>
            </div>
            <GatewaySpecimen />
          </article>

          <article className="ob-project is-flip" data-ob-reveal>
            <div className="ob-ptext">
              <p className="ob-meta ob-kicker">02 · Routing · Per-Session Isolation</p>
              <h2 className="ob-h2">Every terminal session keeps its own model.</h2>
              <p className="ob-body">Switch models in Session A and Session B independently: each pick is pinned per Claude Code session id, so neither overwrites the other. Try both.</p>
            </div>
            <SessionsSpecimen />
          </article>

          <article className="ob-project" data-ob-reveal>
            <div className="ob-ptext">
              <p className="ob-meta ob-kicker">03 · Resilience · Silent Failover</p>
              <h2 className="ob-h2">Expired keys fail over without breaking the TUI.</h2>
              <p className="ob-body">A 401 or 403 marks that provider invalid for the process, reroutes the request, and heals the stale pin. Background calls buffer (free lane, then opencode serve), so stderr never corrupts the TUI.</p>
            </div>
            <FailoverSpecimen />
          </article>

        </section>

        <section className="ob-process" id="bridge" aria-labelledby="ob-process-h">
          <h2 className="ob-h2 ob-process-h" id="ob-process-h" data-ob-reveal>
            From prompt to answer, then back to nothing.
          </h2>
          <ol className="ob-steps">
            {STEPS_COPY.map(([t, d], i) => (
              <li className="ob-step" key={t} style={{ "--p": 0 } as React.CSSProperties}>
                <span className="ob-sw" aria-hidden="true">
                  <span className="ob-sw-knob" />
                </span>
                <span className="ob-num ob-meta">{String(i + 1).padStart(2, "0")}</span>
                <h3 className="ob-step-t">{t}</h3>
                <p className="ob-step-d ob-body">{d}</p>
              </li>
            ))}
          </ol>
        </section>

        <section className="ob-cli" id="cli" aria-labelledby="ob-cli-h">
          <h2 className="ob-h2 ob-process-h" id="ob-cli-h" data-ob-reveal>
            Every flag, one command away.
          </h2>
          <div className="ob-duo">
            <article className="ob-panel" data-ob-reveal>
              <header className="ob-panel-head">
                <h3 className="ob-panel-title">CLI Commands &amp; Flags</h3>
                <p className="ob-meta">Control OpenBridge directly from your terminal</p>
              </header>
              {CLI_ROWS.map(([cmd, desc]) => (
                <div className="ob-prow" key={cmd}>
                  <span className="ob-prow-desc">{desc}</span>
                  <span className="ob-prow-line">
                    <code>{cmd}</code>
                    <CopyButton text={cmd} />
                  </span>
                </div>
              ))}
              <p className="ob-callout ob-meta">
                Flags before <code>claude</code> configure OpenBridge; everything after <code>claude</code> passes directly to Claude Code. <code>-p</code> means <code>--provider</code> before it and print mode after it.
              </p>
            </article>

            <article className="ob-panel" data-ob-reveal>
              <header className="ob-panel-head">
                <h3 className="ob-panel-title">Installation &amp; Lifecycle</h3>
                <p className="ob-meta">Run instantly via GitHub or manage a local install</p>
              </header>
              {INSTALL_ROWS.map(([label, cmd]) => (
                <div className="ob-prow" key={label}>
                  <span className="ob-prow-desc">{label}</span>
                  <span className="ob-prow-line">
                    <code>{cmd}</code>
                    <CopyButton text={cmd} />
                  </span>
                </div>
              ))}
            </article>
          </div>

          <div className="ob-faq" data-ob-reveal>
            {FAQ.map(({ q, a }) => (
              <details key={q}>
                <summary>{q}</summary>
                <p>{a}</p>
              </details>
            ))}
          </div>
          <nav className="ob-doclinks" aria-label="Documentation" data-ob-reveal>
            <a href={repo + "/blob/main/docs/architecture.md"} target="_blank" rel="noreferrer">docs/architecture.md ↗</a>
            <a href={repo + "/blob/main/docs/troubleshooting.md"} target="_blank" rel="noreferrer">docs/troubleshooting.md ↗</a>
            <a href={repo + "/blob/main/docs/installation.md"} target="_blank" rel="noreferrer">docs/installation.md ↗</a>
            <a href={repo} target="_blank" rel="noreferrer">GitHub repository ↗</a>
          </nav>
        </section>

        <section className="ob-contact" id="install" aria-labelledby="ob-contact-h">
          <h2 className="ob-h2" id="ob-contact-h" data-ob-reveal>
            Ready to bridge every OpenCode provider and connector into Claude Code?
          </h2>
          <p className="ob-meta ob-contact-meta" data-ob-reveal>
            Node.js 20+ · <code>opencode auth login</code> · Claude Code CLI
          </p>
          <ClosingCta />
          <CascadeRow />
        </section>
      </main>

      <footer className="ob-foot">
        <span className="ob-meta">© 2026 openbridge contributors · MIT</span>
        <nav className="ob-foot-nav ob-meta" aria-label="Footer">
          <a href="#bridge">How it works</a>
          <a href="#cli">CLI</a>
          <a href={repo + "/blob/main/docs/installation.md"} target="_blank" rel="noreferrer">Installation</a>
          <a href={repo} target="_blank" rel="noreferrer">GitHub</a>
          <a href="#top">Back to top</a>
        </nav>
      </footer>
    </div>
  )
}

/* Four type sizes on the whole page: 13 (mono meta), 17 (body), the heading size and the closing address. */
const CSS =
  ".ob-root{--ob-cobalt:#2236d9;--ob-ink:#0d1030;--ob-paper:#eef0f6;--ob-white:#f4f5fa;--ob-soft:#4a4f72;--ob-line:rgba(13,16,48,.14);--ob-g:clamp(16px,3.4vw,52px);--ob-f1:13px;--ob-f2:17px;--ob-f3:clamp(28px,3.5vw,52px);--ob-f4:clamp(30px,8.2vw,132px);--ob-ease:cubic-bezier(.22,1,.36,1);box-sizing:border-box;width:100%;position:relative;background:var(--ob-paper);color:var(--ob-ink);font-family:var(--ob-sans);font-size:var(--ob-f2);line-height:1.5;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}" +
  ".ob-root *,.ob-root *::before,.ob-root *::after{box-sizing:border-box}" +
  ".ob-root :where(a,button){color:inherit;font:inherit;text-decoration:none;background:none;border:0;padding:0;margin:0;cursor:pointer}" +
  ".ob-root :where(h1,h2,h3,p,ol,li,figure,figcaption){margin:0;padding:0;font:inherit;list-style:none}" +
  ".ob-root :where(code){font-family:var(--ob-mono)}" +
  ".ob-vh{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}" +
  ".ob-meta{font-family:var(--ob-mono);font-size:var(--ob-f1);line-height:1.5;letter-spacing:0;font-variant-numeric:tabular-nums}" +
  ".ob-body{font-size:var(--ob-f2);color:var(--ob-soft);max-width:38ch;text-wrap:pretty}" +
  ".ob-h2{font-family:var(--ob-display);font-weight:600;font-size:var(--ob-f3);line-height:1.04;letter-spacing:-.02em;text-wrap:balance}" +
  /* hero */
  ".ob-hero{position:relative;display:grid;grid-template-rows:auto 1fr auto;padding:clamp(14px,2.2vw,28px) var(--ob-g) 56px;background:var(--ob-cobalt);color:var(--ob-white);overflow:hidden;cursor:crosshair;touch-action:pan-y;user-select:none;-webkit-user-select:none}" +
  ".ob-board{position:absolute;left:0;top:0;display:block;max-width:none;pointer-events:none}" +
  ".ob-head{position:relative;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:2px 16px}" +
  ".ob-logo{display:inline-flex;align-items:center;gap:10px;font-family:var(--ob-display);font-weight:600;font-size:var(--ob-f2);line-height:1;padding:8px 0;cursor:pointer}" +
  ".ob-logo-img{display:block;width:auto;height:clamp(34px,4vw,52px);flex:none}" +
  ".ob-nav{display:flex;flex-wrap:wrap;gap:2px clamp(14px,2.2vw,32px);font-family:var(--ob-mono);font-size:var(--ob-f1);cursor:default}" +
  ".ob-nav a{padding:8px 0;cursor:pointer;background:linear-gradient(currentColor,currentColor) left calc(100% - 4px)/0 1px no-repeat;transition:background-size .35s var(--ob-ease)}" +
  ".ob-copy{grid-row:3;position:relative;display:flex;justify-content:space-between;align-items:flex-end;gap:24px clamp(24px,5vw,96px);cursor:default}" +
  ".ob-h1{flex:0 0 auto;font-family:var(--ob-display);font-weight:600;font-size:var(--ob-f3);line-height:1.04;letter-spacing:-.02em}" +
  ".ob-line{display:block;white-space:nowrap}" +
  ".ob-side{flex:1 1 56ch;max-width:92ch;min-width:30ch;display:flex;flex-direction:column;align-items:flex-start;justify-content:flex-start;gap:12px}" +
  ".ob-lede{font-size:var(--ob-f2);line-height:1.45;color:var(--ob-white);text-wrap:pretty}" +
  ".ob-lede code{background:rgba(13,16,48,.28);border-radius:5px;padding:.08em .34em}" +
  ".ob-hero-actions{display:flex;flex-wrap:wrap;align-items:center;gap:12px 20px}" +
  ".ob-ghost{font-family:var(--ob-mono);font-size:var(--ob-f1);padding:8px 0;background:linear-gradient(currentColor,currentColor) left calc(100% - 4px)/0 1px no-repeat;transition:background-size .35s var(--ob-ease)}" +
  ".ob-cta{display:inline-flex;align-items:center;justify-content:center;min-height:48px;padding:0 24px;border-radius:999px;background:var(--ob-white);color:var(--ob-ink);font-weight:500;font-size:var(--ob-f2);transition:transform .3s var(--ob-ease),background-color .3s}" +
  ".ob-cta:active{transform:scale(.97)}" +
  ".ob-root :where(a,button):focus-visible{outline:2px solid currentColor;outline-offset:4px;border-radius:6px}" +
  /* hero arrival: copy rises after the board has spelled the name */
  ".ob-in{opacity:0;translate:0 16px;transition:opacity .9s var(--ob-ease),translate .9s var(--ob-ease);transition-delay:var(--d,0s)}" +
  ".ob-root.is-ready .ob-in{opacity:1;translate:0 0}" +
  /* 21st's preview frame covers the top-left corner: on short, narrow-ish frames the logo joins the nav at the right */
  "@media (max-height:520px) and (min-width:560px){.ob-head{justify-content:flex-end;gap:clamp(18px,3vw,40px)}}" +
  "@media (max-width:420px){.ob-nav{gap:12px}}" +
  "@media (max-width:900px){.ob-copy{flex-direction:column;align-items:flex-start}.ob-side{flex:none;width:100%;min-width:0}}" +
  "@media (max-width:599px){.ob-copy{flex-direction:column;align-items:flex-start}.ob-side{flex:none;width:100%;min-width:0}.ob-line{white-space:normal}}" +
  /* page */
  ".ob-page{padding:0 var(--ob-g)}" +
  ".ob-work{display:grid;gap:clamp(64px,9vw,140px);padding:clamp(72px,10vw,160px) 0}" +
  ".ob-project{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);align-items:center;gap:clamp(28px,5vw,96px)}" +
  ".ob-project.is-flip .ob-ptext{order:2}" +
  ".ob-ptext{display:grid;gap:16px;justify-items:start}" +
  ".ob-kicker{color:var(--ob-cobalt);text-transform:uppercase;letter-spacing:.08em}" +
  ".ob-credit{color:var(--ob-cobalt);padding-top:12px;border-top:1px solid var(--ob-line);min-width:min(100%,24ch)}" +
  ".ob-spec{position:relative;display:flex;align-items:center;justify-content:center;aspect-ratio:7/5;border-radius:clamp(18px,2vw,28px);background-color:var(--ob-cobalt);background-image:radial-gradient(circle,rgba(122,139,246,.42) 0 3px,transparent 3.6px);background-size:27px 27px;background-position:center;padding:clamp(24px,3.5vw,36px);box-sizing:border-box;width:100%;overflow:hidden}" +
  ".ob-spec-card{aspect-ratio:auto}" +
  ".ob-root [data-ob-reveal]{opacity:0;translate:0 24px;transition:opacity 1s var(--ob-ease),translate 1s var(--ob-ease)}" +
  ".ob-root [data-ob-reveal].is-in{opacity:1;translate:0 0}" +
  ".ob-project .ob-spec{opacity:0;translate:0 32px;transition:opacity 1s var(--ob-ease) .18s,translate 1s var(--ob-ease) .18s}" +
  ".ob-project.is-in .ob-spec{opacity:1;translate:0 0}" +
  /* specimens: floating white card on the dotted cobalt field */
  ".ob-card{position:relative;width:100%;height:100%;max-width:100%;margin:0;min-width:0;display:flex;flex-direction:column;justify-content:space-between;gap:12px;padding:20px;border-radius:16px;box-sizing:border-box;background:var(--ob-white);color:var(--ob-ink);box-shadow:0 1px 0 rgba(255,255,255,.4) inset,0 24px 48px -20px rgba(6,10,60,.55)}" +
  ".ob-card-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:2px 10px;color:var(--ob-soft)}" +
  ".ob-card-head span{min-width:0;overflow-wrap:anywhere}" +
  ".ob-live{color:var(--ob-cobalt);font-weight:500;white-space:nowrap}" +
  ".ob-live.is-warn{color:var(--ob-soft)}" +
  ".ob-mini{display:inline-flex;align-items:center;justify-content:center;min-height:32px;padding:5px 12px;border-radius:999px;background:var(--ob-cobalt);color:var(--ob-white);font-family:var(--ob-mono);font-size:var(--ob-f1);font-weight:500;white-space:nowrap;transition:transform .25s var(--ob-ease),background-color .25s var(--ob-ease)}" +
  ".ob-mini:active{transform:scale(.97)}" +
  ".ob-mini[disabled]{opacity:.55;cursor:default}" +
  /* gateway flow */
  ".ob-flow{display:grid;gap:4px}" +
  ".ob-node{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:2px 10px;padding:8px 12px;border:1px solid var(--ob-line);border-radius:10px;font-family:var(--ob-mono);font-size:var(--ob-f1)}" +
  ".ob-node strong{font-family:var(--ob-sans);font-weight:500;font-size:var(--ob-f2);line-height:1.25}" +
  ".ob-node span{color:var(--ob-soft);text-align:right}" +
  ".ob-node-mid{border-color:var(--ob-cobalt);background:rgba(34,54,217,.06)}" +
  ".ob-wire{position:relative;height:10px;margin-left:22px;border-left:1px dashed rgba(13,16,48,.28)}" +
  ".ob-wire i{position:absolute;left:-3px;top:0;width:5px;height:5px;border-radius:50%;background:var(--ob-cobalt);opacity:0}" +
  ".ob-flow-card.is-running .ob-wire i{animation:ob-drop 1s linear infinite}" +
  ".ob-flow-card.is-running .ob-wire i:nth-child(2){animation-delay:.5s}" +
  "@keyframes ob-drop{0%{opacity:0;translate:0 0}20%{opacity:1}100%{opacity:0;translate:0 10px}}" +
  ".ob-log{display:grid;gap:2px;align-content:start;padding:10px 12px;border-radius:10px;background:var(--ob-ink);color:rgba(244,245,250,.78);font-family:var(--ob-mono);font-size:var(--ob-f1);line-height:1.65;height:132px;overflow-y:auto;scrollbar-width:thin}" +
  ".ob-logline{display:flex;gap:8px;white-space:pre-wrap;overflow-wrap:anywhere;animation:ob-fade .3s var(--ob-ease) both}" +
  ".ob-logkey{color:#8d9bff;flex:none}" +
  ".ob-dim{color:rgba(244,245,250,.55)}" +
  "@keyframes ob-fade{from{opacity:0;translate:0 4px}to{opacity:1;translate:0 0}}" +
  /* sessions */
  ".ob-session{display:grid;gap:6px;padding:10px 12px;border:1px solid var(--ob-line);border-radius:10px;transition:border-color .3s,background-color .3s}" +
  ".ob-session.is-write{border-color:var(--ob-cobalt);background:rgba(34,54,217,.05)}" +
  ".ob-session-id{display:flex;align-items:center;justify-content:space-between;gap:10px;color:var(--ob-soft)}" +
  ".ob-model{display:block;font-family:var(--ob-mono);font-size:var(--ob-f1);color:var(--ob-ink);overflow-wrap:anywhere}" +
  ".ob-note{color:var(--ob-soft)}" +
  /* providers */
  ".ob-providers{display:grid;border-top:1px solid var(--ob-line)}" +
  ".ob-provider{display:flex;align-items:center;gap:8px;padding:8px 0;border-bottom:1px solid var(--ob-line);font-family:var(--ob-mono);font-size:var(--ob-f1)}" +
  ".ob-pdot{width:7px;height:7px;border-radius:50%;background:var(--ob-line);flex:none}" +
  ".ob-provider.is-active .ob-pdot{background:var(--ob-cobalt)}" +
  ".ob-provider.is-down .ob-pdot{opacity:.4}" +
  ".ob-provider.is-down .ob-pname,.ob-provider.is-down .ob-pmodel{color:var(--ob-soft);text-decoration:line-through}" +
  ".ob-pname{font-weight:500}" +
  ".ob-pmodel{min-width:0;flex:1;color:var(--ob-soft);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;overflow-wrap:normal}" +
  ".ob-pstate{margin-left:auto;color:var(--ob-soft)}" +
  ".ob-provider.is-active .ob-pstate{color:var(--ob-cobalt);font-weight:500}" +
  /* install rows */
  ".ob-cmd{display:grid;gap:4px;padding:9px 10px;border:1px solid var(--ob-line);border-radius:10px;background:var(--ob-white)}" +
  ".ob-cmd-top{display:flex;align-items:center;justify-content:space-between;gap:8px;color:var(--ob-soft)}" +
  ".ob-cmd-code{display:block;font-family:var(--ob-mono);font-size:var(--ob-f1);line-height:1.6;color:var(--ob-ink);overflow-wrap:anywhere}" +
  ".ob-cmd .ob-mini{min-height:26px;padding:3px 10px;background:var(--ob-ink);min-width:calc(6ch + 20px)}" +
  /* CLI */
  ".ob-cli{padding:clamp(24px,4vw,64px) 0 0;border-top:1px solid var(--ob-line)}" +
  ".ob-duo{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:stretch;grid-auto-rows:1fr;gap:clamp(18px,2.6vw,32px)}" +
  ".ob-panel{display:flex;flex-direction:column;height:100%;padding:clamp(18px,2.4vw,26px);border:1px solid var(--ob-line);border-radius:18px;background:#fff;color:var(--ob-ink);min-width:0}" +
  ".ob-panel-head{display:grid;gap:4px;padding-bottom:clamp(12px,1.6vw,18px);border-bottom:1px solid var(--ob-line)}" +
  ".ob-panel-title{font-family:var(--ob-display);font-weight:600;font-size:var(--ob-f2);line-height:1.2;letter-spacing:-.01em}" +
  ".ob-panel-head .ob-meta{color:var(--ob-soft)}" +
  ".ob-prow{display:grid;gap:6px;padding:11px 0;border-bottom:1px solid var(--ob-line);min-width:0}" +
  ".ob-prow-desc{font-family:var(--ob-sans);font-size:var(--ob-f1);line-height:1.5;color:var(--ob-soft)}" +
  ".ob-prow-line{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;min-width:0}" +
  ".ob-prow-line code{flex:1;min-width:0;font-family:var(--ob-mono);font-size:var(--ob-f1);line-height:1.6;color:var(--ob-ink);overflow-wrap:anywhere}" +
  ".ob-prow .ob-mini{min-height:28px;padding:4px 11px;background:transparent;color:var(--ob-ink);box-shadow:inset 0 0 0 1px var(--ob-line);min-width:calc(6ch + 22px)}" +
  ".ob-callout{margin-top:auto;padding:10px 12px;border-left:3px solid var(--ob-cobalt);border-radius:0 10px 10px 0;background:rgba(34,54,217,.06);color:var(--ob-soft)}" +
  ".ob-callout code{font-family:var(--ob-mono);color:var(--ob-ink)}" +
  ".ob-faq{margin-top:clamp(28px,4vw,52px);border-top:1px solid var(--ob-line)}" +
  ".ob-faq details{border-bottom:1px solid var(--ob-line)}" +
  ".ob-faq summary{display:flex;justify-content:space-between;gap:14px;padding:14px 0;font-family:var(--ob-sans);font-size:var(--ob-f2);font-weight:500;cursor:pointer;list-style:none}" +
  ".ob-faq summary::-webkit-details-marker{display:none}" +
  ".ob-faq summary::after{content:\"+\";font-family:var(--ob-mono);color:var(--ob-cobalt);transition:rotate .3s var(--ob-ease)}" +
  ".ob-faq details[open] summary::after{rotate:45deg}" +
  ".ob-faq p{padding:0 0 14px;color:var(--ob-soft);max-width:70ch;font-size:var(--ob-f2)}" +
  ".ob-faq code{font-family:var(--ob-mono);font-size:var(--ob-f1);background:rgba(13,16,48,.06);border-radius:4px;padding:.06em .3em;overflow-wrap:anywhere}" +
  ".ob-doclinks{display:flex;flex-wrap:wrap;gap:8px 22px;padding-top:18px;font-family:var(--ob-mono);font-size:var(--ob-f1)}" +
  ".ob-doclinks a{color:var(--ob-cobalt);padding:4px 0;background:linear-gradient(currentColor,currentColor) left calc(100% - 2px)/0 1px no-repeat;transition:background-size .35s var(--ob-ease)}" +
  /* steps: each row unfolds and its switch turns on as it reaches the middle of the screen */
  ".ob-process{padding:clamp(24px,4vw,64px) 0 0;border-top:1px solid var(--ob-line)}" +
  ".ob-process-h{padding:clamp(40px,6vw,96px) 0 clamp(28px,4vw,56px)}" +
  ".ob-steps{display:grid}" +
  ".ob-step{display:grid;grid-template-columns:auto 4.5ch minmax(0,1fr) minmax(0,1fr);align-items:start;gap:8px clamp(16px,3vw,48px);padding:clamp(22px,3vw,36px) 0;border-bottom:1px solid var(--ob-line)}" +
  ".ob-sw{position:relative;display:block;width:52px;height:30px;border-radius:15px;background:color-mix(in srgb,var(--ob-cobalt) calc(var(--p,0)*100%),rgba(13,16,48,.12));margin-top:4px}" +
  ".ob-sw-knob{position:absolute;left:4px;top:4px;width:22px;height:22px;border-radius:50%;background:var(--ob-white);box-shadow:0 1px 3px rgba(6,10,60,.3);translate:calc(var(--p,0)*22px) 0}" +
  ".ob-num{padding-top:8px;color:var(--ob-cobalt)}" +
  ".ob-step-t{font-family:var(--ob-display);font-weight:600;font-size:var(--ob-f3);line-height:1.04;letter-spacing:-.02em;opacity:calc(.28 + var(--p,0)*.72)}" +
  ".ob-step-d{padding-top:6px;clip-path:inset(0 0 calc((1 - var(--p,0))*100%) 0);opacity:min(1,calc(var(--p,0)*4))}" +
  "@media (max-width:899px){.ob-duo{grid-template-columns:minmax(0,1fr);grid-auto-rows:auto}.ob-panel{height:auto}.ob-callout{margin-top:14px}}" +
  "@media (max-width:719px){.ob-project,.ob-project.is-flip{grid-template-columns:minmax(0,1fr)}.ob-project.is-flip .ob-ptext{order:0}.ob-step{grid-template-columns:auto minmax(0,1fr)}.ob-num{display:none}.ob-step-d{grid-column:2}.ob-sw-s:nth-child(n+10){display:none}}" +
  /* contact */
  ".ob-contact{display:grid;justify-items:start;gap:clamp(20px,3vw,40px);padding:clamp(64px,8vw,128px) 0 clamp(56px,7vw,112px)}" +
  ".ob-contact-meta{color:var(--ob-soft)}" +
  ".ob-contact-meta code{background:rgba(13,16,48,.06);border-radius:4px;padding:.06em .3em}" +
  ".ob-root .ob-mail{font-family:var(--ob-display);font-weight:600;font-size:var(--ob-f4);line-height:1;letter-spacing:-.035em;white-space:nowrap;color:var(--ob-cobalt);padding-bottom:.06em;background:linear-gradient(currentColor,currentColor) left bottom/100% 3px no-repeat;transition:background-size .5s var(--ob-ease),opacity 1s var(--ob-ease),translate 1s var(--ob-ease)}" +
  ".ob-mail-btn{text-align:left;cursor:pointer}" +
  ".ob-command{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 14px;max-width:100%;min-width:0}" +
  ".ob-command-cta{display:inline;padding:4px 0;font-family:var(--ob-mono);font-size:var(--ob-f2);font-weight:500;line-height:1.5;color:var(--ob-cobalt);text-decoration:underline;text-underline-offset:5px;text-decoration-thickness:2px;text-align:left;overflow-wrap:anywhere;transition:color .25s}" +
  ".ob-copied{padding:2px 9px;border-radius:999px;background:var(--ob-cobalt);color:var(--ob-white);opacity:0;translate:0 2px;transition:opacity .2s var(--ob-ease),translate .2s var(--ob-ease);white-space:nowrap;min-width:7ch;text-align:center}" +
  ".ob-copied.is-on{opacity:1;translate:0 0}" +
  ".ob-row{display:flex;gap:8px}" +
  ".ob-sw-s{width:30px;height:18px;border-radius:9px;margin:0}" +
  ".ob-sw-s .ob-sw-knob{left:3px;top:3px;width:12px;height:12px;translate:0 0;transition:translate .34s var(--ob-ease) calc(var(--i)*45ms + .2s)}" +
  ".ob-sw-s{background:rgba(13,16,48,.12);transition:background-color .34s var(--ob-ease) calc(var(--i)*45ms + .2s)}" +
  ".ob-row.is-in .ob-sw-s{background:var(--ob-cobalt)}" +
  ".ob-row.is-in .ob-sw-s .ob-sw-knob{translate:12px 0}" +
  /* a click flips one pill against the reveal wave: is-on / is-off win by source order */
  ".ob-row .ob-sw-s{cursor:pointer;padding:0}" +
  ".ob-row .ob-sw-s.is-off{background:rgba(13,16,48,.12)}" +
  ".ob-row .ob-sw-s.is-off .ob-sw-knob{translate:0 0}" +
  ".ob-row .ob-sw-s.is-on{background:var(--ob-cobalt)}" +
  ".ob-row .ob-sw-s.is-on .ob-sw-knob{translate:12px 0}" +
  ".ob-row .ob-sw-s.is-on,.ob-row .ob-sw-s.is-off{transition:background-color .2s var(--ob-ease) 0s}" +
  ".ob-row .ob-sw-s.is-on .ob-sw-knob,.ob-row .ob-sw-s.is-off .ob-sw-knob{transition:translate .2s var(--ob-ease) 0s}" +
  ".ob-foot{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px 32px;padding:24px var(--ob-g) 32px;border-top:1px solid var(--ob-line);color:var(--ob-soft)}" +
  ".ob-foot-nav{display:flex;flex-wrap:wrap;gap:8px 24px}" +
  ".ob-foot-nav a{padding:6px 0}" +
  "@media (hover:hover) and (pointer:fine){.ob-nav a:hover,.ob-foot-nav a:hover{background-size:100% 1px}.ob-cta:hover{background:#fff}.ob-ghost:hover,.ob-doclinks a:hover{background-size:100% 1px}.ob-mail:hover{background-size:100% 3px}.ob-foot-nav a:hover{color:var(--ob-ink)}.ob-mini:hover{background:var(--ob-ink)}.ob-cmd .ob-mini:hover{background:var(--ob-cobalt)}.ob-prow .ob-mini:hover{background:var(--ob-cobalt);color:var(--ob-white)}.ob-command-cta:hover{color:var(--ob-ink)}.ob-row .ob-sw-s:hover{filter:brightness(1.12)}}" +
  ":where(.dark) .ob-root{--ob-paper:#0b0e24;--ob-ink:#eef0f6;--ob-soft:#a6abcc;--ob-line:rgba(238,240,246,.14)}" +
  ":where(.dark) .ob-root .ob-mail,:where(.dark) .ob-root .ob-num,:where(.dark) .ob-root .ob-credit,:where(.dark) .ob-root .ob-kicker{color:#8d9bff}" +
  ":where(.dark) .ob-root .ob-card,:where(.dark) .ob-root .ob-cmd{--ob-ink:#0d1030;--ob-soft:#4a4f72;--ob-line:rgba(13,16,48,.14)}" +
  ":where(.dark) .ob-root .ob-cta{color:#0d1030}" +
  "@media (prefers-reduced-motion:reduce){.ob-in,.ob-root [data-ob-reveal],.ob-project .ob-spec,.ob-tick,.ob-paybtn,.ob-pay-l,.ob-sw-s,.ob-sw-s .ob-sw-knob,.ob-root .ob-mail,.ob-session,.ob-faq summary::after{transition:none!important}.ob-pay-spin,.ob-wire i,.ob-logline{animation:none!important};.ob-copied{translate:0 0!important}}"
