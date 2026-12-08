#!/usr/bin/env node
// record-video: run a scenario of terminal, browser, desktop, title and image scenes, record each,
// join them into one H.264 MP4 that phones play, and verify the file. See ../SKILL.md.
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { StringDecoder } from 'node:string_decoder'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BRIDGE = path.join(SKILL_DIR, 'scripts', 'pty-bridge.py')
const req = createRequire(path.join(SKILL_DIR, 'package.json'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const now = () => performance.now() / 1000
const log = (...a) => process.stderr.write(`[record-video] ${a.join(' ')}\n`)
const DONE_RE = /\x1b\]6973;rv-done;(\d+)\x07/g
const stripAnsi = (s) =>
  s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b[@-Z\\-_]/g, '')
const FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/dejavu/DejaVuSans.ttf',
  '/System/Library/Fonts/Supplemental/Arial.ttf',
  '/Library/Fonts/Arial.ttf',
]
const FONT_FILE = FONT_CANDIDATES.find((f) => fs.existsSync(f))

class StepError extends Error {}

// ---------- tools ----------

function findFfmpeg() {
  const cands = [process.env.RECORD_VIDEO_FFMPEG]
  try {
    cands.push(req('ffmpeg-static'))
  } catch {}
  cands.push('ffmpeg')
  for (const c of cands.filter(Boolean)) {
    const r = spawnSync(c, ['-hide_banner', '-encoders'], { encoding: 'utf8' })
    if (r.status === 0 && /libx264/.test(r.stdout)) return c
  }
  return null
}

function loadPlaywright() {
  try {
    return req('playwright')
  } catch {
    return null
  }
}

function which(cmd) {
  return spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).stdout.trim() || null
}

let FFMPEG = null
function ff(args, { allowFail = false } = {}) {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-y', ...args], { encoding: 'utf8', maxBuffer: 64 << 20 })
  if (r.status !== 0 && !allowFail) throw new Error(`ffmpeg failed (${args.join(' ')}):\n${r.stderr.slice(-2000)}`)
  return r
}

function probe(file) {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-i', file], { encoding: 'utf8' })
  const s = r.stderr
  const dur = /Duration: (\d+):(\d+):([\d.]+)/.exec(s)
  const v = /Stream #\S+.*Video: (\w+)(?: \(([^)]*)\))?.*?, (\w+)(?:\([^)]*\))?, (\d+)x(\d+)/.exec(s)
  const fps = /, ([\d.]+) fps/.exec(s)
  return {
    duration: dur ? +dur[1] * 3600 + +dur[2] * 60 + +dur[3] : null,
    codec: v?.[1] ?? null,
    profile: v?.[2] ?? null,
    pixFmt: v?.[3] ?? null,
    width: v ? +v[4] : null,
    height: v ? +v[5] : null,
    fps: fps ? +fps[1] : null,
    hasAudio: /Audio:/.test(s),
  }
}

function topLevelAtoms(file) {
  const fd = fs.openSync(file, 'r')
  const size = fs.fstatSync(fd).size
  const atoms = []
  const buf = Buffer.alloc(16)
  let off = 0
  while (off + 8 <= size && atoms.length < 64) {
    fs.readSync(fd, buf, 0, 16, off)
    let len = buf.readUInt32BE(0)
    const type = buf.toString('latin1', 4, 8)
    if (len === 1) len = Number(buf.readBigUInt64BE(8))
    else if (len === 0) len = size - off
    if (len < 8) break
    atoms.push(type)
    off += len
  }
  fs.closeSync(fd)
  return atoms
}

// ---------- verify ----------

function verifyVideo(file, { sheet, marks = [], expectedDuration, width, height } = {}) {
  const checks = []
  const add = (name, ok, detail) => checks.push({ name, ok, detail })
  const exists = fs.existsSync(file) && fs.statSync(file).size > 0
  add('file', exists, exists ? `${fs.statSync(file).size} bytes` : 'missing or empty')
  if (!exists) return { ok: false, checks }
  const p = probe(file)
  add('container', path.extname(file).toLowerCase() === '.mp4', path.basename(file))
  add('codec', p.codec === 'h264', `${p.codec} ${p.profile ?? ''}`.trim())
  add('pixel-format', p.pixFmt === 'yuv420p', p.pixFmt)
  add('even-size', p.width % 2 === 0 && p.height % 2 === 0, `${p.width}x${p.height}`)
  if (width && height) add('size', p.width === width && p.height === height, `${p.width}x${p.height}`)
  const atoms = topLevelAtoms(file)
  const moov = atoms.indexOf('moov')
  const mdat = atoms.indexOf('mdat')
  add('faststart', moov >= 0 && mdat >= 0 && moov < mdat, atoms.join(' '))
  const dec = spawnSync(FFMPEG, ['-hide_banner', '-v', 'error', '-i', file, '-f', 'null', '-'], {
    encoding: 'utf8',
    maxBuffer: 64 << 20,
  })
  add('decodes', dec.status === 0 && dec.stderr.trim() === '', dec.stderr.trim().slice(0, 500) || 'no errors')
  add('duration', p.duration > 0.5, `${p.duration?.toFixed(2)} s`)
  if (expectedDuration)
    add(
      'duration-matches-scenes',
      Math.abs(p.duration - expectedDuration) < Math.max(1, expectedDuration * 0.05),
      `${p.duration?.toFixed(2)} s vs ${expectedDuration.toFixed(2)} s of scenes`,
    )
  let frames = []
  if (sheet && p.duration) frames = contactSheet(file, sheet, p.duration, marks)
  add('contact-sheet', !sheet || fs.existsSync(sheet), sheet ?? 'not requested')
  return { ok: checks.every((c) => c.ok), checks, probe: p, contactSheet: sheet, frames }
}

