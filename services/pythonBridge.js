/**
 * pythonBridge.js — Cyber Rakshak Node.js ↔ Python IPC Bridge
 * =============================================================
 * Spawns the Python security engine as a child process, passes a JSON
 * payload via sys.argv[1], buffers stdout, parses the JSON result, and
 * resolves a Promise with the structured response.
 *
 * Features:
 *  - Auto-detects 'python' vs 'python3' on the host system
 *  - Configurable per-call timeout (default: 30 s)
 *  - Non-fatal stderr logging (Python warnings don't reject the promise)
 *  - Graceful child-process kill on timeout
 *  - Returns { success: false, error: "..." } on all failure modes
 *    so Express routes never receive an unhandled rejection
 */

'use strict';

const { spawn }  = require('child_process');
const fs         = require('fs');
const path       = require('path');
const os         = require('os');

// ── Configuration ──────────────────────────────────────────────────────────

/** Absolute path to the Python security engine script */
const SCRIPT_PATH = path.join(__dirname, 'security', 'security_engine.py');

/** Default timeout per Python call (milliseconds) */
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Cached Python executable name after first successful detection.
 * Set to null to force re-detection on every call (not recommended).
 */
let cachedPythonBin = null;

// ── Python Binary Detection ─────────────────────────────────────────────────

/**
 * Detect the correct Python 3 executable name on the host system.
 * Tries 'python' first (Windows default), then 'python3' (Linux/macOS).
 * Caches the result in `cachedPythonBin` after the first successful call.
 *
 * @returns {Promise<string>} Resolves with 'python' or 'python3'
 * @throws  {Error} If neither binary is found or returns Python 3
 */
/**
 * Return standard Windows Python 3 installation paths in case Python was
 * installed after the current terminal/IDE process started (stale PATH).
 */
function getWindowsPythonFallbacks() {
  const roots = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Python') : null,
    'C:\\Program Files',
    'C:\\'
  ].filter(Boolean);

  const found = [];
  for (const root of roots) {
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true });
      const pythonDirs = entries
        .filter((e) => e.isDirectory() && /^Python3\d+$/i.test(e.name))
        .sort((a, b) => b.name.localeCompare(a.name));
      for (const dir of pythonDirs) {
        const exe = path.join(root, dir.name, 'python.exe');
        if (fs.existsSync(exe)) found.push(exe);
      }
    } catch (_) {}
  }
  return found;
}

