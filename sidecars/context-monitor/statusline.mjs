#!/usr/bin/env node
// CLI statusLine renderer for Antigravity CLI (`agy`).
// Reads a StatusLineData JSON object from stdin and prints a single-line ANSI
// summary powered by ./metrics.mjs. Zero dependencies.

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  firstConcreteModelName,
  firstNonEmptyModelName,
  getConversationMetrics,
  isOpaquePlaceholderModelId,
  parseAutoCompactOverride,
} from './metrics.mjs';

export function stripAnsi(s) {
  return String(s ?? '').replace(/\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g, '');
}

function visibleWidth(s) {
  return [...stripAnsi(s)].length;
}

function sanitizeTitleText(s) {
  return stripAnsi(s).replace(/[\x00-\x1f\x7f]/g, '').trim();
}

function fmtCost(cost) {
  return cost >= 1.0 ? `$${cost.toFixed(2)}` : `$${cost.toFixed(3)}`;
}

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
  let vcsType = '';
  let vcsDirty = false;
  if (vcs && typeof vcs === 'object' && !Array.isArray(vcs)) {
    const b = String(vcs.branch || '').trim();
    vcsDirty = Boolean(vcs.dirty);
    if (b) return { branch: b, dirty: vcsDirty };
    vcsType = String(vcs.type || '').trim().toLowerCase();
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
          return { branch: ref.slice('ref: refs/heads/'.length), dirty: vcsDirty };
        }
        if (ref.startsWith('ref: ')) {
          return { branch: ref.split('/').pop() || '', dirty: vcsDirty };
        }
        if (ref.length >= 7) {
          return { branch: ref.slice(0, 7), dirty: vcsDirty };
        }
      } catch {
        // ignore unreadable HEAD
      }
      break;
    }
    if (vcsType === 'hg') {
      const hgDir = join(cur, '.hg');
      try {
        if (existsSync(hgDir)) {
          const hgBranchFile = join(hgDir, 'branch');
          if (existsSync(hgBranchFile)) {
            const b = readFileSync(hgBranchFile, 'utf-8').split(/\r?\n/)[0].trim();
            if (b) return { branch: b, dirty: vcsDirty };
          }
          break;
        }
      } catch {
        // ignore unreadable .hg entry
      }
    } else if (vcsType === 'jj') {
      try {
        if (existsSync(join(cur, '.jj'))) {
          return { branch: '', dirty: false };
        }
      } catch {
        // ignore unreadable .jj entry
      }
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

function parseOrchestratorEntry(entry) {
  if (!entry) return null;
  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    if (!trimmed) return null;
    if (EFFORT_RE.test(trimmed)) return { model: '', effort: trimmed };
    return splitModelAndEffort(trimmed);
  }
  if (typeof entry === 'object' && !Array.isArray(entry)) {
    const rawModel = firstNonEmptyModelName(
      entry.display_name,
      entry.displayName,
      entry.model,
      entry.id
    );
    const rawEffort = String(
      entry.effort || entry.thinking || entry.thinking_effort || entry.reasoning_effort || ''
    ).trim();
    if (!rawModel && !rawEffort) return null;
    if (!rawModel) return { model: '', effort: rawEffort };
    return splitModelAndEffort(rawModel, rawEffort);
  }
  return null;
}

function readCliSettings(settingsPath = defaultCliSettingsPath()) {
  try {
    if (settingsPath && existsSync(settingsPath)) {
      const cfg = JSON.parse(readFileSync(settingsPath, 'utf-8'));
      const model = String(cfg?.model || '').trim();
      const orchRaw = cfg?.orchestrator;
      const orchestrator =
        orchRaw && typeof orchRaw === 'object' && !Array.isArray(orchRaw)
          ? {
              planner: parseOrchestratorEntry(orchRaw.planner),
              executor: parseOrchestratorEntry(orchRaw.executor),
              effort: String(
                orchRaw.effort || orchRaw.thinking || orchRaw.thinking_effort || ''
              ).trim(),
            }
          : null;
      return { model, orchestrator };
    }
  } catch {
    // ignore missing or malformed settings.json during statusline render
  }
  return { model: '', orchestrator: null };
}