function contactSheet(file, sheet, duration, marks) {
  let pts = marks.filter((m) => m.t >= 0 && m.t < duration)
  if (pts.length < 6) {
    const n = 6 - pts.length
    for (let i = 1; i <= n; i++) pts.push({ t: (duration * i) / (n + 1), label: '' })
  }
  pts = pts.sort((a, b) => a.t - b.t).slice(0, 12)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-sheet-'))
  pts.forEach((m, i) => {
    const label = `${m.t.toFixed(1)}s ${m.label ?? ''}`.trim().replace(/[\\':%,]/g, ' ')
    const vf = FONT_FILE
      ? `scale=640:-2,drawbox=x=0:y=0:w=${label.length * 10 + 16}:h=30:color=black@0.7:t=fill,drawtext=fontfile=${FONT_FILE}:text='${label}':x=8:y=7:fontsize=16:fontcolor=white`
      : 'scale=640:-2'
    ff(['-ss', String(Math.min(m.t, Math.max(0, duration - 0.05))), '-i', file, '-frames:v', '1', '-vf', vf, path.join(dir, `f-${String(i + 1).padStart(3, '0')}.png`)])
  })
  const cols = 3
  const rows = Math.ceil(pts.length / cols)
  ff(['-start_number', '1', '-i', path.join(dir, 'f-%03d.png'), '-vf', `tile=${cols}x${rows}:padding=6:margin=6:color=white`, '-frames:v', '1', sheet])
  fs.rmSync(dir, { recursive: true, force: true })
  return pts.map((m) => ({ t: +m.t.toFixed(2), label: m.label }))
}

// ---------- terminal sessions ----------

class Session {
  constructor(name, { cwd, env, cols, rows, rc }, workDir) {
    this.name = name
    this.cols = cols
    this.rows = rows
    this.events = []
    this.raw = ''
    this.scanPos = 0
    this.done = []
    this.exited = null
    this.stderr = ''
    const rcFile = path.join(workDir, `rc-${name.replace(/\W/g, '_')}.sh`)
    fs.writeFileSync(
      rcFile,
      [
        `PS1='\\[\\e[1;32m\\]\\W\\[\\e[0m\\] \\[\\e[1;34m\\]\\$\\[\\e[0m\\] '`,
        `PROMPT_COMMAND='printf "\\033]6973;rv-done;%s\\007" "$?"'`,
        'HISTFILE=/dev/null',
        'export TERM=xterm-256color COLORTERM=truecolor',
        rc ? `. ${JSON.stringify(path.resolve(rc))}` : '',
        '',
      ].join('\n'),
    )
    const decoder = new StringDecoder('utf8')
    this.proc = spawn('python3', [BRIDGE, String(cols), String(rows), '--', 'bash', '--noprofile', '--rcfile', rcFile, '-i'], {
      cwd: cwd ?? process.cwd(),
      env: { ...process.env, ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.proc.stdout.on('data', (buf) => {
      this.events.push({ t: now(), data: buf })
      this.raw += decoder.write(buf)
      DONE_RE.lastIndex = this.scanPos
      let m
      let last = -1
      while ((m = DONE_RE.exec(this.raw))) {
        this.done.push({ index: m.index, code: +m[1] })
        last = DONE_RE.lastIndex
      }
      // Rescan a partial marker at the end of the buffer on the next chunk.
      this.scanPos = Math.max(last, this.raw.length - 32, this.scanPos)
    })
    this.proc.stderr.on('data', (b) => (this.stderr += b))
    this.proc.on('exit', (code) => (this.exited = code ?? 'signal'))
  }
  async waitUntil(pred, timeoutSec, what) {
    const end = now() + timeoutSec
    while (!pred()) {
      if (this.exited !== null) throw new StepError(`terminal "${this.name}" exited (${this.exited}) while waiting for ${what}. ${this.stderr.slice(-500)}`)
      if (now() > end) {
        const tail = stripAnsi(this.raw).split('\n').slice(-15).join('\n')
        throw new StepError(`timed out after ${timeoutSec}s waiting for ${what} in terminal "${this.name}". Last output:\n${tail}`)
      }
      await sleep(50)
    }
  }
  ready(timeout = 20) {
    return this.waitUntil(() => this.done.length > 0, timeout, 'the shell prompt')
  }
  write(s) {
    this.proc.stdin.write(s)
  }
  async type(s, msPerChar) {
    const delay = Math.min(msPerChar, s.length ? 2500 / s.length : msPerChar)
    for (const ch of s) {
      this.write(ch)
      await sleep(delay)
    }
  }
  stop() {
    if (this.exited === null) this.proc.kill('SIGTERM')
  }
}

function unescapeKeys(s) {
  return s.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[nrte\\]|C-[a-zA-Z])/g, (_, e) => {
    if (e[0] === 'u' || e[0] === 'x') return String.fromCharCode(parseInt(e.slice(1), 16))
    if (e.startsWith('C-')) return String.fromCharCode(e[2].toUpperCase().charCodeAt(0) - 64)
    return { n: '\n', r: '\r', t: '\t', e: '\x1b', '\\': '\\' }[e]
  })
}

// ---------- layout ----------

function paneGrid(n) {
  const cols = n <= 3 ? n : 2
  return { cols, rows: Math.ceil(n / cols) }
}

function geometryFor(spec, sceneSessions, captioned) {
  const [W, H] = spec.size
  const n = sceneSessions.length
  const g = paneGrid(n)
  const fs_ = spec.terminal?.fontSize ?? (n === 1 ? 18 : n === 2 ? 15 : 13)
  const paneW = W / g.cols - 24
  const paneH = (H - (captioned ? 56 : 0)) / g.rows - 34 - 16
  return { cols: Math.max(40, Math.floor(paneW / (fs_ * 0.602))), rows: Math.max(10, Math.floor(paneH / (fs_ * 1.18))), fontSize: fs_ }
}

// ---------- page templates ----------

const BASE_CSS = `
html,body{margin:0;height:100%;background:#0d1117;color:#e6edf3;font-family:'DejaVu Sans','Liberation Sans',Arial,sans-serif;overflow:hidden}
.rv-caption{position:fixed;left:0;right:0;bottom:0;height:56px;display:flex;align-items:center;justify-content:center;
  background:rgba(13,17,23,.92);color:#fff;font:600 20px 'DejaVu Sans',Arial,sans-serif;border-top:1px solid #30363d;z-index:2147483647;pointer-events:none}
`

function terminalPageHtml(spec, panes, caption) {
  const g = paneGrid(panes.length)
  const [W, H] = spec.size
  const bottom = caption ? 56 : 0
  return `<!doctype html><html><head><meta charset="utf-8"><style>${BASE_CSS}
  .grid{position:absolute;inset:0 0 ${bottom}px 0;display:grid;grid-template-columns:repeat(${g.cols},1fr);grid-template-rows:repeat(${g.rows},1fr);gap:8px;padding:8px;box-sizing:border-box}
  .pane{background:#010409;border:1px solid #30363d;border-radius:8px;display:flex;flex-direction:column;min-width:0;min-height:0;overflow:hidden}
  .bar{height:34px;flex:none;display:flex;align-items:center;gap:7px;padding:0 12px;background:#161b22;border-bottom:1px solid #30363d;font:600 13px 'DejaVu Sans Mono',monospace;color:#8b949e}
  .dot{width:11px;height:11px;border-radius:50%;background:#30363d}.dot.r{background:#ff5f57}.dot.y{background:#febc2e}.dot.g{background:#28c840}
  .bar span{margin-left:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .body{flex:1;position:relative;overflow:hidden;padding:8px}
  .term{position:absolute;left:8px;top:8px;transform-origin:0 0}
  .xterm-viewport{overflow:hidden!important}
  </style></head><body style="width:${W}px;height:${H}px"><div class="grid">${panes
    .map((p, i) => `<div class="pane"><div class="bar"><i class="dot r"></i><i class="dot y"></i><i class="dot g"></i><span>${escapeHtml(p.title)}</span></div><div class="body"><div class="term" id="t${i}"></div></div></div>`)
    .join('')}</div>${caption ? `<div class="rv-caption">${escapeHtml(caption)}</div>` : ''}</body></html>`
}

function titlePageHtml(spec, scene) {
  const [W, H] = spec.size
  return `<!doctype html><html><head><meta charset="utf-8"><style>${BASE_CSS}
  .t{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:0 80px;
     background:radial-gradient(ellipse at top,#1f2937 0%,#0d1117 70%)}
  h1{font-size:${Math.round(H / 13)}px;margin:0 0 18px;font-weight:700;letter-spacing:-.01em}
  p{font-size:${Math.round(H / 30)}px;margin:0;color:#9da7b3;max-width:80%}
  </style></head><body style="width:${W}px;height:${H}px"><div class="t"><h1>${escapeHtml(scene.text ?? '')}</h1>${scene.subtitle ? `<p>${escapeHtml(scene.subtitle)}</p>` : ''}</div></body></html>`
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
}

const BROWSER_OVERLAY_INIT = `(() => {
  if (window.__rvInstalled) return; window.__rvInstalled = true;
  const make = () => {
    if (!document.body || document.getElementById('__rv_cursor')) return;
    const c = document.createElement('div'); c.id = '__rv_cursor';
    c.style.cssText = 'position:fixed;left:0;top:0;width:22px;height:22px;z-index:2147483647;pointer-events:none;transition:transform .45s cubic-bezier(.3,.7,.3,1);transform:translate(-40px,-40px)';
    c.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2l15 8-6.5 1.6L8 18z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    document.body.appendChild(c);
    const x = window.__rvPos || [-40, -40]; c.style.transform = 'translate(' + x[0] + 'px,' + x[1] + 'px)';
  };
  window.__rvMove = (x, y) => { make(); window.__rvPos = [x, y]; const c = document.getElementById('__rv_cursor'); if (c) c.style.transform = 'translate(' + (x - 3) + 'px,' + (y - 2) + 'px)'; };
  window.__rvRipple = (x, y) => { const r = document.createElement('div');
    r.style.cssText = 'position:fixed;left:' + (x - 18) + 'px;top:' + (y - 18) + 'px;width:36px;height:36px;border-radius:50%;border:3px solid rgba(255,90,60,.9);z-index:2147483646;pointer-events:none;transition:all .5s ease-out;opacity:1';
    document.body.appendChild(r); requestAnimationFrame(() => { r.style.transform = 'scale(1.8)'; r.style.opacity = '0'; }); setTimeout(() => r.remove(), 600); };
  window.__rvCaption = (t) => { let e = document.getElementById('__rv_caption');
    if (!t) { e && e.remove(); return; }
    if (!e) { e = document.createElement('div'); e.id = '__rv_caption';
      e.style.cssText = "position:fixed;left:0;right:0;bottom:0;height:56px;display:flex;align-items:center;justify-content:center;background:rgba(13,17,23,.92);color:#fff;font:600 20px 'DejaVu Sans',Arial,sans-serif;z-index:2147483647;pointer-events:none";
      document.body.appendChild(e); }
    e.textContent = t; };
  document.addEventListener('DOMContentLoaded', make);
})()`

// ---------- recorder ----------

class Recorder {
  constructor(spec, specDir, outDir, opts) {
    this.spec = spec
    this.specDir = specDir
    this.outDir = outDir
    this.opts = opts
    this.work = path.join(outDir, 'work')
    fs.rmSync(this.work, { recursive: true, force: true })
    fs.mkdirSync(this.work, { recursive: true })
    fs.mkdirSync(path.join(outDir, 'screenshots'), { recursive: true })
    this.sessions = new Map()
    this.holds = []
    this.steps = []
    this.screenshots = []
    this.warnings = []
    this.desktop = null
    this.pw = null
    this.browser = null
    this.bctx = null
    this.page = null
  }

  resolve(p) {
    return path.isAbsolute(p) ? p : path.resolve(this.specDir, p)
  }

  async launchBrowser() {
    if (this.browser) return this.browser
    this.pw = loadPlaywright()
    if (!this.pw) throw new Error('playwright is not installed. Run scripts/setup.sh')
    this.browser = await this.pw.chromium.launch({ args: ['--lang=en-US', '--font-render-hinting=none'] })
    return this.browser
  }

  // Records a page from creation to close and returns the calibrated offset of `mark` in the video.
  async recordPage(size, body) {
    const browser = await this.launchBrowser()
    const dir = fs.mkdtempSync(path.join(this.work, 'page-'))
    const ctx = await browser.newContext({ viewport: { width: size[0], height: size[1] }, recordVideo: { dir, size: { width: size[0], height: size[1] } } })
    const page = await ctx.newPage()
    const t0 = now()
    let mark = t0
    let result
    try {
      result = await body(page, () => (mark = now()))
    } finally {
      const video = page.video()
      await ctx.close()
      const tEnd = now()
      const file = await video.path()
      const lag = Math.max(0, tEnd - t0 - (probe(file).duration ?? tEnd - t0))
      result = { ...(result ?? {}), file, offset: Math.max(0, mark - t0 - lag) }
    }
    return result
  }

  // ----- run phase -----

  async run() {
    const scenes = this.spec.scenes
    let failure = null
    for (let i = 0; i < scenes.length; i++) {
      const scene = scenes[i]
      scene.index = i
      scene.start = now()
      log(`scene ${i + 1}/${scenes.length}: ${scene.type}${scene.caption ? ` — ${scene.caption}` : ''}`)
      try {
        if (scene.type === 'terminal') await this.runTerminal(scene)
        else if (scene.type === 'browser') await this.runBrowser(scene)
        else if (scene.type === 'desktop') await this.runDesktop(scene)
        else if (scene.type !== 'title' && scene.type !== 'image') throw new StepError(`unknown scene type "${scene.type}"`)
      } catch (e) {
        failure = { scene: i, type: scene.type, message: e.message }
        log(`FAILED in scene ${i + 1}: ${e.message}`)
        if (scene.type === 'browser' && this.page) {
          const shot = path.join(this.outDir, 'screenshots', 'failure.png')
          await this.page.screenshot({ path: shot }).catch(() => {})
          this.screenshots.push(shot)
        }
        if (scene.type === 'desktop' && this.desktop?.grab) await this.stopGrab(scene).catch(() => {})
        scene.end = now()
        scene.failed = true
        this.spec.scenes = scenes.slice(0, i + 1)
        break
      }
      scene.end = now()
    }
    return failure
  }

  session(name, scene) {
    if (this.sessions.has(name)) return this.sessions.get(name)
    const conf = this.spec.sessions?.[name] ?? {}
    const geo = geometryFor(this.spec, scene.sessions, !!scene.caption)
    const s = new Session(
      name,
      {
        cwd: conf.cwd ? this.resolve(conf.cwd) : this.spec.cwd ? this.resolve(this.spec.cwd) : process.cwd(),
        env: { ...this.spec.env, ...conf.env },
        cols: conf.cols ?? geo.cols,
        rows: conf.rows ?? geo.rows,
        rc: conf.rc ? this.resolve(conf.rc) : null,
      },
      this.work,
    )
    s.fontSize = geo.fontSize
    s.title = conf.title ?? name
    this.sessions.set(name, s)
    return s
  }

  async runTerminal(scene) {
    if (!scene.sessions) {
      const names = [...new Set((scene.steps ?? []).map((s) => s.session).filter(Boolean))]
      scene.sessions = names.length ? names : ['main']
    }
    for (const name of scene.sessions) await this.session(name, scene).ready()
    const typing = this.spec.typingDelay ?? 40
    for (const [j, step] of (scene.steps ?? []).entries()) {
      const s = this.sessions.get(step.session ?? scene.sessions[0]) ?? this.session(step.session, scene)
      if (!scene.sessions.includes(s.name)) throw new StepError(`step ${j + 1} uses terminal "${s.name}", which this scene does not show. Add it to "sessions"`)
      const rec = { scene: scene.index, step: j, session: s.name }
      const t = now()
      if (step.run !== undefined) {
        rec.run = step.run
        const doneBefore = s.done.length
        const rawBefore = s.raw.length
        await s.type(step.run, step.typingDelay ?? typing)
        await sleep(120)
        s.write('\r')
        if (step.waitFor) {
          const re = new RegExp(step.waitFor, step.flags ?? 'i')
          await s.waitUntil(() => re.test(stripAnsi(s.raw.slice(rawBefore))), step.timeout ?? 180, `/${step.waitFor}/`)
        } else if (!step.background) {
          await s.waitUntil(() => s.done.length > doneBefore, step.timeout ?? 600, `"${step.run}" to finish`)
          rec.exitCode = s.done[s.done.length - 1].code
          if (rec.exitCode !== 0 && step.expectExit === undefined) this.warnings.push(`"${step.run}" exited ${rec.exitCode}`)
          if (step.expectExit !== undefined && rec.exitCode !== step.expectExit) throw new StepError(`"${step.run}" exited ${rec.exitCode}, expected ${step.expectExit}`)
        }
      } else {
        const rawBefore = step.fromStart ? 0 : s.raw.length
        const doneBefore = s.done.length
        if (step.type !== undefined) await s.type(unescapeKeys(step.type), step.typingDelay ?? typing)
        else if (step.keys !== undefined) s.write(unescapeKeys(step.keys))
        if (step.waitFor !== undefined) {
          const re = new RegExp(step.waitFor, step.flags ?? 'i')
          try {
            await s.waitUntil(() => re.test(stripAnsi(s.raw.slice(rawBefore))), step.timeout ?? 180, `/${step.waitFor}/`)
          } catch (e) {
            if (rawBefore > 0 && re.test(stripAnsi(s.raw.slice(0, rawBefore))))
              e.message += `\nThe text was already printed before this step started. Put "waitFor" on the step whose keys cause it, or add "fromStart": true.`
            throw e
          }
        }
        if (step.waitForPrompt) {
          await s.waitUntil(() => s.done.length > doneBefore, step.timeout ?? 600, 'the prompt')
          rec.exitCode = s.done[s.done.length - 1].code
        }
      }
      if (step.pause !== undefined) {
        const a = now()
        await sleep(step.pause * 1000)
        this.holds.push([a, now()])
      }
      rec.seconds = +(now() - t).toFixed(2)
      this.steps.push(rec)
    }
    const a = now()
    await sleep((scene.hold ?? 1) * 1000)
    this.holds.push([a, now()])
  }

  async ensureBrowserPage() {
    if (this.page) return this.page
    const browser = await this.launchBrowser()
    const b = this.spec.browser ?? {}
    let ctxOpts = {}
    if (b.device) {
      ctxOpts = { ...this.pw.devices[b.device] }
      if (!ctxOpts.viewport) throw new StepError(`unknown device "${b.device}"`)
    } else ctxOpts.viewport = { width: b.viewport?.[0] ?? this.spec.size[0], height: b.viewport?.[1] ?? this.spec.size[1] }
    const vp = ctxOpts.viewport
    this.bdir = path.join(this.work, 'browser')
    this.bctx = await browser.newContext({
      ...ctxOpts,
      locale: b.locale ?? 'en-US',
      timezoneId: b.timezone,
      colorScheme: b.colorScheme,
      storageState: b.storageState ? this.resolve(b.storageState) : undefined,
      ignoreHTTPSErrors: !!b.ignoreHTTPSErrors,
      recordVideo: { dir: this.bdir, size: { width: vp.width, height: vp.height } },
    })
    await this.bctx.addInitScript(BROWSER_OVERLAY_INIT)
    this.page = await this.bctx.newPage()
    this.bT0 = now()
    this.bSize = [vp.width, vp.height]
    await this.page.setContent(`<html><body style="margin:0;background:#fff"></body></html>`)
    await this.page.evaluate(BROWSER_OVERLAY_INIT)
    return this.page
  }

  locate(target) {
    const p = this.page
    if (typeof target === 'string') return p.locator(target).first()
    const o = { exact: target.exact }
    let loc
    if (target.role) loc = p.getByRole(target.role, { name: target.name, exact: target.exact })
    else if (target.label) loc = p.getByLabel(target.label, o)
    else if (target.placeholder) loc = p.getByPlaceholder(target.placeholder, o)
    else if (target.text) loc = p.getByText(target.text, o)
    else if (target.testId) loc = p.getByTestId(target.testId)
    else if (target.alt) loc = p.getByAltText(target.alt, o)
    else if (target.title) loc = p.getByTitle(target.title, o)
    else if (target.selector) loc = p.locator(target.selector)
    else throw new StepError(`cannot read target ${JSON.stringify(target)}`)
    return target.nth !== undefined ? loc.nth(target.nth) : loc.first()
  }

  async pointAt(loc, timeout) {
    await loc.waitFor({ state: 'visible', timeout })
    await loc.scrollIntoViewIfNeeded({ timeout }).catch(() => {})
    const box = await loc.boundingBox()
    if (!box) return null
    const x = box.x + Math.min(box.width / 2, 40 + box.width / 4)
    const y = box.y + box.height / 2
    await this.page.evaluate(([x, y]) => window.__rvMove?.(x, y), [x, y]).catch(() => {})
    await sleep(500)
    return [x, y]
  }

  async settle() {
    await this.page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {})
  }

  async caption(text) {
    await this.page.evaluate((t) => window.__rvCaption?.(t), text ?? '').catch(() => {})
  }

  async runBrowser(scene) {
    const page = await this.ensureBrowserPage()
    scene.start = now()
    await this.caption(scene.caption)
    const typing = this.spec.typingDelay ?? 40
    for (const [j, step] of (scene.steps ?? []).entries()) {
      const timeout = (step.timeout ?? 30) * 1000
      const rec = { scene: scene.index, step: j }
      const t = now()
      if (step.goto) {
        rec.goto = step.goto
        await page.goto(step.goto, { waitUntil: 'load', timeout })
        await this.settle()
      } else if (step.click) {
        rec.click = step.click
        const loc = this.locate(step.click)
        const pt = await this.pointAt(loc, timeout)
        if (pt) await page.evaluate(([x, y]) => window.__rvRipple?.(x, y), pt).catch(() => {})
        await loc.click({ timeout })
        await this.settle()
      } else if (step.fill) {
        rec.fill = step.fill
        const loc = this.locate(step.fill)
        await this.pointAt(loc, timeout)
        await loc.click({ timeout })
        await loc.fill('', { timeout })
        await loc.pressSequentially(String(step.text ?? ''), { delay: step.typingDelay ?? typing, timeout: Math.max(timeout, String(step.text ?? '').length * 200) })
      } else if (step.hover) {
        rec.hover = step.hover
        const loc = this.locate(step.hover)
        await this.pointAt(loc, timeout)
        await loc.hover({ timeout })
      } else if (step.select) {
        rec.select = step.select
        const loc = this.locate(step.select)
        await this.pointAt(loc, timeout)
        await loc.selectOption(step.value, { timeout })
      } else if (step.check) {
        rec.check = step.check
        const loc = this.locate(step.check)
        await this.pointAt(loc, timeout)
        await loc.check({ timeout })
      } else if (step.press) {
        rec.press = step.press
        await page.keyboard.press(step.press)
        await this.settle()
      } else if (step.waitFor) {
        rec.waitFor = step.waitFor
        const w = step.waitFor
        if (w.url) {
          const want = w.url
          await page.waitForURL((u) => (want.startsWith('/') && !want.startsWith('//') ? new URL(u).pathname === want : u.toString().includes(want)), { timeout })
        } else if (w.urlMatches) await page.waitForURL(new RegExp(w.urlMatches), { timeout })
        else if (w.text) await page.getByText(w.text, { exact: w.exact }).first().waitFor({ state: w.state ?? 'visible', timeout })
        else await this.locate(w).waitFor({ state: w.state ?? 'visible', timeout })
        await this.settle()
      } else if (step.scroll) {
        rec.scroll = step.scroll
        if (typeof step.scroll === 'object' && step.scroll.y !== undefined) {
          const n = Math.max(1, Math.round(Math.abs(step.scroll.y) / 60))
          for (let k = 0; k < n; k++) {
            await page.mouse.wheel(0, step.scroll.y / n)
            await sleep(16)
          }
        } else await this.locate(step.scroll).scrollIntoViewIfNeeded({ timeout })
        await sleep(300)
      } else if (step.screenshot) {
        const file = path.join(this.outDir, 'screenshots', path.basename(step.screenshot.endsWith('.png') ? step.screenshot : `${step.screenshot}.png`))
        await page.screenshot({ path: file, fullPage: !!step.fullPage })
        this.screenshots.push(file)
        rec.screenshot = file
      } else if (step.eval) {
        rec.eval = step.eval
        rec.result = await page.evaluate(step.eval)
      } else if (step.script) {
        rec.script = step.script
        const mod = await import(pathToFileURL(this.resolve(step.script)).href)
        rec.result = await (mod.default ?? mod.run)({ page, context: this.bctx, step, pointAt: (l) => this.pointAt(l, timeout), outDir: this.outDir })
      }
      if (step.pause !== undefined) await sleep(step.pause * 1000)
      await this.caption(scene.caption)
      rec.seconds = +(now() - t).toFixed(2)
      this.steps.push(rec)
    }
    await sleep((scene.hold ?? 1) * 1000)
  }

  async ensureDesktop() {
    if (this.desktop) return this.desktop
    if (!which('Xvfb')) throw new StepError('desktop scenes need Xvfb (apt install xvfb)')
    let n = 90
    while (fs.existsSync(`/tmp/.X11-unix/X${n}`) || fs.existsSync(`/tmp/.X${n}-lock`)) n++
    const [W, H] = this.spec.size
    const display = `:${n}`
    const xvfb = spawn('Xvfb', [display, '-screen', '0', `${W}x${H}x24`, '-nolisten', 'tcp'], { stdio: 'ignore', detached: true })
    const end = now() + 10
    while (!fs.existsSync(`/tmp/.X11-unix/X${n}`)) {
      if (now() > end) throw new StepError('Xvfb did not start')
      await sleep(100)
    }
    this.desktop = { display, xvfb, procs: [] }
    const bg = this.spec.desktop?.background
    if (bg && which('xsetroot')) spawnSync('xsetroot', ['-solid', bg], { env: { ...process.env, DISPLAY: display } })
    return this.desktop
  }

  async stopGrab(scene) {
    const g = this.desktop.grab
    this.desktop.grab = null
    g.proc.stdin.write('q')
    await new Promise((r) => (g.proc.exitCode !== null ? r() : g.proc.on('exit', r)))
    scene.clipRaw = g.file
    scene.clipOffset = 0.3
  }

  async runDesktop(scene) {
    const d = await this.ensureDesktop()
    const env = { ...process.env, ...this.spec.env, DISPLAY: d.display }
    const [W, H] = this.spec.size
    const file = path.join(this.work, `desktop-${scene.index}.mkv`)
    const proc = spawn(FFMPEG, ['-hide_banner', '-y', '-loglevel', 'error', '-f', 'x11grab', '-framerate', '30', '-video_size', `${W}x${H}`, '-i', d.display, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p', file], { stdio: ['pipe', 'ignore', 'pipe'] })
    d.grab = { proc, file }
    await sleep(300)
    const cwd = this.spec.cwd ? this.resolve(this.spec.cwd) : process.cwd()
    for (const [j, step] of (scene.steps ?? []).entries()) {
      const rec = { scene: scene.index, step: j }
      const t = now()
      if (step.launch) {
        rec.launch = step.launch
        d.procs.push(spawn('sh', ['-c', step.launch], { env, cwd, stdio: 'ignore', detached: true }))
      } else if (step.run) {
        rec.run = step.run
        const p = spawn('sh', ['-c', step.run], { env, cwd, stdio: 'ignore' })
        rec.exitCode = await new Promise((r) => p.on('exit', (c) => r(c)))
      } else if (step.xdotool) {
        if (!which('xdotool')) throw new StepError('xdotool steps need xdotool (apt install xdotool)')
        const p = spawn('xdotool', step.xdotool, { env, stdio: 'ignore' })
        rec.exitCode = await new Promise((r) => p.on('exit', (c) => r(c)))
      }
      if (step.pause !== undefined) await sleep(step.pause * 1000)
      rec.seconds = +(now() - t).toFixed(2)
      this.steps.push(rec)
    }
    await sleep((scene.hold ?? 1) * 1000)
    await this.stopGrab(scene)
  }

  // ----- render phase -----

  timeline(scene, names) {
    const evs = []
    for (const n of names) for (const e of this.sessions.get(n).events) if (e.t >= scene.start && e.t <= scene.end) evs.push({ ...e, s: n })
    evs.sort((a, b) => a.t - b.t)
    const maxIdle = scene.maxIdle ?? this.spec.maxIdle ?? 1.5
    const speed = scene.speed ?? 1
    const overlap = (a, b) => this.holds.reduce((acc, [h0, h1]) => acc + Math.max(0, Math.min(b, h1) - Math.max(a, h0)), 0)
    const map = (gapStart, gapEnd) => {
      const gap = gapEnd - gapStart
      const held = overlap(gapStart, gapEnd)
      return Math.min(gap, Math.min((gap - held) / speed, maxIdle) + held)
    }
    let prev = scene.start
    let at = 0
    const out = []
    for (const e of evs) {
      at += map(prev, e.t)
      prev = e.t
      out.push({ at: +at.toFixed(3), s: names.indexOf(e.s), d: e.data.toString('base64') })
    }
    at += map(prev, scene.end)
    return { events: out, duration: at }
  }

  async renderTerminal(scene) {
    const names = scene.sessions
    const panes = names.map((n) => this.sessions.get(n))
    const prestate = panes.map((s) => Buffer.concat(s.events.filter((e) => e.t < scene.start).map((e) => e.data)).toString('base64'))
    const { events, duration } = this.timeline(scene, names)
    const xtermJs = req.resolve('@xterm/xterm/lib/xterm.js')
    const xtermCss = req.resolve('@xterm/xterm/css/xterm.css')
    const html = terminalPageHtml(this.spec, panes.map((s) => ({ title: s.title })), scene.caption)
    const r = await this.recordPage(this.spec.size, async (page, mark) => {
      await page.setContent(html)
      await page.addStyleTag({ path: xtermCss })
      await page.addScriptTag({ path: xtermJs })
      await page.evaluate(
        async ({ panes, prestate }) => {
          const dec = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0))
          window.__terms = []
          for (const [i, p] of panes.entries()) {
            const el = document.getElementById('t' + i)
            const term = new window.Terminal({
              cols: p.cols,
              rows: p.rows,
              fontSize: p.fontSize,
              fontFamily: "'DejaVu Sans Mono','Liberation Mono','Noto Mono',Menlo,monospace",
              cursorBlink: false,
              scrollback: 10000,
              allowProposedApi: true,
              theme: { background: '#010409', foreground: '#e6edf3', cursor: '#e6edf3', black: '#484f58', red: '#ff7b72', green: '#3fb950', yellow: '#d29922', blue: '#58a6ff', magenta: '#bc8cff', cyan: '#39c5cf', white: '#b1bac4', brightBlack: '#6e7681', brightRed: '#ffa198', brightGreen: '#56d364', brightYellow: '#e3b341', brightBlue: '#79c0ff', brightMagenta: '#d2a8ff', brightCyan: '#56d4dd', brightWhite: '#ffffff' },
            })
            term.open(el)
            if (prestate[i]) await new Promise((r) => term.write(dec(prestate[i]), r))
            window.__terms.push(term)
          }
          await document.fonts.ready
          for (const [i] of panes.entries()) {
            const el = document.getElementById('t' + i)
            const box = el.parentElement.getBoundingClientRect()
            const inner = el.querySelector('.xterm-screen').getBoundingClientRect()
            const k = Math.min((box.width - 16) / inner.width, (box.height - 16) / inner.height)
            el.style.transform = `scale(${k})`
          }
        },
        { panes: panes.map((s) => ({ cols: s.cols, rows: s.rows, fontSize: s.fontSize })), prestate },
      )
      await sleep(400)
      mark()
      await page.evaluate(
        ({ events, total }) =>
          new Promise((resolve) => {
            const dec = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0))
            const t0 = performance.now()
            let i = 0
            const tick = () => {
              const el = (performance.now() - t0) / 1000
              while (i < events.length && events[i].at <= el) {
                window.__terms[events[i].s].write(dec(events[i].d))
                i++
              }
              if (el >= total) resolve()
              else setTimeout(tick, 10)
            }
            tick()
          }),
        { events, total: duration },
      )
      await sleep(300)
    })
    scene.clipRaw = r.file
    scene.clipOffset = r.offset
    scene.clipDuration = duration
  }

  async renderTitle(scene) {
    const d = scene.duration ?? 2.5
    const r = await this.recordPage(this.spec.size, async (page, mark) => {
      await page.setContent(titlePageHtml(this.spec, scene))
      await page.evaluate(() => document.fonts.ready)
      await sleep(300)
      mark()
      await sleep(d * 1000 + 300)
    })
    scene.clipRaw = r.file
    scene.clipOffset = r.offset
    scene.clipDuration = d
  }

  normalize(scene, input, out, ss, t) {
    const [W, H] = this.spec.size
    const fps = this.spec.fps ?? 30
    let vf = `fps=${fps},scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=0x0d1117,setsar=1`
    if (scene.type === 'desktop' && scene.caption && FONT_FILE)
      vf += `,drawbox=y=ih-56:w=iw:h=56:color=0x0d1117@0.92:t=fill,drawtext=fontfile=${FONT_FILE}:text='${scene.caption.replace(/[\\':%,]/g, ' ')}':x=(w-tw)/2:y=h-38:fontsize=20:fontcolor=white`
    vf += ',format=yuv420p'
    const args = []
    if (scene.type === 'image') args.push('-loop', '1', '-t', String(t), '-i', input)
    else {
      if (ss > 0) args.push('-ss', ss.toFixed(3))
      args.push('-i', input)
      if (t) args.push('-t', t.toFixed(3))
    }
    ff([...args, '-vf', vf, '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', out])
    return probe(out).duration
  }

  async render() {
    const clips = []
    for (const scene of this.spec.scenes) {
      const out = path.join(this.work, `clip-${String(scene.index).padStart(2, '0')}.mp4`)
      log(`render scene ${scene.index + 1}: ${scene.type}`)
      if (scene.type === 'terminal') {
        if (!scene.sessions?.every((n) => this.sessions.has(n))) continue
        await this.renderTerminal(scene)
        scene.clipSeconds = this.normalize(scene, scene.clipRaw, out, scene.clipOffset, scene.clipDuration + 0.3)
      } else if (scene.type === 'title') {
        await this.renderTitle(scene)
        scene.clipSeconds = this.normalize(scene, scene.clipRaw, out, scene.clipOffset, scene.clipDuration)
      } else if (scene.type === 'image') {
        scene.clipSeconds = this.normalize(scene, this.resolve(scene.path), out, 0, scene.duration ?? 3)
      } else if (scene.type === 'browser') {
        if (!this.browserVideo) continue
        const ss = scene.start - this.bT0 - this.bLag
        scene.clipSeconds = this.normalize(scene, this.browserVideo, out, Math.max(0, ss), scene.end - scene.start)
      } else if (scene.type === 'desktop') {
        if (!scene.clipRaw) continue
        scene.clipSeconds = this.normalize(scene, scene.clipRaw, out, scene.clipOffset, 0)
      }
      clips.push({ scene, file: out })
    }
    return clips
  }

  async finishBrowser() {
    if (!this.bctx) return
    const video = this.page.video()
    const tEnd = now()
    await this.bctx.close()
    this.browserVideo = await video.path()
    const d = probe(this.browserVideo).duration ?? tEnd - this.bT0
    this.bLag = Math.max(0, tEnd - this.bT0 - d)
    this.bctx = null
  }

  async cleanup() {
    for (const s of this.sessions.values()) s.stop()
    if (this.bctx) await this.bctx.close().catch(() => {})
    if (this.browser) await this.browser.close().catch(() => {})
    if (this.desktop) {
      for (const p of this.desktop.procs) {
        try {
          process.kill(-p.pid, 'SIGTERM')
        } catch {}
      }
      try {
        process.kill(-this.desktop.xvfb.pid, 'SIGTERM')
      } catch {}
    }
    await sleep(300)
  }
}

