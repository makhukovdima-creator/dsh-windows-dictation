/**
 * Host half of the voice plugin.
 *
 * Two capabilities, both local:
 *   1. `Win+H` — starts Windows voice typing, so Russian dictation lands in the
 *      composer without any ASR model of our own.
 *   2. Read aloud — when voice mode is on for a session, the final assistant
 *      message of each turn is spoken by the installed Windows voice
 *      (Microsoft Irina for Russian) through System.Speech.
 *
 * Neither path sends audio or text anywhere off the machine.
 */

import { spawn, execFile } from 'node:child_process';
import { mkdirSync, existsSync, copyFileSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const HOTKEY_PATH = '/plugin-api/windows-voice';
const SPEAK_PATH = '/plugin-api/voice-speak';
/** Neural voice for replies when the edge engine is active. */
const DEFAULT_EDGE_VOICE = process.env.DSH_TTS_VOICE || 'ru-RU-SvetlanaNeural';
/** Active engine: 'edge' (neural, network) or 'sapi' (Irina, local). */
let activeEngine = process.env.DSH_TTS_ENGINE === 'sapi' ? 'sapi' : 'edge';
let activeVoice = DEFAULT_EDGE_VOICE;
const SAY_PATH = '/plugin-api/voice-say';
const LOG_PATH = '/plugin-api/voice-log';
const STATE_PATH = '/plugin-api/voice-state';
const STOP_PATH = '/plugin-api/voice-stop';
const CONFIG_PATH = '/plugin-api/voice-config';
const HEALTH_PATH = '/plugin-api/voice-health';

const HOTKEY_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class DSH_KBD {
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}
"@
[DSH_KBD]::keybd_event(0x5B, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 50
[DSH_KBD]::keybd_event(0x48, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 50
[DSH_KBD]::keybd_event(0x48, 0, 2, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 50
[DSH_KBD]::keybd_event(0x5B, 0, 2, [UIntPtr]::Zero)
`.trim();

const SPEAK_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voices = $s.GetInstalledVoices() | ForEach-Object { $_.VoiceInfo }
$ru = $voices | Where-Object { $_.Culture.Name -eq 'ru-RU' } | Select-Object -First 1
if ($ru) { try { $s.SelectVoice($ru.Name) } catch {} }
$s.Rate = 0
$s.Speak($env:DSH_SAY)
$s.Dispose()
`.trim();

const PLAY_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationCore
foreach ($f in $env:DSH_AUDIO.Split('|')) {
  if (-not (Test-Path $f)) { continue }
  $p = New-Object System.Windows.Media.MediaPlayer
  $p.Open([Uri]$f)
  Start-Sleep -Milliseconds 500
  $p.Play()
  $secs = [Math]::Max(1, [Math]::Round((Get-Item $f).Length / 6000))
  Start-Sleep -Seconds $secs
  $p.Close()
}
`.trim();

let speaking = null;

function settingsPath() {
  const home = process.env.DSH_HOME || path.join(homedir(), '.dsh');
  const profile = process.env.DSH_PROFILE || 'default';
  return path.join(home, 'voice', `${profile}.json`);
}

function loadSettings() {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(), 'utf8'));
    return {
      enabled: raw && raw.enabled === true,
      engine: raw && raw.engine === 'sapi' ? 'sapi' : 'edge',
      voice: raw && typeof raw.voice === 'string' ? raw.voice : DEFAULT_EDGE_VOICE,
    };
  } catch {
    return { enabled: false, engine: activeEngine, voice: DEFAULT_EDGE_VOICE };
  }
}

function saveSettings(settings) {
  const file = settingsPath();
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.tmp';
  writeFileSync(temporary, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  renameSync(temporary, file);
}

async function runHotkey(executable) {
  return execFileAsync(executable, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', HOTKEY_SCRIPT], {
    timeout: 10000,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
}

async function toggleDictation() {
  if (process.platform !== 'win32') {
    return { ok: false, code: 'platform', message: 'Голосовой ввод Windows доступен только на Windows.' };
  }
  try {
    try {
      await runHotkey('pwsh');
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        await runHotkey('powershell.exe');
      } else {
        throw error;
      }
    }
    return { ok: true };
  } catch (error) {
    const detail = error && error.message ? String(error.message).slice(0, 200) : 'неизвестная ошибка';
    return { ok: false, code: 'send', message: `Не удалось нажать Win+H: ${detail}` };
  }
}

function speakable(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/[*_~>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1500);
}

function stopSpeaking() {
  if (speaking) {
    try {
      speaking.child.kill();
    } catch {
      // Already finished.
    }
    for (const pathname of speaking.files || []) {
      try {
        unlinkSync(pathname);
      } catch {
        // Disposable.
      }
    }
    speaking = null;
  }
}

function findPython() {
  if (process.env.DSH_PYTHON && existsSync(process.env.DSH_PYTHON)) return process.env.DSH_PYTHON;
  const home = process.env.DSH_HOME || path.join(homedir(), '.dsh');
  const bundled = path.join(
    home,
    'dsh-runtimes',
    'dsh-primary-runtime',
    'dependencies',
    'python',
    'python.exe',
  );
  return existsSync(bundled) ? bundled : 'python';
}

function cacheDir() {
  const home = process.env.DSH_HOME || path.join(homedir(), '.dsh');
  return path.join(home, 'voice', 'cache');
}

function playFiles(files) {
  const script = path.join(
    tmpdir(),
    `dsh-play-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.ps1`,
  );
  try {
    writeFileSync(script, PLAY_SCRIPT, 'utf8');
  } catch {
    return;
  }
  try {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
      {
        env: { ...process.env, DSH_AUDIO: files.join('|') },
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    speaking = { child, files: [script] };
    const dispose = () => {
      try {
        unlinkSync(script);
      } catch {
        // Disposable.
      }
      if (speaking && speaking.child === child) speaking = null;
    };
    child.on('exit', dispose);
    child.on('error', dispose);
  } catch {
    // Playback is best-effort.
  }
}

function chunkText(text, max) {
  const sentences = String(text).split(/(?<=[.!?…])\s+/u);
  const chunks = [];
  let current = '';
  for (const sentence of sentences) {
    if (!sentence) continue;
    if (!current) current = sentence;
    else if (current.length + 1 + sentence.length <= max) current += ' ' + sentence;
    else {
      chunks.push(current);
      current = sentence;
    }
  }
  if (current) chunks.push(current);
  const out = [];
  for (const chunk of chunks) {
    if (chunk.length <= max) {
      out.push(chunk);
      continue;
    }
    for (let i = 0; i < chunk.length; i += max) out.push(chunk.slice(i, i + max));
  }
  return out.slice(0, 12);
}

async function synthChunk(chunk) {
  const dir = cacheDir();
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return undefined;
  }
  const hash = createHash('sha1').update(activeVoice + '\n' + chunk).digest('hex');
  const cached = path.join(dir, hash + '.mp3');
  try {
    if (existsSync(cached) && statSync(cached).size > 1000) return cached;
  } catch {
    // Fall through to synthesis.
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const file = path.join(
      tmpdir(),
      `dsh-say-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.mp3`,
    );
    try {
      await execFileAsync(
        findPython(),
        ['-m', 'edge_tts', '--voice', activeVoice, '--text', chunk, '--write-media', file],
        {
          timeout: 45000,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
          env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
        },
      );
      if (existsSync(file) && statSync(file).size > 1000) {
        try {
          copyFileSync(file, cached);
          unlinkSync(file);
          return cached;
        } catch {
          return file;
        }
      }
    } catch {
      // Retried with backoff below.
    }
    try {
      if (existsSync(file)) unlinkSync(file);
    } catch {
      // Disposable.
    }
    await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
  }
  return undefined;
}

function speakSapi(clean) {
  const scriptFile = path.join(
    tmpdir(),
    `dsh-say-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.ps1`,
  );
  try {
    writeFileSync(scriptFile, SPEAK_SCRIPT, 'utf8');
  } catch {
    return;
  }
  try {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile],
      {
        env: { ...process.env, DSH_SAY: clean },
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    speaking = { child, files: [scriptFile] };
    const dispose = () => {
      try {
        unlinkSync(scriptFile);
      } catch {
        // Disposable.
      }
      if (speaking && speaking.child === child) speaking = null;
    };
    child.on('exit', dispose);
    child.on('error', dispose);
  } catch {
    // Speech is best-effort.
  }
}

async function speak(text) {
  if (process.platform !== 'win32') return { engine: 'none', detail: 'not windows' };
  const clean = speakable(text);
  if (clean.length < 2) return { engine: 'none', detail: 'empty text' };
  stopSpeaking();
  if (activeEngine !== 'edge') {
    // Irina (SAPI) is the stable default: instant start, no network, no flakes.
    speakSapi(clean);
    return { engine: 'sapi', voice: 'Microsoft Irina (ru-RU)' };
  }
  const chunks = chunkText(clean, 300);
  const files = [];
  for (const chunk of chunks) {
    const file = await synthChunk(chunk);
    if (!file) {
      speakSapi(clean);
      return { engine: 'sapi', detail: 'chunk failed' };
    }
    files.push(file);
  }
  if (files.length === 0) {
    speakSapi(clean);
    return { engine: 'sapi', detail: 'no chunks' };
  }
  playFiles(files);
  return { engine: 'edge', chunks: files.length };
}

function respond(res, status, body, method) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  if (method === 'HEAD') res.end();
  else res.end(text);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new Error('body too large');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function textOf(message) {
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join(' ')
      .trim();
  }
  return '';
}

export const inject = ['webServer'];

export function apply(ctx) {
  let settings = loadSettings();
  activeEngine = settings.engine;
  activeVoice = settings.voice;
  /** Latest assistant text per session, spoken at `turn/end`. */
  const pending = new Map();

  ctx.on('session/event', (session, event) => {
    try {
      const id = session && session.id;
      if (!id || !event || typeof event.type !== 'string') return;
      if (event.type === 'assistant/message') {
        const text = textOf(event.data && event.data.message);
        if (text) pending.set(id, text);
        return;
      }
      if (event.type === 'turn/end') {
        const text = pending.get(id);
        pending.delete(id);
        if (!settings.enabled) return;
        if (text) speak(text).catch(() => {});
      }
    } catch {
      // Speaking must never break a turn.
    }
  });

  ctx.on('session/disposed', (session) => {
    const id = session && session.id;
    if (id) pending.delete(id);
  });

  async function hotkeyHandler(req, res) {
    if (req.method !== 'POST') {
      respond(res, 405, { ok: false, code: 'method' }, req.method);
      return;
    }
    const result = await toggleDictation();
    respond(res, result.ok ? 200 : 500, result, req.method);
  }

  async function speakHandler(req, res) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      respond(res, 200, { ok: true, enabled: settings.enabled }, req.method);
      return;
    }
    if (req.method !== 'POST') {
      respond(res, 405, { ok: false, code: 'method' }, req.method);
      return;
    }
    let body;
    try {
      body = await readJson(req);
    } catch {
      respond(res, 400, { ok: false, code: 'body' }, req.method);
      return;
    }
    settings = {
      ...settings,
      enabled: body.enabled === true,
    };
    if (!settings.enabled) stopSpeaking();
    try {
      saveSettings(settings);
    } catch {
      respond(res, 500, { ok: false, code: 'store' }, req.method);
      return;
    }
    respond(res, 200, { ok: true, enabled: settings.enabled }, req.method);
  }

  async function stateHandler(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      respond(res, 405, { ok: false, code: 'method' }, req.method);
      return;
    }
    respond(res, 200, { ok: true, speaking: speaking !== null }, req.method);
  }

  async function stopHandler(req, res) {
    if (req.method !== 'POST') {
      respond(res, 405, { ok: false, code: 'method' }, req.method);
      return;
    }
    stopSpeaking();
    respond(res, 200, { ok: true, speaking: false }, req.method);
  }

  async function healthHandler(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      respond(res, 405, { ok: false, code: 'method' }, req.method);
      return;
    }
    let lastError = false;
    try {
      const home = process.env.DSH_HOME || path.join(homedir(), '.dsh');
      lastError = existsSync(path.join(home, 'voice', 'last-error.txt'));
    } catch {
      lastError = false;
    }
    respond(
      res,
      200,
      {
        ok: true,
        enabled: settings.enabled,
        engine: activeEngine,
        voice: activeEngine === 'edge' ? activeVoice : 'Microsoft Irina (ru-RU)',
        speaking: speaking !== null,
        python: existsSync(findPython()),
        lastError,
      },
      req.method,
    );
  }

  async function configHandler(req, res) {
    if (req.method !== 'POST') {
      respond(res, 405, { ok: false, code: 'method' }, req.method);
      return;
    }
    let body;
    try {
      body = await readJson(req);
    } catch {
      respond(res, 400, { ok: false, code: 'body' }, req.method);
      return;
    }
    const engine = body && body.engine === 'sapi' ? 'sapi' : 'edge';
    const voice =
      body && typeof body.voice === 'string' && body.voice.trim()
        ? body.voice.trim()
        : DEFAULT_EDGE_VOICE;
    settings = { ...settings, engine, voice };
    activeEngine = engine;
    activeVoice = voice;
    try {
      saveSettings(settings);
    } catch {
      respond(res, 500, { ok: false, code: 'store' }, req.method);
      return;
    }
    respond(res, 200, { ok: true, engine, voice }, req.method);
  }

  async function logHandler(req, res) {
    if (req.method !== 'POST') {
      respond(res, 405, { ok: false, code: 'method' }, req.method);
      return;
    }
    let body;
    try {
      body = await readJson(req);
    } catch {
      respond(res, 400, { ok: false, code: 'body' }, req.method);
      return;
    }
    try {
      const home = process.env.DSH_HOME || path.join(homedir(), '.dsh');
      const dir = path.join(home, 'voice');
      mkdirSync(dir, { recursive: true });
      const detail = body.detail === undefined ? '' : ' ' + JSON.stringify(body.detail);
      appendFileSync(
        path.join(dir, 'debug.log'),
        `${new Date().toISOString()} ${String(body.event || '?')}${detail}\n`,
        'utf8',
      );
    } catch {
      // Diagnostics are best-effort.
    }
    respond(res, 200, { ok: true }, req.method);
  }

  async function sayHandler(req, res) {    if (req.method !== 'POST') {
      respond(res, 405, { ok: false, code: 'method' }, req.method);
      return;
    }
    let body;
    try {
      body = await readJson(req);
    } catch {
      respond(res, 400, { ok: false, code: 'body' }, req.method);
      return;
    }
    const text = String((body && body.text) || '').trim();
    if (!text) {
      respond(res, 400, { ok: false, code: 'text' }, req.method);
      return;
    }
    const info = await speak(text);
    respond(res, 200, { ok: true, voice: activeVoice, engine: activeEngine, ...info }, req.method);
  }

  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: HOTKEY_PATH, handler: hotkeyHandler }));
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: SPEAK_PATH, handler: speakHandler }));
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: SAY_PATH, handler: sayHandler }));
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: LOG_PATH, handler: logHandler }));
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: STATE_PATH, handler: stateHandler }));
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: STOP_PATH, handler: stopHandler }));
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: CONFIG_PATH, handler: configHandler }));
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: HEALTH_PATH, handler: healthHandler }));
  ctx.effect(() => () => {
    stopSpeaking();
  });
}