const MODEL_VARIANT_RE =
  /\b(?:neon|argon|carbon|hydrogen|opus|sonnet|haiku|flash|pro|3\.1|3\.6|3\.7|3\.8|4\.6|5\.5)\b/gi;

function extractVariantTokens(str) {
  const norm = String(str || '')
    .toLowerCase()
    .replace(/(\d)-(\d)/g, '$1.$2');
  return new Set(norm.match(MODEL_VARIANT_RE) || []);
}

function resolveOrchestratorConfig(modelLabel, rawModelStr, orchestrator) {
  if (!orchestrator) return { effort: '', matchedModel: '' };
  const isOrch = /\borchestrator\b/i.test(modelLabel) || /\borchestrator\b/i.test(rawModelStr);
  if (!isOrch) return { effort: '', matchedModel: '' };

  const modelVariants = extractVariantTokens(`${modelLabel} ${rawModelStr}`);
  const candidates = [orchestrator.planner, orchestrator.executor].filter(Boolean);

  if (modelVariants.size > 0) {
    for (const cand of candidates) {
      if (!cand.model && cand.effort) {
        return { effort: cand.effort, matchedModel: '' };
      }
      const candVariants = extractVariantTokens(cand.model);
      const matches = [...modelVariants].some((v) => candVariants.has(v));
      if (matches) {
        return { effort: cand.effort || '', matchedModel: cand.model || '' };
      }
    }
    return { effort: '', matchedModel: '' };
  }

  const primary = orchestrator.planner || orchestrator.executor;
  return {
    effort: primary?.effort || orchestrator.effort || '',
    matchedModel: primary?.model || '',
  };
}

function extractQuotaBuckets(quota) {
  if (!quota || typeof quota !== 'object') return [];
  const source = Array.isArray(quota)
    ? quota
    : Array.isArray(quota.buckets)
      ? quota.buckets
      : quota.buckets && typeof quota.buckets === 'object'
        ? quota.buckets
        : quota;

  const rawEntries = Array.isArray(source)
    ? source.map((b) => [String(b?.id || b?.name || b?.bucket || b?.key || '').trim(), b])
    : Object.entries(source).map(([k, b]) => [
        String(b?.id || b?.name || b?.bucket || k).trim(),
        b,
      ]);

  const valid = [];
  for (const [id, b] of rawEntries) {
    if (!b || typeof b !== 'object' || Array.isArray(b)) continue;
    if (b.disabled) continue;
    const rawFrac = b.remaining_fraction ?? b.remainingFraction;
    if (
      rawFrac === null ||
      rawFrac === undefined ||
      typeof rawFrac === 'boolean' ||
      (typeof rawFrac === 'string' && rawFrac.trim() === '')
    ) {
      continue;
    }
    const frac = Number(rawFrac);
    if (!Number.isFinite(frac)) continue;
    valid.push({ id: id.toLowerCase(), remainingFraction: frac });
  }

  if (valid.length === 0 && !Array.isArray(quota)) {
    const rawFrac = quota.remaining_fraction ?? quota.remainingFraction;
    if (
      !quota.disabled &&
      rawFrac !== null &&
      rawFrac !== undefined &&
      typeof rawFrac !== 'boolean' &&
      !(typeof rawFrac === 'string' && rawFrac.trim() === '')
    ) {
      const frac = Number(rawFrac);
      if (Number.isFinite(frac)) {
        valid.push({ id: '', remainingFraction: frac });
      }
    }
  }
  return valid;
}

function selectQuotaBucket(quota, modelContextStr) {
  const buckets = extractQuotaBuckets(quota);
  if (buckets.length === 0) return null;

  const m = String(modelContextStr || '').toLowerCase();
  let familyIds = null;
  if (/\b(?:claude|opus|sonnet|haiku)\b/.test(m)) {
    familyIds = new Set(['3p-5h', '3p-weekly']);
  } else if (/\b(?:gemini|argon|carbon|neon|hydrogen|orchestrator)\b/.test(m)) {
    familyIds = new Set(['gemini-5h', 'gemini-weekly']);
  }

  const pool = familyIds ? buckets.filter((b) => familyIds.has(b.id)) : [];
  const candidates = pool.length > 0 ? pool : buckets;
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    if (candidates[i].remainingFraction < best.remainingFraction) {
      best = candidates[i];
    }
  }
  return best;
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