// ---------- commands ----------

function normalizeSpec(spec) {
  if (!Array.isArray(spec.scenes) || spec.scenes.length === 0) throw new Error('the scenario needs a non-empty "scenes" array')
  spec.size = spec.size ?? [1280, 720]
  if (spec.size[0] % 2 || spec.size[1] % 2) throw new Error('"size" must have even width and height')
  const scenes = []
  if (spec.title) scenes.push({ type: 'title', text: spec.title, subtitle: spec.subtitle, duration: spec.titleDuration ?? 2.5 })
  scenes.push(...spec.scenes.map((s) => ({ ...s })))
  spec.scenes = scenes
  return spec
}

async function cmdRun(specPath, flags) {
  const specFile = path.resolve(specPath)
  const spec = normalizeSpec(JSON.parse(fs.readFileSync(specFile, 'utf8')))
  const name = (spec.name ?? path.basename(specFile).replace(/\.json$/, '')).replace(/[^\w.-]+/g, '-')
  const outDir = path.resolve(flags.out ?? path.join(path.dirname(specFile), `${name}-video`))
  return record(spec, path.dirname(specFile), outDir, name, flags)
}

async function record(spec, specDir, outDir, name, flags) {
  FFMPEG = findFfmpeg()
  if (!FFMPEG) throw new Error('no ffmpeg with libx264 found. Run scripts/setup.sh')
  fs.mkdirSync(outDir, { recursive: true })
  const rec = new Recorder(spec, specDir, outDir, flags)
  const onSignal = async () => {
    await rec.cleanup()
    process.exit(130)
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  let failure = null
  let report
  try {
    failure = await rec.run()
    await rec.finishBrowser()
    for (const s of rec.sessions.values()) s.stop()
    const clips = await rec.render()
    if (!clips.length) throw new Error(`nothing was recorded${failure ? `: ${failure.message}` : ''}`)
    const list = path.join(rec.work, 'clips.txt')
    fs.writeFileSync(list, clips.map((c) => `file '${c.file.replace(/'/g, "'\\''")}'`).join('\n'))
    const video = path.join(outDir, `${name}.mp4`)
    ff(['-f', 'concat', '-safe', '0', '-i', list, '-an', '-c:v', 'libx264', '-profile:v', 'high', '-level', '4.1', '-pix_fmt', 'yuv420p', '-preset', 'medium', '-crf', '21', '-r', String(spec.fps ?? 30), '-movflags', '+faststart', video])
    let at = 0
    const scenes = clips.map(({ scene }) => {
      const r = { index: scene.index, type: scene.type, caption: scene.caption ?? scene.text ?? null, start: +at.toFixed(2), end: +(at + scene.clipSeconds).toFixed(2) }
      if (scene.failed) r.failed = true
      at += scene.clipSeconds
      return r
    })
    const marks = scenes.map((s) => ({ t: s.start + Math.min(Math.max((s.end - s.start) * 0.6, 0.2), s.end - s.start - 0.15), label: `#${s.index + 1} ${s.type}` }))
    scenes.forEach((s) => s.end - s.start > 6 && marks.push({ t: s.end - 0.4, label: `#${s.index + 1} end` }))
    const verification = verifyVideo(video, { sheet: path.join(outDir, 'contact-sheet.png'), marks, expectedDuration: at, width: spec.size[0], height: spec.size[1] })
    report = {
      ok: !failure && verification.ok,
      video,
      contactSheet: verification.contactSheet,
      duration: verification.probe?.duration,
      scenes,
      screenshots: rec.screenshots,
      steps: rec.steps,
      warnings: rec.warnings,
      failure,
      verification: { ok: verification.ok, checks: verification.checks, frames: verification.frames },
      next: failure
        ? 'A step failed. The video holds the scenes up to the failure. Fix the scenario or the app, then run again'
        : verification.ok
          ? 'Open contactSheet with your image viewer and confirm every scene shows what it should, then hand over the video path'
          : 'Verification failed: read verification.checks',
    }
    if (!flags['keep-work'] && report.ok) fs.rmSync(rec.work, { recursive: true, force: true })
  } finally {
    await rec.cleanup()
  }
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2))
  report.report = path.join(outDir, 'report.json')
  return report
}