function detectPythonBin() {
  if (cachedPythonBin) return Promise.resolve(cachedPythonBin);

  return new Promise((resolve, reject) => {
    // On Windows, prefer real installed Python 3 executables before PATH aliases
    // (which may hit Microsoft Store stubs), then try standard PATH commands.
    const candidates = os.platform() === 'win32'
      ? [...getWindowsPythonFallbacks(), 'python', 'python3', 'py']
      : ['python3', 'python'];

    let tried = 0;

    function tryNext() {
      if (tried >= candidates.length) {
        return reject(new Error(
          'Python 3 not found. Install Python 3 and ensure it is in your PATH.\n' +
          `Tried: ${candidates.join(', ')}`
        ));
      }

      const bin = candidates[tried++];
      const probe = spawn(bin, ['--version'], {
        timeout: 15000,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
      let output = '';
      let done = false;

      const advance = () => {
        if (done) return;
        done = true;
        tryNext();
      };

      probe.stdout.on('data', (d) => { output += d.toString(); });
      probe.stderr.on('data', (d) => { output += d.toString(); }); // 'python --version' writes to stderr on 2.x

      probe.on('close', (code) => {
        if (done) return;
        const versionStr = output.trim();
        // Must be Python 3.x
        if (code === 0 && versionStr.startsWith('Python 3')) {
          done = true;
          cachedPythonBin = bin;
          console.log(`[PythonBridge] ✅ Using Python binary: '${bin}' (${versionStr})`);
          return resolve(bin);
        }
        advance();
      });

      probe.on('error', advance);
    }

    tryNext();
  });
}

// ── Core Bridge Function ────────────────────────────────────────────────────

/**
 * callPython(action, params, timeoutMs?)
 * ─────────────────────────────────────
 * Spawns the Python security engine and returns a Promise that resolves
 * with the parsed JSON result.
 *
 * @param   {string} action      - Action name (e.g. 'analyze_url')
 * @param   {object} params      - Parameters merged into the JSON payload (e.g. { host: '...' })
 * @param   {number} [timeoutMs] - Optional override timeout in milliseconds
 * @returns {Promise<object>}    - Resolves with { success, ...fields } from Python stdout
 *
 * @example
 *   const result = await callPython('analyze_url', { url: 'http://evil.xyz' });
 *   // result.risk_score, result.risk_tier, result.indicators ...
 */
async function callPython(action, params = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  // Build the JSON payload
  const payload = JSON.stringify({ action, ...params });

  // Detect Python binary (cached after first call)
  let pythonBin;
  try {
    pythonBin = await detectPythonBin();
  } catch (detectionErr) {
    console.error('[PythonBridge] ❌ Python detection failed:', detectionErr.message);
    return {
      success: false,
      error:   'Python runtime not available. ' + detectionErr.message,
      action
    };
  }

  return new Promise((resolve) => {
    let stdoutBuffer = '';
    let stderrBuffer = '';
    let isSettled    = false;
    let killTimer    = null;

    /** Safely settle the promise once */
    const settle = (resultObj) => {
      if (isSettled) return;
      isSettled = true;
      if (killTimer) clearTimeout(killTimer);
      resolve(resultObj);
    };

    // Spawn the Python process — passing the JSON payload as argv[1]
    const child = spawn(pythonBin, [SCRIPT_PATH, payload], {
      stdio: ['ignore', 'pipe', 'pipe'],   // stdin closed, capture stdout+stderr
      windowsHide: true                    // hide console window on Windows
    });

    // ── stdout — primary result channel ──────────────────────────────────
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk.toString('utf8');
    });

    // ── stderr — log non-fatally; Python warnings/tracebacks go here ──────
    child.stderr.on('data', (chunk) => {
      stderrBuffer += chunk.toString('utf8');
    });

    // ── Process exit ─────────────────────────────────────────────────────
    child.on('close', (exitCode, signal) => {
      // Log any stderr output as a warning (never fatal)
      if (stderrBuffer.trim()) {
        console.warn(
          `[PythonBridge] ⚠️  Python stderr (action=${action}, code=${exitCode}):\n` +
          stderrBuffer.trim().slice(0, 800)
        );
      }

      if (!stdoutBuffer.trim()) {
        // No output at all — abnormal exit
        settle({
          success: false,
          error:   `Python process exited with code ${exitCode ?? signal} and produced no output.`,
          action,
          stderr:  stderrBuffer.trim().slice(0, 400) || null
        });
        return;
      }

      // Parse JSON from stdout
      try {
        // Find the last complete JSON object in the buffer
        // (handles any stray print() calls before the final JSON)
        const jsonMatch = stdoutBuffer.match(/(\{[\s\S]*\})\s*$/);
        const jsonStr = jsonMatch ? jsonMatch[1] : stdoutBuffer.trim();
        const parsed = JSON.parse(jsonStr);
        settle(parsed);
      } catch (parseErr) {
        console.error('[PythonBridge] ❌ Failed to parse Python stdout as JSON:', parseErr.message);
        console.error('[PythonBridge]    Raw stdout (first 500 chars):', stdoutBuffer.slice(0, 500));
        settle({
          success: false,
          error:   'Python engine returned invalid JSON: ' + parseErr.message,
          action,
          raw:     stdoutBuffer.slice(0, 300)
        });
      }
    });

    // ── Spawn error (binary not found, permission denied, etc.) ───────────
    child.on('error', (spawnErr) => {
      console.error(`[PythonBridge] ❌ Spawn error (${pythonBin}):`, spawnErr.message);
      // Reset cache so next call retries detection
      cachedPythonBin = null;
      settle({
        success: false,
        error:   `Failed to spawn Python process: ${spawnErr.message}`,
        action
      });
    });

    // ── Timeout guard ─────────────────────────────────────────────────────
    killTimer = setTimeout(() => {
      if (!isSettled) {
        console.warn(`[PythonBridge] ⏱️  Timeout (${timeoutMs}ms) reached for action='${action}'. Killing child.`);
        try { child.kill('SIGTERM'); } catch (_) { /* ignore */ }
        settle({
          success:   false,
          error:     `Python security engine timed out after ${timeoutMs}ms for action '${action}'.`,
          action,
          timed_out: true
        });
      }
    }, timeoutMs);
  });
}

// ── Convenience Wrappers ────────────────────────────────────────────────────

/**
 * Analyse a URL for phishing and threat indicators.
 * @param   {string} url         - The URL to analyse
 * @param   {number} [timeout]   - Optional timeout override in ms
 * @returns {Promise<object>}
 */
function analyzeUrl(url, timeout) {
  return callPython('analyze_url', { url }, timeout);
}

// ── Exports ─────────────────────────────────────────────────────────────────

module.exports = {
  callPython,
  analyzeUrl,
  detectPythonBin,          // exported for health-check route
  SCRIPT_PATH,
  DEFAULT_TIMEOUT_MS
};
