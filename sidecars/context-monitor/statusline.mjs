#!/usr/bin/env node
// CLI statusLine renderer for Antigravity CLI (`agy`).
// Reads a StatusLineData JSON object from stdin and prints a single-line ANSI
// summary powered by ./metrics.mjs. Zero dependencies.

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  firstConcreteModelName,
  firstNonEmptyModelName,
  getConversationMetrics,
  isOpaquePlaceholderModelId,
} from './metrics.mjs';

export function fmtCompact(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return `${Math.trunc(v)}`;
}

const EFFORT_RE = /^(?:minimal|low|medium|med|high|max|xhigh|extra(?:\s+high)?|thinking|fast|standard|none|auto)$/i;

export function splitModelAndEffort(rawModel, explicitEffort = '') {
  let s = String(rawModel || '').trim();
  if (s.startsWith('models/')) {
    s = s.slice('models/'.length);
  }
  let effort = String(explicitEffort || '').trim();
  const m = s.match(/\(([^()]+)\)\s*$/);
  if (m) {
    const inParens = m[1].trim();
    if (EFFORT_RE.test(inParens)) {
      s = s.slice(0, m.index).trim();
      if (!effort) effort = inParens;
    }
  }
  const pm = s.match(/^MODEL_PLACEHOLDER_(.+)$/i);
  if (pm) {
    s = `Model ${pm[1]}`;
  }
  return { model: s || 'Gemini', effort };
}