async function cmdTerminal(cmds, flags) {
  if (!cmds.length) throw new Error('give the commands after --, e.g. terminal --out DIR -- "ls -la" "git status"')
  const spec = normalizeSpec({
    title: flags.title,
    subtitle: flags.subtitle,
    cwd: flags.cwd ?? process.cwd(),
    scenes: [{ type: 'terminal', caption: flags.caption, sessions: ['main'], steps: cmds.map((c) => ({ run: c, pause: 0.8 })) }],
    sessions: { main: { title: flags['window-title'] ?? path.basename(path.resolve(flags.cwd ?? process.cwd())) } },
  })
  const outDir = path.resolve(flags.out ?? 'terminal-video')
  return record(spec, process.cwd(), outDir, flags.name ?? 'terminal', flags)
}

function cmdDoctor() {
  const checks = []
  const add = (name, ok, detail, next) => checks.push({ name, ok, detail, ...(ok ? {} : { next }) })
  const nodeMajor = +process.versions.node.split('.')[0]
  add('node', nodeMajor >= 18, process.version, 'Use Node 18 or newer')
  add('python3', !!which('python3'), which('python3') ?? 'missing', 'Install python3; terminal scenes need its pty module')
  add('bash', !!which('bash'), which('bash') ?? 'missing', 'Install bash')
  add('linux-proc', fs.existsSync('/proc/self/stat'), process.platform, 'Terminal cleanup of background jobs is weaker without /proc')
  const ffm = findFfmpeg()
  add('ffmpeg-libx264', !!ffm, ffm ?? 'missing', 'Run scripts/setup.sh')
  const pw = loadPlaywright()
  let chromium = null
  try {
    chromium = pw?.chromium.executablePath()
  } catch {}
  add('playwright', !!pw, pw ? 'installed' : 'missing', 'Run scripts/setup.sh')
  add('chromium', !!chromium && fs.existsSync(chromium), chromium ?? 'missing', 'Run scripts/setup.sh')
  let xterm = null
  try {
    xterm = req.resolve('@xterm/xterm/lib/xterm.js')
  } catch {}
  add('xterm', !!xterm, xterm ?? 'missing', 'Run scripts/setup.sh')
  add('xvfb (desktop scenes only)', !!which('Xvfb'), which('Xvfb') ?? 'missing', 'Install xvfb for desktop scenes')
  const required = checks.filter((c) => !c.name.includes('only') && c.name !== 'linux-proc')
  return { ok: required.every((c) => c.ok), checks }
}