async function resolveStatusContext(data, options = {}) {
  const convId = String(data.conversation_id || data.session_id || '').trim();
  const rawTranscriptPath = normalizeTranscriptPath(data.transcript_path);

  const modelInfo = data.model;
  let stdinModel = '';
  let stdinModelId = '';
  let stdinEffort = '';
  if (modelInfo && typeof modelInfo === 'object' && !Array.isArray(modelInfo)) {
    stdinModel =
      firstConcreteModelName(modelInfo.display_name, modelInfo.id) ||
      firstNonEmptyModelName(modelInfo.display_name, modelInfo.id);
    stdinModelId = firstConcreteModelName(modelInfo.id);
    stdinEffort = String(modelInfo.effort || '').trim();
  } else if (typeof modelInfo === 'string') {
    stdinModel = modelInfo.trim();
  }

  const cliSettings = readCliSettings(options.settingsPath);
  const settingsModel = cliSettings.model;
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
  const hasExplicitModel = Boolean(
    firstNonEmptyModelName(stdinModel, transcriptModel, settingsModel)
  );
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

  const orchResolved = resolveOrchestratorConfig(
    modelLabel,
    `${rawModelStr} ${stdinModelId}`.trim(),
    cliSettings.orchestrator
  );
  if (!effortLabel && orchResolved.effort) {
    effortLabel = orchResolved.effort;
  }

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
  const physicalMax = Number(cw.context_window_size || summary.maxContext || 1048576);
  const rawOverride = options.autoCompactOverride ?? process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
  const overrideLimit =
    parseAutoCompactOverride(rawOverride, physicalMax) ||
    (summary.compactionLimitSource === 'override' ? Number(summary.compactionMaxContext || 0) : 0);
  const hostUsed = Number(cw.total_input_tokens || 0) + Number(cw.total_output_tokens || 0);
  const ctxUsed = hostUsed > 0 ? hostUsed : promptTokens;
  const hostPct = Number(cw.used_percentage);
  const hasHostPct = hostUsed > 0 && Number.isFinite(hostPct) && hostPct > 0;
  const ctxSize = hasHostPct
    ? Number(cw.context_window_size || overrideLimit || summary.maxContext || 1048576)
    : overrideLimit > 0
      ? overrideLimit
      : physicalMax;
  const usedPct = hasHostPct
    ? hostPct
    : ctxSize > 0
      ? (ctxUsed / ctxSize) * 100
      : 0;
  const hasContextData =
    turnCount > 0 ||
    hostUsed > 0 ||
    promptTokens > 0 ||
    (cw.used_percentage !== undefined &&
      cw.used_percentage !== null &&
      cw.used_percentage !== '' &&
      Number.isFinite(hostPct));

  const quotaModelContext =
    orchResolved.matchedModel && !extractVariantTokens(modelLabel).size
      ? orchResolved.matchedModel
      : `${modelLabel} ${rawModelStr}`;

  return {
    metrics,
    summary,
    hasExplicitModel,
    modelLabel,
    effortLabel,
    quotaModelContext,
    turnCount,
    modelCount,
    checkpointCount,
    inCached,
    cacheHitPct,
    ctxUsed,
    ctxSize,
    usedPct,
    hasContextData,
  };
}

function truncateModel(label, maxLen) {
  const chars = [...label];
  if (chars.length <= maxLen) return label;
  if (maxLen <= 1) return chars.slice(0, Math.max(0, maxLen)).join('');
  return `${chars.slice(0, maxLen - 1).join('')}…`;
}