export function resolveGitBranch(data, fallbackCwd = process.cwd()) {
  const vcs = data?.vcs;
  if (vcs && typeof vcs === 'object' && !Array.isArray(vcs)) {
    const b = String(vcs.branch || '').trim();
    if (b) return { branch: b, dirty: Boolean(vcs.dirty) };
  }
  const wt = data?.worktree;
  if (wt && typeof wt === 'object' && !Array.isArray(wt)) {
    const b = String(wt.branch || '').trim();
    if (b) return { branch: b, dirty: Boolean(wt.dirty) };
  }
  const ws = data?.workspace;
  let startDir = '';
  if (ws && typeof ws === 'object' && !Array.isArray(ws)) {
    startDir = String(ws.current_dir || ws.project_dir || '').trim();
  }
  if (!startDir) {
    startDir = String(data?.cwd || fallbackCwd || '').trim();
  }
  if (!startDir) return { branch: '', dirty: false };

  let cur = resolve(startDir);
  for (let depth = 0; depth < 12; depth++) {
    const gitEntry = join(cur, '.git');
    let headFile = '';
    try {
      if (existsSync(gitEntry)) {
        const st = statSync(gitEntry);
        if (st.isDirectory()) {
          headFile = join(gitEntry, 'HEAD');
        } else if (st.isFile()) {
          const line = readFileSync(gitEntry, 'utf-8').split(/\r?\n/)[0].trim();
          if (line.startsWith('gitdir:')) {
            const gdir = line.slice('gitdir:'.length).trim();
            const resolvedGitDir = isAbsolute(gdir) ? gdir : resolve(cur, gdir);
            headFile = join(resolvedGitDir, 'HEAD');
          }
        }
      }
    } catch {
      // ignore unreadable .git entry
    }
    if (headFile && existsSync(headFile)) {
      try {
        const ref = readFileSync(headFile, 'utf-8').split(/\r?\n/)[0].trim();
        if (ref.startsWith('ref: refs/heads/')) {
          return { branch: ref.slice('ref: refs/heads/'.length), dirty: false };
        }
        if (ref.startsWith('ref: ')) {
          return { branch: ref.split('/').pop() || '', dirty: false };
        }
        if (ref.length >= 7) {
          return { branch: ref.slice(0, 7), dirty: false };
        }
      } catch {
        // ignore unreadable HEAD
      }
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { branch: '', dirty: false };
}

function defaultCliSettingsPath() {
  if (process.env.AGY_CLI_SETTINGS_PATH) {
    return resolve(process.env.AGY_CLI_SETTINGS_PATH);
  }
  const geminiRoot = process.env.AGY_GEMINI_ROOT || join(homedir(), '.gemini');
  return join(geminiRoot, 'antigravity-cli', 'settings.json');
}

function readSettingsModel(settingsPath = defaultCliSettingsPath()) {
  try {
    if (settingsPath && existsSync(settingsPath)) {
      const cfg = JSON.parse(readFileSync(settingsPath, 'utf-8'));
      return String(cfg?.model || '').trim();
    }
  } catch {
    // ignore missing or malformed settings.json during statusline render
  }
  return '';
}

function normalizeTranscriptPath(rawPath) {
  let s = String(rawPath || '').trim();
  if (s.startsWith('file://')) {
    try {
      s = fileURLToPath(s);
    } catch {
      s = s.replace(/^file:\/\//, '');
    }
  }
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) {
    const home = process.env.HOME || process.env.USERPROFILE || homedir();
    return s === '~' ? home : join(home, s.slice(2));
  }
  return s;
}

export async function formatStatusLine(data, options = {}) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return '';

  const convId = String(data.conversation_id || data.session_id || '').trim();
  const rawTranscriptPath = normalizeTranscriptPath(data.transcript_path);

  const modelInfo = data.model;
  let stdinModel = '';
  let stdinEffort = '';
  if (modelInfo && typeof modelInfo === 'object' && !Array.isArray(modelInfo)) {
    stdinModel =
      firstConcreteModelName(modelInfo.display_name, modelInfo.id) ||
      firstNonEmptyModelName(modelInfo.display_name, modelInfo.id);
    stdinEffort = String(modelInfo.effort || '').trim();
  } else if (typeof modelInfo === 'string') {
    stdinModel = modelInfo.trim();
  }

  const settingsModel = readSettingsModel(options.settingsPath);
  const fallbackModel = firstConcreteModelName(stdinModel, settingsModel) || 'Gemini 3.1 Pro (High)';

  let metrics = options.metrics || null;
  if (!metrics) {
    const hasConvId = Boolean(convId && convId !== 'default');
    const hasTranscript = Boolean(rawTranscriptPath && existsSync(rawTranscriptPath));
    if (hasConvId || hasTranscript) {
      metrics = await getConversationMetrics(hasConvId ? convId : '', 'auto', {
        transcriptPath: rawTranscriptPath,
        fallbackModel,
        includeRecent: false,
        rpcTimeoutMs: 400,
      });
    }
  }

  const transcriptModel = metrics?.detectedModel || '';
  const rawModelStr =
    firstConcreteModelName(stdinModel, transcriptModel, settingsModel) ||
    firstNonEmptyModelName(stdinModel, transcriptModel, settingsModel, 'Gemini');
  let { model: modelLabel, effort: effortLabel } = splitModelAndEffort(rawModelStr, stdinEffort);

  if (!effortLabel) {
    for (const candidate of [transcriptModel, settingsModel]) {
      if (!candidate || isOpaquePlaceholderModelId(candidate)) continue;
      const parsed = splitModelAndEffort(candidate);
      if (parsed.effort && parsed.model.toLowerCase() === modelLabel.toLowerCase()) {
        effortLabel = parsed.effort;
        break;
      }
    }
  }

  const { branch, dirty } = resolveGitBranch(data, options.cwd);

  const cw = data.context_window && typeof data.context_window === 'object' ? data.context_window : {};
  const cur = cw.current_usage && typeof cw.current_usage === 'object' ? cw.current_usage : {};
  const summary = metrics?.summary || {};
  const turnCount = Number(summary.turnCount || 0);
  const modelCount = Number(summary.modelCount || 0);
  const checkpointCount = Number(summary.checkpointCount || 0);

  // Last request's prompt; input_tokens excludes cache reads and cache writes.
  let inUncached = Number(cur.input_tokens || 0);
  let inCached = Number(cur.cache_read_input_tokens || 0);
  let cacheWrite = Number(cur.cache_creation_input_tokens || 0);
  if (inUncached + inCached + cacheWrite === 0 && turnCount > 0) {
    inUncached = Number(summary.lastUncachedTokens || 0);
    inCached = Number(summary.lastCachedTokens || 0);
    cacheWrite = Number(summary.lastCacheWriteTokens || 0);
  }
  const promptTokens = inUncached + inCached + cacheWrite;
  const cacheHitPct = promptTokens > 0 ? (inCached / promptTokens) * 100 : 0;

  // The host computes used_percentage from total_input + total_output, so the
  // gauge shows that count; without totals it falls back to the last prompt.
  const ctxSize = Number(cw.context_window_size || summary.maxContext || 1048576);
  const hostUsed = Number(cw.total_input_tokens || 0) + Number(cw.total_output_tokens || 0);
  const ctxUsed = hostUsed > 0 ? hostUsed : promptTokens;
  const hostPct = Number(cw.used_percentage);
  const usedPct =
    hostUsed > 0 && Number.isFinite(hostPct) && hostPct > 0
      ? hostPct
      : ctxSize > 0
        ? (ctxUsed / ctxSize) * 100
        : 0;

  const avgE2eTps = Number(summary.avgE2eTps || 0);
  const avgDecodeTps = Number(summary.avgDecodeTps || 0);
  const tpsVal = avgE2eTps || avgDecodeTps || 0;

  const RESET = '\x1b[0m';
  const BOLD = '\x1b[1m';
  const DIM = '\x1b[2m';
  const RED = '\x1b[31m';
  const GREEN = '\x1b[32m';
  const YELLOW = '\x1b[33m';
  const BLUE = '\x1b[34m';
  const MAGENTA = '\x1b[35m';
  const CYAN = '\x1b[36m';

  const ctxColor = usedPct >= 80 ? RED : usedPct >= 50 ? YELLOW : GREEN;
  const barWidth = 8;
  const filled = Math.min(barWidth, Math.max(0, Math.round((usedPct / 100) * barWidth)));
  const bar = '█'.repeat(filled) + '░'.repeat(barWidth - filled);

  let modelStr = `${BOLD}${BLUE}${modelLabel}${RESET}`;
  if (effortLabel) {
    modelStr += ` ${YELLOW}[${effortLabel}]${RESET}`;
  }

  const compactBadge =
    checkpointCount > 0
      ? `${YELLOW}(Compact: ${checkpointCount})${RESET}`
      : `${DIM}(Compact: 0)${RESET}`;
  const turnsStr = `${turnCount} ${compactBadge}`;

  let tpsStr = tpsVal > 0 ? `~${Math.round(tpsVal)} tok/s` : '-- tok/s';
  if (avgDecodeTps > 0 && Math.abs(avgDecodeTps - tpsVal) >= 1) {
    tpsStr += ` ${DIM}(Dec ${Math.round(avgDecodeTps)})${RESET}`;
  }

  const parts = [modelStr];
  if (branch) {
    const dirtyMark = dirty ? `${YELLOW}*${RESET}` : '';
    parts.push(`${CYAN}⎇ ${branch}${RESET}${dirtyMark}`);
  }
  parts.push(
    `Turns: ${turnsStr}`,
    `Ctx: ${ctxColor}${fmtCompact(ctxUsed)}/${fmtCompact(ctxSize)} (${usedPct.toFixed(1)}%) [${bar}]${RESET}`,
    `Cache: ${CYAN}${cacheHitPct.toFixed(1)}%${RESET} ${DIM}(${fmtCompact(inCached)})${RESET}`
  );
  // Session totals need the transcript; the payload alone describes one request.
  if (turnCount > 0) {
    const cost = Number(summary.totalCostUsd || 0);
    const costStr = cost >= 1.0 ? `$${cost.toFixed(2)}` : `$${cost.toFixed(3)}`;
    parts.push(`ΣTok: ${fmtCompact(summary.sessionTotalTokens)} ${GREEN}(${costStr})${RESET}`);
  }
  const avgLabel = modelCount > 1 ? `Avg(${modelCount}m)` : 'Avg';
  parts.push(`${avgLabel}: ${MAGENTA}${tpsStr}${RESET}`);

  return parts.join(` ${DIM}│${RESET} `);
}

function realPath(p) {
  return existsSync(p) ? realpathSync(p) : resolve(p);
}

// The CLI can keep stdin open without writing or closing it (antigravity-cli#698),
// so stop at the first complete JSON object, or give up after timeoutMs.
export function readStdinJson(stream = process.stdin, timeoutMs = 1000) {
  return new Promise((resolveRead) => {
    let raw = '';
    let settled = false;
    const finish = (data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.destroy();
      resolveRead(data);
    };
    const tryParse = () => {
      try {
        return JSON.parse(raw);
      } catch {
        return undefined;
      }
    };
    const timer = setTimeout(() => finish(tryParse() ?? null), timeoutMs);
    stream.setEncoding('utf-8');
    stream.on('data', (chunk) => {
      raw += chunk;
      const data = tryParse();
      if (data !== undefined) finish(data);
    });
    stream.on('end', () => finish(tryParse() ?? null));
    stream.on('error', () => finish(null));
  });
}

const isMain =
  process.argv[1] && realPath(process.argv[1]) === realPath(fileURLToPath(import.meta.url));
if (isMain) {
  let data = null;
  try {
    data = await readStdinJson();
  } catch {
    // unusable stdin handle: render nothing
  }
  if (!data) process.exit(0);
  formatStatusLine(data)
    .then((line) => {
      if (line) process.stdout.write(`${line}\n`);
    })
    .catch(() => {
      process.exit(0);
    });
}