function cmdVerify(file, flags) {
  FFMPEG = findFfmpeg()
  if (!FFMPEG) throw new Error('no ffmpeg with libx264 found. Run scripts/setup.sh')
  const abs = path.resolve(file)
  const sheet = flags.sheet ? path.resolve(flags.sheet) : abs.replace(/\.[^.]+$/, '') + '-contact-sheet.png'
  return { video: abs, ...verifyVideo(abs, { sheet }) }
}

function cmdConvert(input, output) {
  FFMPEG = findFfmpeg()
  if (!FFMPEG) throw new Error('no ffmpeg with libx264 found. Run scripts/setup.sh')
  const out = path.resolve(output ?? input.replace(/\.[^.]+$/, '') + '.mp4')
  if (path.resolve(input) === out) throw new Error('give an output path different from the input')
  ff(['-i', path.resolve(input), '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p', '-c:v', 'libx264', '-profile:v', 'high', '-level', '4.1', '-preset', 'medium', '-crf', '21', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out])
  return { video: out, ...verifyVideo(out, { sheet: out.replace(/\.mp4$/, '') + '-contact-sheet.png' }) }
}

const HELP = `record-video — record terminal, browser and desktop activity into one verified H.264 MP4

  record-video.mjs doctor                         check the prerequisites
  record-video.mjs run <scenario.json> [--out DIR] [--keep-work]
  record-video.mjs terminal [--out DIR] [--title T] [--caption C] [--cwd DIR] -- "cmd 1" "cmd 2" ...
  record-video.mjs verify <video.mp4> [--sheet out.png]
  record-video.mjs convert <input-video> [output.mp4]

Every command prints JSON on stdout and exits 1 when "ok" is false. Scenario format: SCENARIO.md.`