export async function formatStatusLine(data, options = {}) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return '';

  const ctx = await resolveStatusContext(data, options);
  const {
    summary,
    modelLabel,
    effortLabel,
    quotaModelContext,
    turnCount,
    modelCount,
    checkpointCount,
    inCached,
    cacheHitPct,
    ctxUsed,
    ctxSize,
    usedPct,
  } = ctx;
  const { branch, dirty } = resolveGitBranch(data, options.cwd);

  const avgE2eTps = Number(summary.avgE2eTps || 0);
  const avgDecodeTps = Number(summary.avgDecodeTps || 0);
  const tpsVal = avgE2eTps || avgDecodeTps || 0;
  const hasDecSuffix = avgDecodeTps > 0 && Math.abs(avgDecodeTps - tpsVal) >= 1;

  const quota = selectQuotaBucket(data.quota, quotaModelContext);
  const runningSubagents = Array.isArray(data.subagents)
    ? data.subagents.filter((s) => s && s.status === 'running').length
    : 0;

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
  const makeBar = (width) => {
    const filled = Math.min(width, Math.max(0, Math.round((usedPct / 100) * width)));
    return '█'.repeat(filled) + '░'.repeat(width - filled);
  };

  const renderAtTier = (tier) => {
    const dropDecAndZeroCompact = tier >= 1;
    const dropCacheCount = tier >= 2;
    const dropBranch = tier >= 3;
    const dropTurns = tier >= 4;
    const dropCost = tier >= 5;
    const dropCache = tier >= 6;
    const dropQuota = tier >= 7;
    const dropSubagents = tier >= 8;
    const barWidth = tier >= 10 ? 0 : tier >= 9 ? 4 : 8;
    const compactCtx = tier >= 11;
    const dropEffort = tier >= 12;
    const dropAvgPrefix = tier >= 13;
    const tightLayout = tier >= 14;

    const sep = tightLayout ? `${DIM}│${RESET}` : ` ${DIM}│${RESET} `;

    const buildParts = (effectiveModelLabel) => {
      let modelStr = `${BOLD}${BLUE}${effectiveModelLabel}${RESET}`;
      if (effortLabel && !dropEffort) {
        modelStr += ` ${YELLOW}[${effortLabel}]${RESET}`;
      }

      const parts = [modelStr];

      if (branch && !dropBranch) {
        const dirtyMark = dirty ? `${YELLOW}*${RESET}` : '';
        parts.push(`${CYAN}⎇ ${branch}${RESET}${dirtyMark}`);
      }

      if (!dropTurns) {
        if (checkpointCount > 0 || !dropDecAndZeroCompact) {
          const compactBadge =
            checkpointCount > 0
              ? `${YELLOW}(Compact: ${checkpointCount})${RESET}`
              : `${DIM}(Compact: 0)${RESET}`;
          parts.push(`Turns: ${turnCount} ${compactBadge}`);
        } else {
          parts.push(`Turns: ${turnCount}`);
        }
      }

      if (compactCtx) {
        const pctStr = `${usedPct.toFixed(1)}%`;
        parts.push(tightLayout ? `${ctxColor}${pctStr}${RESET}` : `Ctx: ${ctxColor}${pctStr}${RESET}`);
      } else {
        const barPart = barWidth > 0 ? ` [${makeBar(barWidth)}]` : '';
        parts.push(
          `Ctx: ${ctxColor}${fmtCompact(ctxUsed)}/${fmtCompact(ctxSize)} (${usedPct.toFixed(1)}%)${barPart}${RESET}`
        );
      }

      if (!dropCache) {
        const cacheCountPart = dropCacheCount ? '' : ` ${DIM}(${fmtCompact(inCached)})${RESET}`;
        parts.push(`Cache: ${CYAN}${cacheHitPct.toFixed(1)}%${RESET}${cacheCountPart}`);
      }

      // Session totals need the transcript; the payload alone describes one request.
      if (!dropCost) {
        if (turnCount > 0) {
          const cost = Number(summary.totalCostUsd || 0);
          const subUsd = Number(data.cost?.subagent_usd);
          const subPart = Number.isFinite(subUsd) && subUsd > 0 ? ` +${fmtCost(subUsd)} sub` : '';
          parts.push(
            `ΣTok: ${fmtCompact(summary.sessionTotalTokens)} ${GREEN}(${fmtCost(cost)}${subPart})${RESET}`
          );
        } else {
          const hostCost = Number(data.cost?.total_usd);
          if (Number.isFinite(hostCost) && hostCost > 0) {
            parts.push(`Cost: ${GREEN}${fmtCost(hostCost)}${RESET}`);
          }
        }
      }

      if (quota && !dropQuota) {
        const qPct = Math.round(Math.max(0, Math.min(1, quota.remainingFraction)) * 100);
        const qColor = qPct <= 20 ? RED : qPct <= 30 ? YELLOW : GREEN;
        parts.push(`${qColor}Q:${qPct}%${RESET}`);
      }

      if (runningSubagents > 0 && !dropSubagents) {
        parts.push(`${YELLOW}⚡${runningSubagents}${RESET}`);
      }

      let tpsStr = tpsVal > 0 ? `~${Math.round(tpsVal)} tok/s` : '-- tok/s';
      if (tightLayout) {
        tpsStr = tpsVal > 0 ? `~${Math.round(tpsVal)}t/s` : '--t/s';
      }
      if (hasDecSuffix && !dropDecAndZeroCompact) {
        tpsStr += ` ${DIM}(Dec ${Math.round(avgDecodeTps)})${RESET}`;
      }
      if (dropAvgPrefix) {
        parts.push(`${MAGENTA}${tpsStr}${RESET}`);
      } else {
        const avgLabel = modelCount > 1 ? `Avg(${modelCount}m)` : 'Avg';
        parts.push(`${avgLabel}: ${MAGENTA}${tpsStr}${RESET}`);
      }

      return parts.join(sep);
    };

    return { buildParts };
  };

  const maxWidth = Number(data.terminal_width);
  if (!Number.isFinite(maxWidth) || maxWidth <= 0) {
    return renderAtTier(0).buildParts(modelLabel);
  }

  const MAX_TIER = 14;
  for (let tier = 0; tier <= MAX_TIER; tier++) {
    const candidate = renderAtTier(tier).buildParts(modelLabel);
    if (visibleWidth(candidate) <= maxWidth) return candidate;
  }

  const finalTier = renderAtTier(MAX_TIER);
  const fullTight = finalTier.buildParts(modelLabel);
  const overflow = visibleWidth(fullTight) - maxWidth;
  if (overflow > 0) {
    const modelChars = [...modelLabel].length;
    const budget = Math.max(1, modelChars - overflow);
    return finalTier.buildParts(truncateModel(modelLabel, budget));
  }
  return fullTight;
}

const AGENT_STATE_ICONS = {
  working: '●',
  tool_use: '●',
  reviewing: '?',
  error: '!',
  idle: '✓',
};

export async function formatTerminalTitle(data, options = {}) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return '';

  const ctx = await resolveStatusContext(data, options);
  const rawState = String(data.agent_state || '').trim().toLowerCase();
  const stateIcon = AGENT_STATE_ICONS[rawState] || '';

  const ws = data.workspace && typeof data.workspace === 'object' && !Array.isArray(data.workspace)
    ? data.workspace
    : null;
  const rawDir = sanitizeTitleText(
    ws?.current_dir || ws?.project_dir || data.cwd || options.cwd || ''
  );
  const projectDirName = rawDir ? sanitizeTitleText(basename(rawDir)) : '';

  const shortModel = ctx.hasExplicitModel ? sanitizeTitleText(ctx.modelLabel) : '';
  const ctxPctText = ctx.hasContextData ? `${Math.round(ctx.usedPct)}%` : '';

  const sessionCost = Number(ctx.summary.totalCostUsd || 0);
  const subUsd = Number(data.cost?.subagent_usd || 0);
  const hostTotalUsd = Number(data.cost?.total_usd || 0);
  const costVal =
    ctx.turnCount > 0 && sessionCost > 0
      ? sessionCost + (Number.isFinite(subUsd) && subUsd > 0 ? subUsd : 0)
      : Number.isFinite(hostTotalUsd) && hostTotalUsd > 0
        ? hostTotalUsd
        : Number.isFinite(subUsd) && subUsd > 0
          ? subUsd
          : 0;
  const costText = costVal > 0 ? fmtCost(costVal) : '';

  const segs = [];
  if (projectDirName) segs.push(projectDirName);
  if (shortModel) segs.push(shortModel);
  if (ctxPctText) segs.push(ctxPctText);
  if (costText) segs.push(costText);

  const body = segs.join(' · ');
  if (stateIcon && body) return sanitizeTitleText(`${stateIcon} ${body}`);
  if (body) return sanitizeTitleText(body);
  return sanitizeTitleText(stateIcon);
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
  const renderer = process.argv.includes('--title') ? formatTerminalTitle : formatStatusLine;
  renderer(data)
    .then((line) => {
      if (line) process.stdout.write(`${line}\n`);
    })
    .catch(() => {
      process.exit(0);
    });
}