function parseArgs(argv) {
  const flags = {}
  const pos = []
  let rest = null
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') {
      rest = argv.slice(i + 1)
      break
    }
    if (a.startsWith('--')) {
      const k = a.slice(2)
      if (k === 'keep-work' || k === 'help') flags[k] = true
      else flags[k] = argv[++i]
    } else pos.push(a)
  }
  return { flags, pos, rest: rest ?? [] }
}

async function main() {
  const [cmd, ...argv] = process.argv.slice(2)
  const { flags, pos, rest } = parseArgs(argv)
  if (!cmd || cmd === 'help' || cmd === '--help' || flags.help) {
    console.log(HELP)
    return
  }
  let result
  if (cmd === 'doctor') result = cmdDoctor()
  else if (cmd === 'run') {
    if (!pos[0]) throw new Error('usage: run <scenario.json> [--out DIR]')
    result = await cmdRun(pos[0], flags)
  } else if (cmd === 'terminal') result = await cmdTerminal(rest, flags)
  else if (cmd === 'verify') result = cmdVerify(pos[0], flags)
  else if (cmd === 'convert') result = cmdConvert(pos[0], pos[1])
  else throw new Error(`unknown command "${cmd}"\n${HELP}`)
  console.log(JSON.stringify(result, null, 2))
  process.exit(result.ok ? 0 : 1)
}

main().catch((e) => {
  console.log(JSON.stringify({ ok: false, error: e.message }, null, 2))
  process.exit(1)
})
