// Conversation metrics for the Context & TPS panel.
//
// Combines two sources:
// 1. Language Server RPC `GetCascadeTrajectoryGeneratorMetadata` (when the host
//    injects ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN): millisecond TTFT,
//    streaming duration, thinking/response token split, context window metadata.
// 2. Local transcripts at ~/.gemini/antigravity*/brain/<id>/.system_generated/logs/transcript.jsonl:
//    token usage, model switches and checkpoints; durations are estimated from step timestamps.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRICING_PROFILES, computeTurnCost, resolvePricingProfileKey } from './pricing.mjs';

const APP_DIRS = ['antigravity', 'antigravity-ide', 'antigravity-cli'];
const TRANSCRIPT_CACHE_MAX = 64;
const transcriptCache = new Map();
const DISCOVERY_CACHE_MAX = 16;
const discoveryCache = new Map();
const RPC_CACHE_MAX = 128;
const RPC_NULL_MAX_TTL_MS = 5000;
const rpcResponseCache = new Map();
const rpcInFlight = new Map();
const PLACEHOLDER_MODEL_ID_RE = /^MODEL_PLACEHOLDER_/i;

export function isOpaquePlaceholderModelId(id) {
  return PLACEHOLDER_MODEL_ID_RE.test(String(id || '').trim());
}

export function firstNonEmptyModelName(...candidates) {
  for (const c of candidates) {
    const s = String(c || '').trim();
    if (s) return s;
  }
  return '';
}

function firstNonEmpty(...candidates) {
  return firstNonEmptyModelName(...candidates);
}

export function firstConcreteModelName(...candidates) {
  for (const c of candidates) {
    const s = String(c || '').trim();
    if (s && !isOpaquePlaceholderModelId(s)) return s;
  }
  return '';
}

function firstPlaceholderModelId(...candidates) {
  for (const c of candidates) {
    const s = String(c || '').trim();
    if (s && isOpaquePlaceholderModelId(s)) return s;
  }
  return '';
}

function realPath(p) {
  return existsSync(p) ? realpathSync(p) : resolve(p);
}

const isMain = Boolean(
  process.argv[1] && realPath(process.argv[1]) === realPath(fileURLToPath(import.meta.url))
);
const INITIAL_LS_ADDRESS = process.env.ANTIGRAVITY_LS_ADDRESS || '';
const INITIAL_CSRF_TOKEN = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
const HAS_HOST_SESSION_ENV = Boolean(
  process.env.ANTIGRAVITY_AGENT ||
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
    process.env.ANTIGRAVITY_APP_DATA_DIR ||
    process.env.ANTIGRAVITY_CONVERSATION_ID ||
    process.env.ANTIGRAVITY_LS_VERSION
);

// Keep AGY_GEMINI_ROOT runs (tests and demo fixture) isolated from the host
// Antigravity Language Server unless the test overrides LS env vars.
function shouldIsolateFromHostLs() {
  if (!process.env.AGY_GEMINI_ROOT || isMain) return false;
  if (!HAS_HOST_SESSION_ENV) return false;
  const curAddr = process.env.ANTIGRAVITY_LS_ADDRESS || '';
  const curCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  return curAddr === INITIAL_LS_ADDRESS && curCsrf === INITIAL_CSRF_TOKEN;
}

// Resolve the host's own ~/.gemini/<surface> dir when Antigravity runs this
// sidecar, disabled under AGY_GEMINI_ROOT so tests and demo runs stay isolated.
function resolveHostAppDataDir() {
  if (process.env.AGY_GEMINI_ROOT) return '';
  const execDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execDataDir) {
    for (let d = execDataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      if (existsSync(join(appData, 'brain'))) return appData;
    }
  }
  const appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR;
  if (appDataDir && existsSync(join(appDataDir, 'brain'))) return appDataDir;
  return '';
}

function candidateBrainDirs() {
  const geminiRoot = process.env.AGY_GEMINI_ROOT || join(homedir(), '.gemini');
  const hostAppDataDir = resolveHostAppDataDir();
  const hostReal = hostAppDataDir ? realPath(hostAppDataDir) : '';
  const seenBrain = new Set();
  const candidates = [];

  for (const appDir of APP_DIRS) {
    const appPath = join(geminiRoot, appDir);
    const brainDir = join(appPath, 'brain');
    if (!existsSync(brainDir)) continue;
    const brainReal = realPath(brainDir);
    if (seenBrain.has(brainReal)) continue;
    seenBrain.add(brainReal);
    candidates.push({
      surface: appDir,
      brainDir,
      isHostSurface: Boolean(hostReal && realPath(appPath) === hostReal),
    });
  }

  if (hostAppDataDir) {
    const brainDir = join(hostAppDataDir, 'brain');
    if (existsSync(brainDir)) {
      const brainReal = realPath(brainDir);
      if (!seenBrain.has(brainReal)) {
        seenBrain.add(brainReal);
        candidates.unshift({
          surface: basename(hostAppDataDir),
          brainDir,
          isHostSurface: true,
        });
      }
    }
  }

  return candidates;
}
const DEFAULT_PHYSICAL_MAX_CONTEXT = 1048576; // 1M physical window for Gemini 3 / 4
// Used when the RPC reports no limit. Google does not document the threshold;
// community measurements put it at about 256k tokens on Gemini 3.8 Flash
// (https://github.com/google-antigravity/antigravity-cli/issues/878).
const DEFAULT_COMPACTION_MAX_CONTEXT = 256000;

function positiveTokenLimit(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/**
 * Parses an auto-compaction threshold override (`"700000"`, `"800K"`, `"0.5M"`, `"80%"`)
 * and clamps valid positive results to `[1, maxContext]`. Returns `0` otherwise.
 */
export function parseAutoCompactOverride(rawValue, maxContext = DEFAULT_PHYSICAL_MAX_CONTEXT) {
  if (rawValue === null || rawValue === undefined || typeof rawValue === 'boolean') return 0;
  const s = String(rawValue).trim();
  if (!s) return 0;
  const cap = positiveTokenLimit(maxContext) || DEFAULT_PHYSICAL_MAX_CONTEXT;
  let tokens = 0;
  if (/^\d+$/.test(s)) {
    tokens = Number(s);
  } else {
    const m = s.match(/^(\d+(?:\.\d+)?)\s*([km%])$/i);
    if (!m) return 0;
    const num = Number(m[1]);
    if (!Number.isFinite(num) || num <= 0) return 0;
    const unit = m[2].toLowerCase();
    if (unit === '%') {
      tokens = Math.trunc((cap * num) / 100);
    } else {
      const mult = unit === 'm' ? 1_000_000 : 1_000;
      tokens = Math.trunc(Number((num * mult).toFixed(6)));
    }
  }
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  return Math.min(cap, Math.max(1, Math.trunc(tokens)));
}

function compactionInheritanceFamily(turn) {
  const parts = [turn?.model, turn?.modelId]
    .map((s) => String(s || '').trim())
    .filter((s) => s && s !== 'Gemini' && !isOpaquePlaceholderModelId(s));
  if (parts.length === 0) return '';
  const m = parts.join(' ').toLowerCase();
  if (/\b(?:argon|carbon|neon|hydrogen)\b/.test(m) || /\bgemini[- ]?4(?:\.\d+)?\b/.test(m)) {
    return 'gemini_4';
  }
  if (/\b(?:claude|opus|sonnet|haiku)\b/.test(m)) return 'claude';
  if (/\bgemini[- ]?3(?:\.\d+)?\b/.test(m)) return 'gemini_3';
  if (/\bgemini[- ]?2\.5\b/.test(m)) return 'gemini_2_5';
  return '';
}

function isSameConcreteModel(a, b) {
  const sameId = (x, y) => {
    const sx = String(x || '').trim();
    const sy = String(y || '').trim();
    return Boolean(sx && sy && sx === sy && sx !== 'Gemini' && !isOpaquePlaceholderModelId(sx));
  };
  return sameId(a?.model, b?.model) || sameId(a?.modelId, b?.modelId);
}

/**
 * Resolves the effective compaction limit with precedence `rpc` -> `override` -> `fallback`.
 */
export function resolveCompactionLimit(turns, targetTurn, rpcConnected, overrideLimit = 0) {
  if (targetTurn) {
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i];
      if (t._hostCompactionMaxContext > 0 && (t === targetTurn || isSameConcreteModel(t, targetTurn))) {
        return { limit: t._hostCompactionMaxContext, source: 'rpc', fallbackReason: '' };
      }
    }
    const targetFamily = compactionInheritanceFamily(targetTurn);
    if (targetFamily) {
      for (let i = turns.length - 1; i >= 0; i--) {
        const t = turns[i];
        if (t._hostCompactionMaxContext > 0 && compactionInheritanceFamily(t) === targetFamily) {
          return { limit: t._hostCompactionMaxContext, source: 'rpc', fallbackReason: '' };
        }
      }
    }
  }
  const cleanOverride = positiveTokenLimit(overrideLimit);
  if (cleanOverride > 0) {
    return {
      limit: cleanOverride,
      source: 'override',
      fallbackReason: '',
    };
  }
  return {
    limit: DEFAULT_COMPACTION_MAX_CONTEXT,
    source: 'fallback',
    fallbackReason: rpcConnected ? 'missing_rpc_limit' : 'no_rpc',
  };
}
// Transcript durations are gaps between step timestamps (1-second resolution, TTFT
// and any wait for tool approval included), so the TPS estimate filters them:
const TRANSCRIPT_MIN_TPS = 8; // a slower gap is treated as a wait, not generation
const TRANSCRIPT_MAX_TURN_SEC = 600; // cap transcript step gaps at 10 minutes
const TRANSCRIPT_MIN_SAMPLE_TOKENS = 100; // shorter turns are mostly TTFT
const TRANSCRIPT_MIN_SAMPLE_SEC = 2; // 1s step gaps carry up to 2x timestamp rounding error
const TRANSCRIPT_STALL_QUANTILE = 0.75; // upper-quartile anchor survives >=50% approval-wait sessions
const TRANSCRIPT_STALL_RATIO = 3; // a turn below p75 / 3 for its model waited on something

export function parseDurationSec(dur) {
  if (!dur) return 0;
  if (typeof dur === 'number') return dur;
  const s = String(dur).trim();
  if (s.endsWith('ms')) return (parseFloat(s.slice(0, -2)) || 0) / 1000;
  if (s.endsWith('s')) return parseFloat(s.slice(0, -1)) || 0;
  return parseFloat(s) || 0;
}

const ALLOWED_LS_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function parseLoopbackLsBase(lsAddr) {
  const raw = String(lsAddr || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(`http://${raw}`);
    if (url.username || url.password || url.search || url.hash) return '';
    if (url.pathname && url.pathname !== '/') return '';
    if (!ALLOWED_LS_HOSTS.has(url.hostname.toLowerCase())) return '';
    return `http://${url.host}`;
  } catch {
    return '';
  }
}

async function postLsRpc(service, method, extraHeaders, body, timeoutMs) {
  if (shouldIsolateFromHostLs()) return null;
  const base = parseLoopbackLsBase(process.env.ANTIGRAVITY_LS_ADDRESS || '');
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  if (!base || !csrfToken) return null;
  const controller = new AbortController();
  const effectiveTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : 1500;
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);
  try {
    const res = await fetch(`${base}/${service}/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...extraHeaders,
      },
      body: JSON.stringify(body || {}),
      signal: controller.signal,
    });
    if (res.status !== 200) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function callLsRpc(method, body, timeoutMs = 2500) {
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  return postLsRpc(
    'exa.language_server_pb.LanguageServerService',
    method,
    { 'x-codeium-csrf-token': csrfToken },
    body,
    timeoutMs
  );
}

/**
 * Calls `product.v1.ConversationService` over loopback HTTP using Connect-RPC headers.
 */
export async function callConversationRpc(method, body, timeoutMs = 1500) {
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  return postLsRpc(
    'product.v1.ConversationService',
    method,
    {
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrfToken,
    },
    body,
    timeoutMs
  );
}

/**
 * Caches and coalesces in-flight LS/ConversationService RPC calls when `ttlMs > 0`.
 */
function cachedRpcCall(cacheKey, ttlMs, fetcher) {
  if (!(ttlMs > 0)) return fetcher();
  const now = Date.now();
  const cached = rpcResponseCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    rpcResponseCache.delete(cacheKey);
    rpcResponseCache.set(cacheKey, cached);
    return Promise.resolve(cached.value);
  }
  const pending = rpcInFlight.get(cacheKey);
  if (pending) return pending;

  const promise = Promise.resolve()
    .then(fetcher)
    .then((value) => {
      const effectiveTtl = value === null ? Math.min(ttlMs, RPC_NULL_MAX_TTL_MS) : ttlMs;
      rpcResponseCache.delete(cacheKey);
      if (rpcResponseCache.size >= RPC_CACHE_MAX) {
        rpcResponseCache.delete(rpcResponseCache.keys().next().value);
      }
      rpcResponseCache.set(cacheKey, { value, expiresAt: Date.now() + effectiveTtl });
      return value;
    })
    .finally(() => {
      if (rpcInFlight.get(cacheKey) === promise) {
        rpcInFlight.delete(cacheKey);
      }
    });
  rpcInFlight.set(cacheKey, promise);
  return promise;
}

const LS_CATALOG_CACHE_MAX = 8;
const LS_CATALOG_TTL_MS = 60_000;
const LS_CATALOG_EMPTY_TTL_MS = 30_000;
const lsModelCatalogCache = new Map();
const LS_METADATA_BODY = {
  metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' },
};

function getClientModelConfigs(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const configs =
    payload.clientModelConfigs ||
    payload.cascadeModelConfigData?.clientModelConfigs ||
    payload.userStatus?.cascadeModelConfigData?.clientModelConfigs ||
    [];
  return Array.isArray(configs) ? configs : [];
}

export function extractModelLabelsFromPayload(payload) {
  const map = new Map();
  for (const cfg of getClientModelConfigs(payload)) {
    if (!cfg || typeof cfg !== 'object') continue;
    const label = String(cfg.label || cfg.displayName || '').trim();
    if (!label || isOpaquePlaceholderModelId(label)) continue;
    for (const key of [cfg.modelOrAlias?.model, cfg.modelOrAlias?.alias, cfg.modelId, cfg.model]) {
      const k = String(key || '').trim();
      if (k && !map.has(k)) {
        map.set(k, label);
      }
    }
  }
  return map;
}

/**
 * Extracts per-model quota metadata from a `GetUserStatus` / model catalog payload.
 */
export function extractModelQuotasFromPayload(payload) {
  const map = new Map();
  for (const cfg of getClientModelConfigs(payload)) {
    if (!cfg || typeof cfg !== 'object') continue;
    const q = cfg.quotaInfo;
    if (!q || typeof q !== 'object') continue;
    const rawFraction = q.remainingFraction;
    if (
      rawFraction === null ||
      rawFraction === undefined ||
      rawFraction === '' ||
      typeof rawFraction === 'boolean'
    ) {
      continue;
    }
    const remainingFraction = Number(rawFraction);
    if (!Number.isFinite(remainingFraction)) continue;
    const entry = {
      remainingFraction,
      resetTime: String(q.resetTime || '').trim(),
    };
    for (const key of [
      cfg.modelOrAlias?.model,
      cfg.modelOrAlias?.alias,
      cfg.modelId,
      cfg.model,
      cfg.label,
      cfg.displayName,
    ]) {
      const k = String(key || '').trim();
      if (k && !map.has(k)) {
        map.set(k, entry);
      }
    }
  }
  return map;
}

function mergeMaps(target, incoming) {
  for (const [k, v] of incoming) {
    if (!target.has(k)) target.set(k, v);
  }
}

function storeLsCatalogCache(cacheKey, entry) {
  lsModelCatalogCache.delete(cacheKey);
  if (lsModelCatalogCache.size >= LS_CATALOG_CACHE_MAX) {
    lsModelCatalogCache.delete(lsModelCatalogCache.keys().next().value);
  }
  const hasData = entry.labels.size > 0 || entry.quotas.size > 0;
  lsModelCatalogCache.set(cacheKey, {
    ...entry,
    expiresAt: Date.now() + (hasData ? LS_CATALOG_TTL_MS : LS_CATALOG_EMPTY_TTL_MS),
  });
}

async function fetchLsCatalog({ timeoutMs = 1000, preferUserStatus = false, needLabels = false } = {}) {
  if (shouldIsolateFromHostLs()) {
    return { labels: new Map(), quotas: new Map() };
  }
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS || '';
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  if (!parseLoopbackLsBase(lsAddr) || !csrfToken) {
    return { labels: new Map(), quotas: new Map() };
  }

  const cacheKey = `${lsAddr}|${csrfToken}`;
  const now = Date.now();
  const cached = lsModelCatalogCache.get(cacheKey);
  const validCache = cached && cached.expiresAt > now ? cached : null;
  if (validCache) {
    lsModelCatalogCache.delete(cacheKey);
    lsModelCatalogCache.set(cacheKey, validCache);
    const userStatusSatisfied = !preferUserStatus || validCache.checkedUserStatus;
    const labelsSatisfied =
      !needLabels || validCache.labels.size > 0 || (validCache.checkedCmdConfigs && validCache.checkedUserStatus);
    if (userStatusSatisfied && labelsSatisfied) {
      return { labels: validCache.labels, quotas: validCache.quotas };
    }
  }

  const rpcTimeout = Math.min(Number(timeoutMs) || 1000, 1000);
  const labels = new Map(validCache?.labels || []);
  const quotas = new Map(validCache?.quotas || []);
  let checkedUserStatus = Boolean(validCache?.checkedUserStatus);
  let checkedCmdConfigs = Boolean(validCache?.checkedCmdConfigs);

  if (preferUserStatus && !checkedUserStatus) {
    const usPayload = await callLsRpc('GetUserStatus', LS_METADATA_BODY, rpcTimeout);
    mergeMaps(labels, extractModelLabelsFromPayload(usPayload));
    mergeMaps(quotas, extractModelQuotasFromPayload(usPayload));
    checkedUserStatus = true;
  }

  if (needLabels && labels.size === 0) {
    if (!checkedCmdConfigs) {
      const cmdPayload = await callLsRpc('GetCommandModelConfigs', LS_METADATA_BODY, rpcTimeout);
      mergeMaps(labels, extractModelLabelsFromPayload(cmdPayload));
      mergeMaps(quotas, extractModelQuotasFromPayload(cmdPayload));
      checkedCmdConfigs = true;
    }
    if (labels.size === 0 && !checkedUserStatus) {
      const usPayload = await callLsRpc('GetUserStatus', LS_METADATA_BODY, rpcTimeout);
      mergeMaps(labels, extractModelLabelsFromPayload(usPayload));
      mergeMaps(quotas, extractModelQuotasFromPayload(usPayload));
      checkedUserStatus = true;
    }
  }

  storeLsCatalogCache(cacheKey, {
    labels,
    quotas,
    checkedUserStatus,
    checkedCmdConfigs,
  });
  return { labels, quotas };
}

function resolveActiveModelQuota(quotas, candidates) {
  if (!quotas || quotas.size === 0) return null;
  const keys = [];
  for (const c of candidates) {
    const k = String(c || '').trim();
    if (k) keys.push(k);
  }
  for (const k of keys) {
    if (quotas.has(k)) return quotas.get(k);
  }
  const lowerMap = new Map();
  for (const [k, v] of quotas) {
    const lk = k.toLowerCase();
    if (!lowerMap.has(lk)) lowerMap.set(lk, v);
  }
  for (const k of keys) {
    const match = lowerMap.get(k.toLowerCase());
    if (match) return match;
  }
  return null;
}

export function discoverLocalTranscripts() {
  const items = [];

  for (const { surface, brainDir, isHostSurface } of candidateBrainDirs()) {
    let convDirs = [];
    try {
      convDirs = readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of convDirs) {
      if (!d.isDirectory()) continue;
      const transcriptPath = join(
        brainDir,
        d.name,
        '.system_generated',
        'logs',
        'transcript.jsonl'
      );
      if (!existsSync(transcriptPath)) continue;
      try {
        const st = statSync(transcriptPath);
        items.push({
          conversationId: d.name,
          surface,
          transcriptPath,
          mtimeMs: st.mtimeMs,
          size: st.size,
          isHostSurface,
          updatedAt: st.mtime.toISOString(),
        });
      } catch {
        // ignore unreadable entries
      }
    }
  }

  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return items;
}

function discoverLocalTranscriptsCached(ttlMs) {
  if (!(ttlMs > 0)) return discoverLocalTranscripts();
  const geminiRoot = process.env.AGY_GEMINI_ROOT || join(homedir(), '.gemini');
  const hostAppDataDir = resolveHostAppDataDir();
  const cacheKey = `${geminiRoot}|${hostAppDataDir}`;
  const now = Date.now();
  const cached = discoveryCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    discoveryCache.delete(cacheKey);
    discoveryCache.set(cacheKey, cached);
    return [...cached.items];
  }
  const items = discoverLocalTranscripts();
  discoveryCache.delete(cacheKey);
  if (discoveryCache.size >= DISCOVERY_CACHE_MAX) {
    discoveryCache.delete(discoveryCache.keys().next().value);
  }
  discoveryCache.set(cacheKey, { items, expiresAt: now + ttlMs });
  return [...items];
}

function findTranscriptById(convId) {
  if (!convId || convId === '.' || convId === '..' || /[/\\]/.test(convId)) return null;
  const candidates = candidateBrainDirs().sort(
    (a, b) => Number(b.isHostSurface) - Number(a.isHostSurface)
  );
  for (const { surface, brainDir, isHostSurface } of candidates) {
    const transcriptPath = join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(transcriptPath)) continue;
    try {
      const st = statSync(transcriptPath);
      return {
        conversationId: convId,
        surface,
        transcriptPath,
        mtimeMs: st.mtimeMs,
        size: st.size,
        isHostSurface,
        updatedAt: st.mtime.toISOString(),
      };
    } catch {
      // ignore unreadable entry
    }
  }
  return null;
}

function refreshTargetEntry(entry, convId) {
  if (!entry) {
    return convId ? findTranscriptById(convId) : null;
  }
  try {
    const st = statSync(entry.transcriptPath);
    return {
      ...entry,
      mtimeMs: st.mtimeMs,
      size: st.size,
      updatedAt: st.mtime.toISOString(),
    };
  } catch {
    return convId ? findTranscriptById(convId) : null;
  }
}

function parseTranscriptRaw(transcriptPath) {
  let raw = '';
  try {
    raw = readFileSync(transcriptPath, 'utf-8');
  } catch {
    return null;
  }

  const lines = raw.split('\n').filter((l) => l.trim().length > 0);
  const steps = [];
  for (const line of lines) {
    try {
      const step = JSON.parse(line);
      if (step && typeof step === 'object' && !Array.isArray(step)) steps.push(step);
    } catch {
      // skip malformed line
    }
  }

  let firstUserPrompt = '';
  let modelHint = '';
  let currentModel = '';
  let checkpointCount = 0;
  const rawTurns = [];

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (s.type === 'CHECKPOINT') {
      checkpointCount++;
    }
    if (s.type === 'USER_INPUT' && typeof s.content === 'string') {
      if (!firstUserPrompt) {
        const m = s.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
        const text = (m ? m[1] : s.content).trim().replace(/\s+/g, ' ');
        firstUserPrompt = text.slice(0, 80);
      }
      for (const settingsMatch of s.content.matchAll(
        /<USER_SETTINGS_CHANGE>([\s\S]*?)<\/USER_SETTINGS_CHANGE>/g
      )) {
        for (const mmFull of settingsMatch[1].matchAll(
          /Model Selection` from ([^\n]+?) to ([^\n]+?)(?:\.\s+No need to comment|\.\s*$|\n|$)/g
        )) {
          const fromModel = mmFull[1].trim();
          const toModel = mmFull[2].trim();
          if (
            (!currentModel || isOpaquePlaceholderModelId(currentModel)) &&
            fromModel &&
            fromModel !== 'None' &&
            !isOpaquePlaceholderModelId(fromModel)
          ) {
            for (const prevTurn of rawTurns) {
              if (
                !prevTurn.model ||
                isOpaquePlaceholderModelId(prevTurn.model) ||
                prevTurn._displayFromSlug
              ) {
                prevTurn.model = fromModel;
                prevTurn._displayFromSlug = false;
                if (!prevTurn.modelId || isOpaquePlaceholderModelId(prevTurn.modelId)) {
                  prevTurn.modelId = fromModel;
                }
                prevTurn.hasExplicitModel = true;
              }
            }
          }
          currentModel = toModel;
          if (!isOpaquePlaceholderModelId(toModel) || !modelHint || isOpaquePlaceholderModelId(modelHint)) {
            modelHint = toModel;
          }
        }
      }
    }

    if (s.type === 'PLANNER_RESPONSE') {
      const inUncached = Number(s.input_tokens || 0);
      const inCached = Number(s.cache_read_tokens || 0);
      const outTokens = Number(s.output_tokens || 0);
      const totalInput = inUncached + inCached;

      // Estimate E2E duration only from normal tool-execution step (GENERIC), excluding
      // ERROR_MESSAGE timeouts and human approval or tool stalls (< TRANSCRIPT_MIN_TPS).
      let estDurationSec = 0;
      const nextStep = steps[i + 1];
      const interrupted = Boolean(nextStep && nextStep.type === 'ERROR_MESSAGE');
      if (
        !interrupted &&
        s.created_at &&
        nextStep &&
        nextStep.created_at &&
        nextStep.type === 'GENERIC'
      ) {
        const t0 = Date.parse(s.created_at);
        const t1 = Date.parse(nextStep.created_at);
        const dt = (t1 - t0) / 1000;
        if (
          !Number.isNaN(dt) &&
          dt >= 0.05 &&
          dt <= TRANSCRIPT_MAX_TURN_SEC &&
          outTokens / dt >= TRANSCRIPT_MIN_TPS
        ) {
          estDurationSec = dt;
        }
      }

      const rawStepModel = firstNonEmptyModelName(s.model, s.model_id, s.response_model);
      const concreteStepModel = firstConcreteModelName(s.model, s.model_id, s.response_model);
      const stepModelId = concreteStepModel || rawStepModel || currentModel || '';
      if (concreteStepModel && (!modelHint || isOpaquePlaceholderModelId(modelHint))) {
        modelHint = concreteStepModel;
      } else if (stepModelId && !modelHint) {
        modelHint = stepModelId;
      }

      const explicitModel =
        firstConcreteModelName(currentModel, stepModelId) ||
        firstNonEmptyModelName(currentModel, stepModelId);
      const displayFromSlug = Boolean(
        !firstConcreteModelName(currentModel) &&
          concreteStepModel &&
          explicitModel === concreteStepModel
      );
      rawTurns.push({
        turn: rawTurns.length + 1,
        stepIndex: s.step_index ?? i,
        hasStepIndex: s.step_index !== undefined && s.step_index !== null,
        createdAt: s.created_at || null,
        interrupted,
        model: explicitModel,
        modelId: stepModelId || currentModel || '',
        hasExplicitModel: Boolean(explicitModel),
        _stepModelId: concreteStepModel,
        _placeholderModelId: firstPlaceholderModelId(
          s.model,
          s.model_id,
          s.response_model,
          currentModel
        ),
        _hasBackendModelId: Boolean(concreteStepModel),
        _displayFromSlug: displayFromSlug,
        inUncached,
        inCached,
        cacheWriteTokens: 0,
        totalInput,
        contextUsed: totalInput,
        maxContext: DEFAULT_PHYSICAL_MAX_CONTEXT,
        compactionMaxContext: DEFAULT_COMPACTION_MAX_CONTEXT,
        compactionLimitSource: 'fallback',
        _hostCompactionMaxContext: 0,
        cacheHitRate: totalInput > 0 ? (inCached / totalInput) * 100 : 0,
        outTokens,
        thinkTokens: 0,
        respTokens: outTokens,
        hasThinkSplit: false,
        ttftSec: 0,
        streamSec: 0,
        e2eSec: estDurationSec,
        decodeTps: 0,
        e2eTps: !interrupted && estDurationSec >= 0.05 ? outTokens / estDurationSec : 0,
        visibleE2eTps: !interrupted && estDurationSec >= 0.05 ? outTokens / estDurationSec : 0,
        e2eSource: 'transcript',
        source: 'transcript',
      });
    }
  }

  return {
    rawTurns,
    firstUserPrompt,
    detectedModel:
      firstConcreteModelName(currentModel, modelHint) ||
      firstNonEmptyModelName(currentModel, modelHint),
    checkpointCount,
  };
}

function stripInternalTurnFields(t) {
  delete t._stepModelId;
  delete t._placeholderModelId;
  delete t._hasBackendModelId;
  delete t._displayFromSlug;
  delete t._hostCompactionMaxContext;
  return t;
}

function loadTranscriptMetrics(transcriptPath, fallbackModelName) {
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return { turns: [], firstUserPrompt: '', modelHint: '', detectedModel: '', checkpointCount: 0 };
  }
  let st;
  try {
    st = statSync(transcriptPath);
  } catch {
    return { turns: [], firstUserPrompt: '', modelHint: '', detectedModel: '', checkpointCount: 0 };
  }

  const cacheKey = `${st.mtimeMs}:${st.size}`;
  let cached = transcriptCache.get(transcriptPath);
  if (cached && cached.key === cacheKey) {
    // Refresh insertion order for LRU eviction.
    transcriptCache.delete(transcriptPath);
    transcriptCache.set(transcriptPath, cached);
  } else {
    const parsed = parseTranscriptRaw(transcriptPath);
    if (!parsed) {
      return { turns: [], firstUserPrompt: '', modelHint: '', detectedModel: '', checkpointCount: 0 };
    }
    if (transcriptCache.size >= TRANSCRIPT_CACHE_MAX) {
      transcriptCache.delete(transcriptCache.keys().next().value);
    }
    cached = { key: cacheKey, ...parsed };
    transcriptCache.set(transcriptPath, cached);
  }

  const fallbackModel =
    firstConcreteModelName(cached.detectedModel, fallbackModelName) ||
    cached.detectedModel ||
    fallbackModelName ||
    'Gemini 3.1 Pro (High)';
  const turns = cached.rawTurns.map((raw) => {
    const t = { ...raw };
    if (t.model) t.hasExplicitModel = true;
    if (!t.model) t.model = fallbackModel;
    if (!t.modelId) t.modelId = t.model;
    return t;
  });

  return {
    turns,
    firstUserPrompt: cached.firstUserPrompt,
    modelHint: fallbackModel,
    detectedModel: cached.detectedModel,
    checkpointCount: cached.checkpointCount,
  };
}

export function parseTranscriptMetrics(transcriptPath, fallbackModelName) {
  const res = loadTranscriptMetrics(transcriptPath, fallbackModelName);
  for (const t of res.turns) {
    stripInternalTurnFields(t);
  }
  return res;
}

function quantile(values, q) {
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base + 1] !== undefined
    ? sorted[base] + rest * (sorted[base + 1] - sorted[base])
    : sorted[base];
}

function turnModelGroupKey(turn) {
  const modelId = String(turn.modelId || turn.model || 'Gemini').trim();
  const modelName = String(turn.model || modelId).trim();
  return `${modelId}::${modelName}`;
}

function isTranscriptTimed(turn) {
  return (turn.e2eSource || turn.source) === 'transcript';
}

// Turns that feed the time-weighted average, peak, and last-measured E2E TPS. For
// transcript-timed turns, prefer substantive ones (>=100 tokens and >=2s) so tiny
// tool-call turns and 1-second timestamp rounding spikes do not skew the speed
// (falling back to all valid turns), then drop turns far below that model's upper-
// quartile rate: a long turn that also waited for approval clears TRANSCRIPT_MIN_TPS,
// per-model grouping keeps a fast model from dropping a slower model's turns, and p75
// stays anchored on generation speed even when >=50% of tool calls waited on approval.
function evaluateE2eTurns(turns) {
  const valid = turns.filter((t) => !t.interrupted && t.e2eSec >= 0.05 && t.outTokens > 0);
  const substantive = valid.filter(
    (t) =>
      !isTranscriptTimed(t) ||
      (t.outTokens >= TRANSCRIPT_MIN_SAMPLE_TOKENS && t.e2eSec >= TRANSCRIPT_MIN_SAMPLE_SEC)
  );
  const sample = substantive.length > 0 ? substantive : valid;

  const ratesByModel = new Map();
  for (const t of sample) {
    const key = turnModelGroupKey(t);
    if (!ratesByModel.has(key)) ratesByModel.set(key, []);
    ratesByModel.get(key).push(t.e2eTps);
  }
  const floorByModel = new Map();
  for (const [key, rates] of ratesByModel) {
    if (rates.length >= 2) {
      floorByModel.set(key, quantile(rates, TRANSCRIPT_STALL_QUANTILE) / TRANSCRIPT_STALL_RATIO);
    }
  }

  const stalledTurns = new Set();
  for (const t of valid) {
    if (!isTranscriptTimed(t)) continue;
    const floor = floorByModel.get(turnModelGroupKey(t));
    if (floor !== undefined && t.e2eTps < floor) {
      stalledTurns.add(t);
    }
  }

  return {
    sampleTurns: sample.filter((t) => !stalledTurns.has(t)),
    stalledTurns,
  };
}

function selectE2eSampleTurns(turns) {
  return evaluateE2eTurns(turns).sampleTurns;
}

function addToGroupMap(map, key, val) {
  if (!key || !val) return;
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(val);
}

function applySessionModelCollapse(turns) {
  const concreteIdsByPlaceholder = new Map();
  const displayNamesByPlaceholder = new Map();
  const displayNamesByConcreteId = new Map();
  const needsDisplayName = (t) => {
    const modelName = String(t.model || '').trim();
    return (
      !modelName ||
      modelName === 'Gemini' ||
      isOpaquePlaceholderModelId(modelName) ||
      Boolean(t._displayFromSlug)
    );
  };

  for (const t of turns) {
    const modelName = String(t.model || '').trim();
    const modelId = String(t.modelId || '').trim();
    const placeholderId = String(t._placeholderModelId || '').trim();
    const hasDisplay = !needsDisplayName(t);
    const hasBackend = Boolean(
      t._hasBackendModelId && modelId && !isOpaquePlaceholderModelId(modelId)
    );

    if (placeholderId && hasBackend) {
      addToGroupMap(concreteIdsByPlaceholder, placeholderId, modelId);
    }
    if (placeholderId && hasDisplay) {
      addToGroupMap(displayNamesByPlaceholder, placeholderId, modelName);
    }
    if (hasBackend && hasDisplay && modelId !== modelName) {
      addToGroupMap(displayNamesByConcreteId, modelId, modelName);
    }
  }

  for (const t of turns) {
    if (!needsDisplayName(t)) continue;
    const modelName = String(t.model || '').trim();

    const placeholderId = String(t._placeholderModelId || '').trim();
    const placeholderNames = placeholderId ? displayNamesByPlaceholder.get(placeholderId) : null;
    if (placeholderNames && placeholderNames.size === 1) {
      t.model = placeholderNames.values().next().value;
      t._displayFromSlug = false;
      continue;
    }

    const modelId = String(t.modelId || '').trim();
    const concreteNames =
      t._hasBackendModelId && modelId && !isOpaquePlaceholderModelId(modelId)
        ? displayNamesByConcreteId.get(modelId)
        : null;
    if (concreteNames && concreteNames.size === 1) {
      t.model = concreteNames.values().next().value;
      t._displayFromSlug = false;
      continue;
    }

    if (
      isOpaquePlaceholderModelId(modelName) &&
      t._hasBackendModelId &&
      modelId &&
      !isOpaquePlaceholderModelId(modelId)
    ) {
      t.model = modelId;
      t._displayFromSlug = true;
    }
  }

  const concreteIdsByModel = new Map();
  for (const t of turns) {
    if (needsDisplayName(t)) continue;
    const modelName = String(t.model || '').trim();
    const modelId = String(t.modelId || '').trim();
    if (!t._hasBackendModelId || !modelId || modelId === modelName || isOpaquePlaceholderModelId(modelId)) {
      continue;
    }
    addToGroupMap(concreteIdsByModel, modelName, modelId);
  }

  for (const t of turns) {
    if (t._hasBackendModelId && t.modelId && !isOpaquePlaceholderModelId(t.modelId)) continue;
    const placeholderId = String(t._placeholderModelId || '').trim();
    const concreteByPlaceholder = placeholderId ? concreteIdsByPlaceholder.get(placeholderId) : null;
    if (concreteByPlaceholder && concreteByPlaceholder.size === 1) {
      t.modelId = concreteByPlaceholder.values().next().value;
      t._hasBackendModelId = true;
      if (isOpaquePlaceholderModelId(String(t.model || '').trim())) {
        const concreteNames = displayNamesByConcreteId.get(t.modelId);
        if (concreteNames && concreteNames.size === 1) {
          t.model = concreteNames.values().next().value;
          t._displayFromSlug = false;
        } else {
          t.model = t.modelId;
          t._displayFromSlug = true;
        }
      }
      continue;
    }

    const modelName = String(t.model || '').trim();
    const concreteByModel = concreteIdsByModel.get(modelName);
    if (concreteByModel && concreteByModel.size === 1) {
      t.modelId = concreteByModel.values().next().value;
      t._hasBackendModelId = true;
    }
  }
}

function applyCatalogLabelsToTurns(turns, labels) {
  if (!labels || labels.size === 0) return false;
  let updated = false;
  for (const t of turns) {
    if (!isOpaquePlaceholderModelId(t.model) && !t._displayFromSlug) continue;
    const candidates = [
      t._placeholderModelId,
      isOpaquePlaceholderModelId(t.model) ? t.model : '',
      t.modelId,
    ];
    for (const key of candidates) {
      const k = String(key || '').trim();
      const label = k ? labels.get(k) : '';
      if (label && !isOpaquePlaceholderModelId(label)) {
        t.model = label;
        t._displayFromSlug = false;
        updated = true;
        break;
      }
    }
  }
  return updated;
}

function computeTurnBilling(turn, requestedPricing) {
  const hasConcreteDisplay = Boolean(
    turn.model && turn.model !== 'Gemini' && !isOpaquePlaceholderModelId(turn.model)
  );
  const includeId = turn.modelId && (!hasConcreteDisplay || !/-worker\b/i.test(turn.modelId));
  const pricingLookup = includeId ? `${turn.model || ''} ${turn.modelId}` : turn.model || '';
  const turnPricingKey = resolvePricingProfileKey(pricingLookup, requestedPricing);
  const turnProfile = PRICING_PROFILES[turnPricingKey] || PRICING_PROFILES.gemini_3_1_pro;
  return {
    pricingProfileKey: turnPricingKey,
    pricingProfileLabel: turnProfile.shortLabel,
    pricingProfileFullLabel: turnProfile.label,
    ...computeTurnCost(turn, turnProfile),
  };
}

function unwrapConversation(res) {
  if (!res || typeof res !== 'object') return null;
  if (res.conversation && typeof res.conversation === 'object') return res.conversation;
  return res;
}

function extractConversationInfo(res) {
  const conv = unwrapConversation(res);
  if (!conv) {
    return { id: '', title: '', runState: '', parentConversationId: '', updateTime: '' };
  }
  const title = firstNonEmpty(conv.annotations?.title, conv.state?.summary)
    .replace(/\s+/g, ' ')
    .trim();
  return {
    id: firstNonEmpty(conv.conversationId, conv.id),
    title,
    runState: String(conv.state?.runState || '').trim(),
    parentConversationId: String(conv.metadata?.parentConversationId || '').trim(),
    updateTime: firstNonEmpty(
      conv.state?.updateTime,
      conv.updateTime,
      conv.metadata?.updateTime,
      conv.updatedAt
    ),
  };
}

function buildRpcRecentMap(listRes) {
  const map = new Map();
  const list = Array.isArray(listRes?.conversations) ? listRes.conversations : [];
  for (const raw of list) {
    const info = extractConversationInfo(raw);
    if (!info.id) continue;
    map.set(info.id, {
      title: info.title,
      runState: info.runState,
      updateTime: info.updateTime,
    });
  }
  return map;
}

function mergeRecentConversations(localList, rpcRecentMap) {
  const hostAppDataDir = resolveHostAppDataDir();
  const defaultRpcSurface = hostAppDataDir ? basename(hostAppDataDir) : 'antigravity';
  const merged = [];
  const seenIds = new Set();

  for (const item of localList) {
    seenIds.add(item.conversationId);
    const rpcInfo = rpcRecentMap.get(item.conversationId);
    const rpcMs = rpcInfo?.updateTime ? Date.parse(rpcInfo.updateTime) : NaN;
    const sortMs = !Number.isNaN(rpcMs) ? Math.max(item.mtimeMs, rpcMs) : item.mtimeMs;
    const updatedAt =
      !Number.isNaN(rpcMs) && rpcMs > item.mtimeMs ? rpcInfo.updateTime : item.updatedAt;
    const entry = {
      conversationId: item.conversationId,
      surface: item.surface,
      updatedAt,
    };
    if (rpcInfo?.title) entry.title = rpcInfo.title;
    if (rpcInfo?.runState) entry.runState = rpcInfo.runState;
    merged.push({ sortMs, entry });
  }

  for (const [cid, rpcInfo] of rpcRecentMap) {
    if (seenIds.has(cid)) continue;
    seenIds.add(cid);
    const rpcMs = rpcInfo.updateTime ? Date.parse(rpcInfo.updateTime) : NaN;
    const sortMs = !Number.isNaN(rpcMs) ? rpcMs : 0;
    const updatedAt = !Number.isNaN(rpcMs) ? rpcInfo.updateTime : new Date(0).toISOString();
    const entry = {
      conversationId: cid,
      surface: defaultRpcSurface,
      updatedAt,
    };
    if (rpcInfo.title) entry.title = rpcInfo.title;
    if (rpcInfo.runState) entry.runState = rpcInfo.runState;
    merged.push({ sortMs, entry });
  }

  merged.sort((a, b) => b.sortMs - a.sortMs);
  return merged.slice(0, 20).map((x) => x.entry);
}

function buildSubagentsRollup(childrenRes, parentConversationId, catalogLabels) {
  const list = Array.isArray(childrenRes?.conversations) ? childrenRes.conversations : [];
  if (list.length === 0) return null;

  const items = [];
  let runningCount = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;
  let totalNoCacheCostUsd = 0;

  for (const rawChild of list) {
    const info = extractConversationInfo(rawChild);
    if (!info.id || info.id === parentConversationId) continue;
    if (info.parentConversationId && info.parentConversationId !== parentConversationId) {
      continue;
    }

    const childEntry = findTranscriptById(info.id);
    const childTranscript = loadTranscriptMetrics(childEntry?.transcriptPath);
    const childTurns = childTranscript.turns;
    if (childTurns.length > 0) {
      applySessionModelCollapse(childTurns);
      if (applyCatalogLabelsToTurns(childTurns, catalogLabels)) {
        applySessionModelCollapse(childTurns);
      }
    }

    let childTokens = 0;
    let childCostUsd = 0;
    let childNoCacheCostUsd = 0;
    for (const t of childTurns) {
      const billing = computeTurnBilling(t, 'auto');
      childTokens += t.totalInput + t.outTokens;
      childCostUsd += billing.costUsd;
      childNoCacheCostUsd += billing.noCacheTotalCostUsd;
    }

    const lastConcrete = [...childTurns]
      .reverse()
      .find((t) => t.model && !isOpaquePlaceholderModelId(t.model));
    const childModel =
      lastConcrete?.model ||
      childTurns[childTurns.length - 1]?.model ||
      childTranscript.detectedModel ||
      '';

    if (info.runState === 'RUN_STATE_RUNNING') runningCount++;
    totalTokens += childTokens;
    totalCostUsd += childCostUsd;
    totalNoCacheCostUsd += childNoCacheCostUsd;

    items.push({
      conversationId: info.id,
      title: info.title || childTranscript.firstUserPrompt || info.id.slice(0, 8),
      runState: info.runState,
      model: childModel,
      turnCount: childTurns.length,
      totalTokens: childTokens,
      costUsd: childCostUsd,
    });
  }

  if (items.length === 0) return null;
  return {
    count: items.length,
    runningCount,
    totalTokens,
    totalCostUsd,
    savedByCacheUsd: Math.max(0, totalNoCacheCostUsd - totalCostUsd),
    items,
  };
}

export async function getConversationMetrics(requestedConvId, requestedPricing, options = {}) {
  const includeRecent = options.includeRecent !== false;
  const includeSubagents = options.includeSubagents !== false;
  const rpcTimeoutMs = Number(options.rpcTimeoutMs) || 2500;
  const discoveryCacheTtlMs = Math.max(0, Number(options.discoveryCacheTtlMs) || 0);
  const listCacheTtlMs = Math.max(0, Number(options.listCacheTtlMs) || 0);
  const convCacheTtlMs = Math.max(0, Number(options.convCacheTtlMs) || 0);
  const metaCacheTtlMs = Math.max(0, Number(options.metaCacheTtlMs) || 0);
  const explicitPath =
    options.transcriptPath && existsSync(options.transcriptPath) ? options.transcriptPath : '';
  const localList =
    explicitPath || (!includeRecent && requestedConvId)
      ? []
      : discoverLocalTranscriptsCached(discoveryCacheTtlMs);

  let targetEntry = null;
  if (explicitPath) {
    let st = null;
    try {
      st = statSync(explicitPath);
    } catch {
      st = null;
    }
    targetEntry = {
      conversationId: requestedConvId || '',
      surface: 'antigravity-cli',
      transcriptPath: explicitPath,
      mtimeMs: st?.mtimeMs || 0,
      size: st?.size || 0,
      updatedAt: st ? st.mtime.toISOString() : new Date().toISOString(),
    };
  } else if (requestedConvId) {
    // A requested conversation without a local transcript still gets RPC data;
    // it never falls back to another conversation's transcript.
    const cachedMatch = includeRecent
      ? localList.find((x) => x.conversationId === requestedConvId) || null
      : null;
    targetEntry = refreshTargetEntry(cachedMatch, requestedConvId);
  } else {
    const initialTarget = localList.find((x) => x.isHostSurface) || localList[0] || null;
    targetEntry = refreshTargetEntry(initialTarget, initialTarget?.conversationId);
  }

  const conversationId = requestedConvId || targetEntry?.conversationId || '';
  const transcriptData = loadTranscriptMetrics(targetEntry?.transcriptPath, options.fallbackModel);

  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS || '';
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  const hasLsEnv = Boolean(
    !shouldIsolateFromHostLs() && parseLoopbackLsBase(lsAddr) && csrfToken
  );
  const lsScope = `${lsAddr}|${csrfToken}`;
  const transcriptSig = targetEntry ? `${targetEntry.mtimeMs}:${targetEntry.size}` : 'none';
  const convRpcTimeoutMs = Math.min(rpcTimeoutMs, 1500);

  // Run LS metadata, ConversationService, and UserStatus quota/catalog RPCs in parallel
  const [rpcMeta, convRes, recentListRes, childrenListRes, initialCatalog] = await Promise.all([
    hasLsEnv && conversationId
      ? cachedRpcCall(`${lsScope}|meta|${conversationId}|${transcriptSig}`, metaCacheTtlMs, () =>
          callLsRpc(
            'GetCascadeTrajectoryGeneratorMetadata',
            {
              cascadeId: conversationId,
              includeMessages: false,
            },
            rpcTimeoutMs
          )
        )
      : null,
    hasLsEnv && conversationId
      ? cachedRpcCall(`${lsScope}|conv|${conversationId}`, convCacheTtlMs, () =>
          callConversationRpc('GetConversation', { conversationId }, convRpcTimeoutMs)
        )
      : null,
    hasLsEnv && includeRecent
      ? cachedRpcCall(`${lsScope}|list:recent`, listCacheTtlMs, () =>
          callConversationRpc(
            'ListConversations',
            { pageSize: 20, includeArchived: false },
            convRpcTimeoutMs
          )
        )
      : null,
    hasLsEnv && conversationId && includeSubagents
      ? cachedRpcCall(`${lsScope}|list:children|${conversationId}`, listCacheTtlMs, () =>
          callConversationRpc(
            'ListConversations',
            { parentConversationId: conversationId, pageSize: 50, includeArchived: true },
            convRpcTimeoutMs
          )
        )
      : null,
    hasLsEnv && includeRecent
      ? fetchLsCatalog({
          timeoutMs: Math.min(rpcTimeoutMs, 1000),
          preferUserStatus: true,
        })
      : { labels: new Map(), quotas: new Map() },
  ]);

  const convInfo = extractConversationInfo(convRes);

  const rpcItems = (rpcMeta?.generatorMetadata || []).filter((m) => m && m.chatModel);
  const turns = [];
  let activeModel =
    firstConcreteModelName(transcriptData.modelHint) ||
    transcriptData.modelHint ||
    'Gemini 3.1 Pro (High)';
  let latestTokenBreakdown = null;
  let maxRpcCheckpointIndex = 0;

  const tTurnIndexByStep = new Map();
  for (let idx = 0; idx < transcriptData.turns.length; idx++) {
    const tt = transcriptData.turns[idx];
    if (tt.hasStepIndex) {
      tTurnIndexByStep.set(Number(tt.stepIndex), idx);
    }
  }

  if (rpcItems.length > 0) {
    const matchedTranscriptIndices = new Set();
    const mergedEntries = [];
    let firstRpcModel = '';
    let firstRpcModelId = '';
    let firstRpcDisplayFromSlug = false;
    let firstRpcPlaceholderId = '';

    for (let i = 0; i < rpcItems.length; i++) {
      const rItem = rpcItems[i];
      const cm = rItem.chatModel;
      const stepIndices = Array.isArray(rItem.stepIndices) ? rItem.stepIndices : [];
      let tIdx = -1;
      for (const rawIdx of stepIndices) {
        const cand = tTurnIndexByStep.get(Number(rawIdx));
        if (cand !== undefined && !matchedTranscriptIndices.has(cand)) {
          tIdx = cand;
          break;
        }
      }
      if (
        tIdx === -1 &&
        stepIndices.length === 0 &&
        rpcItems.length === transcriptData.turns.length &&
        !matchedTranscriptIndices.has(i)
      ) {
        tIdx = i;
      }
      const tTurn = tIdx >= 0 ? transcriptData.turns[tIdx] : null;
      if (tIdx >= 0) matchedTranscriptIndices.add(tIdx);

      const stepIdx = tTurn?.hasStepIndex
        ? tTurn.stepIndex
        : (stepIndices[0] ?? tTurn?.stepIndex ?? i);

      const usage = cm.usage || {};
      const ctxMeta = cm.chatStartMetadata?.contextWindowMetadata || {};
      const cpIdx = Number(ctxMeta.checkpointIndex || 0);
      if (cpIdx > maxRpcCheckpointIndex) {
        maxRpcCheckpointIndex = cpIdx;
      }
      const inUncached = Number(usage.inputTokens ?? tTurn?.inUncached ?? 0);
      const inCached = Number(usage.cacheReadTokens ?? tTurn?.inCached ?? 0);
      const cacheWriteTokens = Number(usage.cacheWriteTokens ?? 0);
      const totalInput = inUncached + inCached + cacheWriteTokens;

      const hasThinkSplit = usage.outputTokens !== undefined;
      const outTokens = Number(usage.outputTokens ?? tTurn?.outTokens ?? 0);
      const thinkTokens = Number(usage.thinkingOutputTokens ?? 0);
      const respTokens = Number(
        usage.responseOutputTokens ?? (outTokens >= thinkTokens ? outTokens - thinkTokens : outTokens)
      );

      const ttftSec = parseDurationSec(cm.timeToFirstToken);
      const streamSec = parseDurationSec(cm.streamingDuration);
      const interrupted = Boolean(tTurn?.interrupted);
      const hasRpcE2e = ttftSec + streamSec > 0;
      const e2eSec = hasRpcE2e
        ? ttftSec + streamSec
        : !interrupted
          ? tTurn?.e2eSec || 0
          : 0;
      const e2eSource = hasRpcE2e ? 'rpc' : e2eSec > 0 ? 'transcript' : 'rpc';

      const contextUsed = totalInput > 0 ? totalInput : Number(ctxMeta.estimatedTokensUsed || 0);
      const hostCompactionLimit = positiveTokenLimit(ctxMeta.maxContextTokens);
      const maxContext = DEFAULT_PHYSICAL_MAX_CONTEXT;

      const explicitTModel = tTurn?.hasExplicitModel ? tTurn.model : '';
      const explicitTModelId = tTurn?.hasExplicitModel ? tTurn.modelId : '';
      const explicitTBackendId = tTurn?._stepModelId || '';
      const rawPlaceholderId = firstPlaceholderModelId(
        cm.model,
        usage.model,
        cm.responseModel,
        cm.modelDisplayName,
        explicitTModelId,
        explicitTModel,
        tTurn?._placeholderModelId
      );
      const concreteDisplay = firstConcreteModelName(
        cm.modelDisplayName,
        tTurn && !tTurn._displayFromSlug ? explicitTModel : ''
      );
      const concreteBackendId = firstConcreteModelName(
        cm.responseModel,
        usage.model,
        cm.model,
        explicitTBackendId
      );
      const turnModelDisplay =
        concreteDisplay ||
        firstConcreteModelName(
          cm.responseModel,
          usage.model,
          cm.model,
          explicitTModel,
          explicitTModelId
        ) ||
        rawPlaceholderId ||
        activeModel;
      const turnModelId =
        concreteBackendId ||
        firstNonEmptyModelName(
          cm.responseModel,
          usage.model,
          cm.model,
          explicitTModelId,
          turnModelDisplay
        );
      const displayFromSlug = Boolean(
        !concreteDisplay && concreteBackendId && turnModelDisplay === concreteBackendId
      );

      if (turnModelDisplay && !isOpaquePlaceholderModelId(turnModelDisplay)) {
        activeModel = turnModelDisplay;
        if (!firstRpcModel) {
          firstRpcModel = turnModelDisplay;
          firstRpcModelId = concreteBackendId || '';
          firstRpcDisplayFromSlug = displayFromSlug;
          firstRpcPlaceholderId = rawPlaceholderId || '';
        }
      }

      // Guard decodeTps against single-chunk buffered responses (streamSec < 0.15s)
      const decodeTps = !interrupted && streamSec >= 0.15 ? outTokens / streamSec : 0;
      const e2eTps = !interrupted && e2eSec >= 0.05 ? outTokens / e2eSec : 0;
      const visibleE2eTps = !interrupted && e2eSec >= 0.05 ? respTokens / e2eSec : 0;

      const numericStep = Number(stepIdx);
      mergedEntries.push({
        sortStep: Number.isFinite(numericStep) ? numericStep : Number.MAX_SAFE_INTEGER,
        order: transcriptData.turns.length + i,
        tokenBreakdown: ctxMeta.tokenBreakdown || null,
        turnObj: {
          turn: 0,
          stepIndex: stepIdx,
          createdAt: tTurn?.createdAt || cm.chatStartMetadata?.createdAt || null,
          interrupted,
          model: turnModelDisplay,
          modelId: turnModelId,
          _placeholderModelId: rawPlaceholderId,
          _hasBackendModelId: Boolean(concreteBackendId),
          _displayFromSlug: displayFromSlug,
          inUncached,
          inCached,
          cacheWriteTokens,
          totalInput,
          contextUsed,
          maxContext,
          compactionMaxContext: hostCompactionLimit || DEFAULT_COMPACTION_MAX_CONTEXT,
          compactionLimitSource: hostCompactionLimit > 0 ? 'rpc' : 'fallback',
          _hostCompactionMaxContext: hostCompactionLimit,
          cacheHitRate: totalInput > 0 ? (inCached / totalInput) * 100 : 0,
          outTokens,
          thinkTokens,
          respTokens,
          hasThinkSplit,
          ttftSec,
          streamSec,
          e2eSec,
          decodeTps,
          e2eTps,
          visibleE2eTps,
          e2eSource,
          source: 'rpc',
        },
      });
    }

    // Preserve earlier or unmatched transcript turns when RPC only covers recent turns
    for (let tIdx = 0; tIdx < transcriptData.turns.length; tIdx++) {
      if (matchedTranscriptIndices.has(tIdx)) continue;
      const tTurn = transcriptData.turns[tIdx];
      const fallbackM = firstRpcModel || activeModel || 'Gemini';
      const model = tTurn.hasExplicitModel ? tTurn.model : fallbackM;
      const modelId = tTurn.hasExplicitModel
        ? tTurn.modelId || model
        : firstRpcModelId || model;
      const {
        hasStepIndex: _hs,
        hasExplicitModel: _hm,
        _stepModelId: _sm,
        ...restTurn
      } = tTurn;
      const numericStep = Number(tTurn.stepIndex);
      mergedEntries.push({
        sortStep: Number.isFinite(numericStep) ? numericStep : tIdx,
        order: tIdx,
        tokenBreakdown: null,
        turnObj: {
          ...restTurn,
          model,
          modelId,
          _placeholderModelId:
            tTurn._placeholderModelId || (tTurn.hasExplicitModel ? '' : firstRpcPlaceholderId),
          _hasBackendModelId: tTurn.hasExplicitModel
            ? Boolean(tTurn._hasBackendModelId)
            : Boolean(firstRpcModelId),
          _displayFromSlug: tTurn.hasExplicitModel
            ? Boolean(tTurn._displayFromSlug)
            : firstRpcDisplayFromSlug,
        },
      });
    }

    mergedEntries.sort((a, b) => a.sortStep - b.sortStep || a.order - b.order);
    for (let idx = 0; idx < mergedEntries.length; idx++) {
      const entry = mergedEntries[idx];
      entry.turnObj.turn = idx + 1;
      if (entry.tokenBreakdown) {
        latestTokenBreakdown = entry.tokenBreakdown;
      }
      turns.push(entry.turnObj);
    }
  } else {
    for (let idx = 0; idx < transcriptData.turns.length; idx++) {
      const {
        hasStepIndex: _hs,
        hasExplicitModel: _hm,
        _stepModelId: _sm,
        ...restTurn
      } = transcriptData.turns[idx];
      turns.push({
        ...restTurn,
        turn: idx + 1,
        model: restTurn.model || activeModel || 'Gemini',
        modelId: restTurn.modelId || restTurn.model || activeModel || 'Gemini',
      });
    }
  }

  // Stage A: bidirectional session-level collapse across placeholder enums, backend IDs, and display names
  applySessionModelCollapse(turns);

  // Stage B: lazy LS model catalog lookup only if any turn still has an unresolved placeholder or backend slug
  let catalog = initialCatalog;
  const needsCatalog =
    rpcItems.length > 0 &&
    turns.some(
      (t) => isOpaquePlaceholderModelId(t.model) || (t._displayFromSlug && t._placeholderModelId)
    );
  if (needsCatalog) {
    if (catalog.labels.size === 0) {
      catalog = await fetchLsCatalog({
        timeoutMs: rpcTimeoutMs,
        needLabels: true,
      });
    }
    if (catalog.labels.size > 0 && applyCatalogLabelsToTurns(turns, catalog.labels)) {
      applySessionModelCollapse(turns);
    }
  }

  const lastConcreteTurn = [...turns]
    .reverse()
    .find((t) => t.model && !isOpaquePlaceholderModelId(t.model));
  if (lastConcreteTurn) {
    activeModel = lastConcreteTurn.model;
  } else if (turns.length > 0 && turns[turns.length - 1].model) {
    activeModel = turns[turns.length - 1].model;
  }
  const activePlaceholderId =
    (lastConcreteTurn || turns[turns.length - 1])?._placeholderModelId || '';

  for (const t of turns) {
    delete t._placeholderModelId;
    delete t._hasBackendModelId;
    delete t._displayFromSlug;
    delete t._stepModelId;
  }

  // Compute per-turn cost using each turn's own model pricing (when requestedPricing === 'auto')
  for (const t of turns) {
    Object.assign(t, computeTurnBilling(t, requestedPricing));
  }

  const lastTurn = turns[turns.length - 1] || null;
  const pricingProfileKey =
    lastTurn?.pricingProfileKey || resolvePricingProfileKey(activeModel, requestedPricing);
  const pricingProfile = PRICING_PROFILES[pricingProfileKey] || PRICING_PROFILES.gemini_3_1_pro;

  // Time-weighted session TPS and stall classification
  const validDecodeTurns = turns.filter((t) => !t.interrupted && t.streamSec >= 0.15 && t.outTokens > 0);
  const { sampleTurns: validE2eTurns, stalledTurns } = evaluateE2eTurns(turns);
  const validE2eSet = new Set(validE2eTurns);
  for (const t of turns) {
    t.stalled = stalledTurns.has(t);
  }
  const ttftTurns = turns.filter((t) => !t.interrupted && t.ttftSec > 0);

  const currentTurn = [...turns].reverse().find((t) => t.contextUsed > 0) || lastTurn;
  const rpcConnected = rpcItems.length > 0;
  const rawOverride = options.autoCompactOverride ?? process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
  const overrideLimit = parseAutoCompactOverride(
    rawOverride,
    currentTurn?.maxContext || DEFAULT_PHYSICAL_MAX_CONTEXT
  );
  for (let i = 0; i < turns.length; i++) {
    if (turns[i]._hostCompactionMaxContext === 0) {
      const res = resolveCompactionLimit(
        turns.slice(0, i + 1),
        turns[i],
        rpcConnected,
        overrideLimit
      );
      turns[i].compactionMaxContext = res.limit;
      turns[i].compactionLimitSource = res.source;
    }
  }
  const resolvedCompaction = resolveCompactionLimit(
    turns,
    currentTurn,
    rpcConnected,
    overrideLimit
  );
  for (const t of turns) {
    stripInternalTurnFields(t);
  }
  const lastPerfTurn =
    [...turns].reverse().find((t) => !t.interrupted && (validE2eSet.has(t) || t.decodeTps > 0)) ||
    [...turns].reverse().find((t) => !t.interrupted && !t.stalled && t.e2eTps > 0) ||
    currentTurn;

  const totalOutTokens = turns.reduce((acc, t) => acc + t.outTokens, 0);
  const totalThinkTokens = turns.reduce((acc, t) => acc + t.thinkTokens, 0);
  const totalRespTokens = turns.reduce((acc, t) => acc + t.respTokens, 0);
  const totalInUncached = turns.reduce((acc, t) => acc + t.inUncached, 0);
  const totalInCached = turns.reduce((acc, t) => acc + t.inCached, 0);
  const totalCacheWriteTokens = turns.reduce((acc, t) => acc + (t.cacheWriteTokens || 0), 0);
  const totalInputTokens = totalInUncached + totalInCached + totalCacheWriteTokens;
  const sessionTotalTokens = totalInputTokens + totalOutTokens;
  const sessionNetTokens = totalInUncached + totalCacheWriteTokens + totalOutTokens;

  const totalInUncachedCostUsd = turns.reduce((acc, t) => acc + (t.inUncachedCostUsd || 0), 0);
  const totalInCachedCostUsd = turns.reduce((acc, t) => acc + (t.inCachedCostUsd || 0), 0);
  const totalCacheWriteCostUsd = turns.reduce((acc, t) => acc + (t.cacheWriteCostUsd || 0), 0);
  const totalInputCostUsd = turns.reduce((acc, t) => acc + (t.inputCostUsd || 0), 0);
  const totalThinkCostUsd = turns.reduce((acc, t) => acc + (t.thinkCostUsd || 0), 0);
  const totalRespCostUsd = turns.reduce((acc, t) => acc + (t.respCostUsd || 0), 0);
  const totalOutputCostUsd = turns.reduce((acc, t) => acc + (t.outputCostUsd || 0), 0);
  const totalCostUsd = turns.reduce((acc, t) => acc + (t.costUsd || 0), 0);
  const noCacheTotalCostUsd = turns.reduce((acc, t) => acc + (t.noCacheTotalCostUsd || 0), 0);
  const savedByCacheUsd = Math.max(0, noCacheTotalCostUsd - totalCostUsd);
  const savedByCachePct =
    noCacheTotalCostUsd > 0 ? (savedByCacheUsd / noCacheTotalCostUsd) * 100 : 0;
  const highTierTurnCount = turns.filter((t) => t.isHighTier).length;

  // Per-Model ID Aggregation (分模型统计与计费明细)
  const modelMap = new Map();
  for (const t of turns) {
    const modelId = String(t.modelId || t.model || 'Gemini').trim();
    const modelName = String(t.model || modelId).trim();
    const key = `${modelId}::${modelName}`;
    if (!modelMap.has(key)) {
      modelMap.set(key, {
        modelId,
        model: modelName,
        pricingProfileKey: t.pricingProfileKey,
        pricingProfileLabel: t.pricingProfileLabel,
        pricingProfileFullLabel: t.pricingProfileFullLabel,
        turnCount: 0,
        highTierTurnCount: 0,
        inUncached: 0,
        inCached: 0,
        cacheWriteTokens: 0,
        totalInput: 0,
        outTokens: 0,
        thinkTokens: 0,
        respTokens: 0,
        totalTokens: 0,
        inUncachedCostUsd: 0,
        inCachedCostUsd: 0,
        cacheWriteCostUsd: 0,
        inputCostUsd: 0,
        thinkCostUsd: 0,
        respCostUsd: 0,
        outputCostUsd: 0,
        costUsd: 0,
        noCacheTotalCostUsd: 0,
        _turns: [],
        _decOutSum: 0,
        _decSecSum: 0,
        _ttftSum: 0,
        _ttftCount: 0,
      });
    }
    const g = modelMap.get(key);
    g.turnCount += 1;
    if (t.isHighTier) g.highTierTurnCount += 1;
    g.inUncached += t.inUncached;
    g.inCached += t.inCached;
    g.cacheWriteTokens += t.cacheWriteTokens || 0;
    g.totalInput += t.totalInput;
    g.outTokens += t.outTokens;
    g.thinkTokens += t.thinkTokens;
    g.respTokens += t.respTokens;
    g.totalTokens += t.totalInput + t.outTokens;
    g.inUncachedCostUsd += t.inUncachedCostUsd || 0;
    g.inCachedCostUsd += t.inCachedCostUsd || 0;
    g.cacheWriteCostUsd += t.cacheWriteCostUsd || 0;
    g.inputCostUsd += t.inputCostUsd || 0;
    g.thinkCostUsd += t.thinkCostUsd || 0;
    g.respCostUsd += t.respCostUsd || 0;
    g.outputCostUsd += t.outputCostUsd || 0;
    g.costUsd += t.costUsd || 0;
    g.noCacheTotalCostUsd += t.noCacheTotalCostUsd || 0;
    g._turns.push(t);
    if (!t.interrupted && t.streamSec >= 0.15 && t.outTokens > 0) {
      g._decOutSum += t.outTokens;
      g._decSecSum += t.streamSec;
    }
    if (!t.interrupted && t.ttftSec > 0) {
      g._ttftSum += t.ttftSec;
      g._ttftCount += 1;
    }
  }

  const modelStats = Array.from(modelMap.values())
    .map((g) => {
      const cacheHitRate = g.totalInput > 0 ? (g.inCached / g.totalInput) * 100 : 0;
      const turnSharePct = turns.length > 0 ? (g.turnCount / turns.length) * 100 : 0;
      const tokenSharePct = sessionTotalTokens > 0 ? (g.totalTokens / sessionTotalTokens) * 100 : 0;
      const costSharePct = totalCostUsd > 0 ? (g.costUsd / totalCostUsd) * 100 : 0;
      const savedByCacheUsdModel = Math.max(0, g.noCacheTotalCostUsd - g.costUsd);
      const savedByCachePctModel =
        g.noCacheTotalCostUsd > 0 ? (savedByCacheUsdModel / g.noCacheTotalCostUsd) * 100 : 0;
      const modelE2eTurns = selectE2eSampleTurns(g._turns);
      const e2eOutSum = modelE2eTurns.reduce((a, t) => a + t.outTokens, 0);
      const e2eSecSum = modelE2eTurns.reduce((a, t) => a + t.e2eSec, 0);
      const avgE2eTpsModel = e2eSecSum > 0 ? e2eOutSum / e2eSecSum : 0;
      const avgDecodeTpsModel = g._decSecSum > 0 ? g._decOutSum / g._decSecSum : 0;
      const avgTtftSecModel = g._ttftCount > 0 ? g._ttftSum / g._ttftCount : 0;
      return {
        modelId: g.modelId,
        model: g.model,
        pricingProfileKey: g.pricingProfileKey,
        pricingProfileLabel: g.pricingProfileLabel,
        pricingProfileFullLabel: g.pricingProfileFullLabel,
        turnCount: g.turnCount,
        turnSharePct,
        highTierTurnCount: g.highTierTurnCount,
        inUncached: g.inUncached,
        inCached: g.inCached,
        cacheWriteTokens: g.cacheWriteTokens,
        totalInput: g.totalInput,
        cacheHitRate,
        outTokens: g.outTokens,
        thinkTokens: g.thinkTokens,
        respTokens: g.respTokens,
        totalTokens: g.totalTokens,
        tokenSharePct,
        avgE2eTps: avgE2eTpsModel,
        avgDecodeTps: avgDecodeTpsModel,
        avgTtftSec: avgTtftSecModel,
        inUncachedCostUsd: g.inUncachedCostUsd,
        inCachedCostUsd: g.inCachedCostUsd,
        cacheWriteCostUsd: g.cacheWriteCostUsd,
        inputCostUsd: g.inputCostUsd,
        thinkCostUsd: g.thinkCostUsd,
        respCostUsd: g.respCostUsd,
        outputCostUsd: g.outputCostUsd,
        costUsd: g.costUsd,
        costSharePct,
        noCacheTotalCostUsd: g.noCacheTotalCostUsd,
        savedByCacheUsd: savedByCacheUsdModel,
        savedByCachePct: savedByCachePctModel,
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  const sumDecodeOut = validDecodeTurns.reduce((a, t) => a + t.outTokens, 0);
  const sumDecodeSec = validDecodeTurns.reduce((a, t) => a + t.streamSec, 0);
  const avgDecodeTps = sumDecodeSec > 0 ? sumDecodeOut / sumDecodeSec : 0;

  const sumE2eOut = validE2eTurns.reduce((a, t) => a + t.outTokens, 0);
  const sumE2eSec = validE2eTurns.reduce((a, t) => a + t.e2eSec, 0);
  const avgE2eTps = sumE2eSec > 0 ? sumE2eOut / sumE2eSec : 0;
  const validVisTurns = validE2eTurns.filter((t) => t.hasThinkSplit);
  const sumVisResp = validVisTurns.reduce((a, t) => a + t.respTokens, 0);
  const sumVisSec = validVisTurns.reduce((a, t) => a + t.e2eSec, 0);
  const avgVisibleE2eTps = sumVisSec > 0 ? sumVisResp / sumVisSec : 0;

  const peakE2eTps = Math.max(0, ...validE2eTurns.map((t) => t.e2eTps || 0));
  const peakDecodeTps = Math.max(0, ...validDecodeTurns.map((t) => t.decodeTps || 0));
  const peakTps = peakE2eTps > 0 ? peakE2eTps : peakDecodeTps;
  const avgTtftSec =
    ttftTurns.length > 0
      ? ttftTurns.reduce((a, t) => a + t.ttftSec, 0) / ttftTurns.length
      : 0;

  const contextUsed = currentTurn?.contextUsed || 0;
  const maxContext = currentTurn?.maxContext || DEFAULT_PHYSICAL_MAX_CONTEXT;
  const compactionMaxContext = resolvedCompaction.limit;
  const compactionLimitSource = resolvedCompaction.source;
  const compactionLimitFallbackReason = resolvedCompaction.fallbackReason;
  const contextUsedPct = maxContext > 0 ? (contextUsed / maxContext) * 100 : 0;
  const compactionUsedPct = compactionMaxContext > 0 ? (contextUsed / compactionMaxContext) * 100 : 0;

  const summaryCheckpointCount = Math.max(transcriptData.checkpointCount || 0, maxRpcCheckpointIndex);
  const title = convInfo.title || transcriptData.firstUserPrompt || conversationId.slice(0, 8);
  const runState = convInfo.runState;
  const quota = resolveActiveModelQuota(catalog.quotas, [
    lastConcreteTurn?.modelId,
    lastConcreteTurn?.model,
    activeModel,
    lastTurn?.modelId,
    lastTurn?.model,
    activePlaceholderId,
  ]);
  const subagents =
    !convInfo.parentConversationId && includeSubagents
      ? buildSubagentsRollup(childrenListRes, conversationId, catalog.labels)
      : null;
  const rpcRecentMap = buildRpcRecentMap(recentListRes);
  const recentConversations = includeRecent
    ? mergeRecentConversations(localList, rpcRecentMap)
    : [];

  const lastStep = lastTurn
    ? `${lastTurn.stepIndex}:${lastTurn.totalInput}:${lastTurn.outTokens}:${lastTurn.e2eSec}`
    : '0';
  const topRecent = localList[0]
    ? `${localList[0].conversationId}:${Math.trunc(localList[0].mtimeMs)}`
    : '';
  const recentTopEtag = recentConversations[0]
    ? `${recentConversations[0].conversationId}:${recentConversations[0].updatedAt}:${encodeURIComponent(recentConversations[0].title || '')}:${recentConversations[0].runState || ''}`
    : '';
  const quotaEtag = quota ? `${quota.remainingFraction}` : '';
  const subagentsEtag = subagents
    ? `${subagents.count}:${subagents.runningCount}:${subagents.totalTokens}:${Math.round(subagents.totalCostUsd * 1e6)}`
    : '0';
  const etag = `v1:${conversationId}:${requestedPricing || 'auto'}:${pricingProfileKey}:${activeModel}:${modelStats.length}:${Math.trunc(targetEntry?.mtimeMs || 0)}:${targetEntry?.size || 0}:${rpcItems.length}:${summaryCheckpointCount}:${compactionMaxContext}:${compactionLimitSource}:${turns.length}:${lastStep}:${topRecent}:${recentTopEtag}:${runState}:${encodeURIComponent(title)}:${quotaEtag}:${subagentsEtag}`;

  return {
    etag,
    conversationId,
    surface: targetEntry?.surface || 'antigravity',
    updatedAt: targetEntry?.updatedAt || convInfo.updateTime || new Date().toISOString(),
    title,
    runState,
    model: activeModel || 'Gemini',
    detectedModel: rpcItems.length > 0 ? activeModel : transcriptData.detectedModel || '',
    rpcConnected,
    quota,
    subagents,
    summary: {
      turnCount: turns.length,
      modelCount: modelStats.length,
      checkpointCount: summaryCheckpointCount,
      contextUsed,
      maxContext,
      contextUsedPct,
      contextRemaining: Math.max(0, maxContext - contextUsed),
      compactionMaxContext,
      compactionLimitSource,
      compactionLimitFallbackReason,
      compactionUsedPct,
      compactionRemaining: Math.max(0, compactionMaxContext - contextUsed),
      lastCacheHitRate: currentTurn?.cacheHitRate || 0,
      lastCachedTokens: currentTurn?.inCached || 0,
      lastUncachedTokens: currentTurn?.inUncached || 0,
      lastCacheWriteTokens: currentTurn?.cacheWriteTokens || 0,
      sessionCacheHitRate: totalInputTokens > 0 ? (totalInCached / totalInputTokens) * 100 : 0,
      lastDecodeTps: lastPerfTurn?.decodeTps || 0,
      lastE2eTps: lastPerfTurn?.e2eTps || 0,
      lastVisibleE2eTps: lastPerfTurn?.visibleE2eTps || 0,
      avgDecodeTps,
      avgE2eTps,
      avgVisibleE2eTps,
      peakE2eTps,
      peakDecodeTps,
      peakTps,
      lastTurnInterrupted: Boolean(currentTurn?.interrupted),
      lastTtftSec: currentTurn?.ttftSec || 0,
      lastStreamSec: currentTurn?.streamSec || 0,
      lastE2eSec: currentTurn?.e2eSec || 0,
      avgTtftSec,
      lastOutTokens: currentTurn?.outTokens || 0,
      lastThinkTokens: currentTurn?.thinkTokens || 0,
      lastRespTokens: currentTurn?.respTokens || 0,
      totalInUncached,
      totalInCached,
      totalCacheWriteTokens,
      totalInputTokens,
      totalOutTokens,
      totalThinkTokens,
      totalRespTokens,
      sessionTotalTokens,
      sessionNetTokens,
      pricingProfileKey,
      pricingProfileLabel: pricingProfile.shortLabel,
      pricingProfileFullLabel: pricingProfile.label,
      priceTierThreshold: pricingProfile.tierThreshold || 0,
      lastTurnCostUsd: currentTurn?.costUsd || 0,
      totalInUncachedCostUsd,
      totalInCachedCostUsd,
      totalCacheWriteCostUsd,
      totalInputCostUsd,
      totalThinkCostUsd,
      totalRespCostUsd,
      totalOutputCostUsd,
      totalCostUsd,
      noCacheTotalCostUsd,
      savedByCacheUsd,
      savedByCachePct,
      highTierTurnCount,
    },
    modelStats,
    tokenBreakdown: latestTokenBreakdown,
    turns,
    recentConversations,
  };
}

function fmtCompactCount(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return `${Math.trunc(v)}`;
}

function fmtCostUsd(n) {
  const v = Number(n || 0);
  if (v >= 1) return `$${v.toFixed(2)}`;
  if (v >= 0.01) return `$${v.toFixed(3)}`;
  return `$${v.toFixed(4)}`;
}

export function formatMetricsSummaryText(m) {
  const s = m.summary || {};
  const compSource = s.compactionLimitSource || 'fallback';
  const isEstCompaction = compSource === 'fallback';
  const compLimitLabel = `${isEstCompaction ? '~' : ''}${fmtCompactCount(s.compactionMaxContext)}`;
  const compSuffix =
    compSource === 'rpc'
      ? 'compaction limit'
      : compSource === 'override'
        ? 'compaction override'
        : 'est. compaction limit';
  const lines = [
    `Conversation: ${m.conversationId || 'unknown'} (${m.surface || 'antigravity'} · ${m.rpcConnected ? 'RPC' : 'Transcript'})`,
    `Model: ${m.model} (${s.pricingProfileLabel || s.pricingProfileKey})`,
    `Turns: ${s.turnCount || 0} (Compactions: ${s.checkpointCount || 0})`,
    `Context: ${fmtCompactCount(s.contextUsed)} / ${compLimitLabel} (${Number(s.compactionUsedPct || 0).toFixed(1)}% of ${compSuffix}; ${Number(s.contextUsedPct || 0).toFixed(1)}% of ${fmtCompactCount(s.maxContext)} window)`,
    `Prompt Cache: ${Number(s.lastCacheHitRate || 0).toFixed(1)}% last turn · ${Number(s.sessionCacheHitRate || 0).toFixed(1)}% session avg (saved ${fmtCostUsd(s.savedByCacheUsd)})`,
    `Session Tokens: ${fmtCompactCount(s.sessionTotalTokens)} total (${fmtCompactCount(s.totalInputTokens)} in / ${fmtCompactCount(s.totalOutTokens)} out)`,
    `API List Cost: ${fmtCostUsd(s.totalCostUsd)} (last turn ${fmtCostUsd(s.lastTurnCostUsd)})`,
  ];
  const tpsParts = [];
  if (s.avgE2eTps > 0) tpsParts.push(`E2E ${Number(s.avgE2eTps).toFixed(1)} tok/s`);
  if (s.avgDecodeTps > 0) tpsParts.push(`Decode ${Number(s.avgDecodeTps).toFixed(1)} tok/s`);
  if (s.avgTtftSec > 0) tpsParts.push(`Avg TTFT ${Number(s.avgTtftSec).toFixed(2)}s`);
  lines.push(`Speed: ${tpsParts.length ? tpsParts.join(' · ') : '--'}`);
  if (Array.isArray(m.modelStats) && m.modelStats.length > 1) {
    lines.push('By Model:');
    for (const ms of m.modelStats) {
      lines.push(
        `  - ${ms.model}: ${ms.turnCount} turns, ${fmtCompactCount(ms.totalTokens)} tok, ${fmtCostUsd(ms.costUsd)} (${Number(ms.costSharePct || 0).toFixed(0)}%)`
      );
    }
  }
  return lines.join('\n');
}

function parseMetricsCliArgs(argv) {
  const opts = { transcriptPath: '', convId: '', pricing: 'auto', json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--transcript' || a === '-t') {
      if (!argv[i + 1]) throw new Error(`${a} requires a path.`);
      opts.transcriptPath = resolve(argv[++i]);
    } else if (a === '--conversation' || a === '--conv' || a === '-c') {
      if (!argv[i + 1]) throw new Error(`${a} requires an ID.`);
      opts.convId = argv[++i];
    } else if (a === '--pricing' || a === '-p') {
      if (!argv[i + 1]) throw new Error(`${a} requires a pricing key.`);
      opts.pricing = argv[++i];
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else if (!a.startsWith('-') && !opts.convId) {
      opts.convId = a;
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  if (!opts.convId && !opts.transcriptPath && !process.env.AGY_GEMINI_ROOT) {
    opts.convId = process.env.ANTIGRAVITY_CONVERSATION_ID || '';
  }
  return opts;
}

if (isMain) {
  try {
    const opts = parseMetricsCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(
        'Usage: node metrics.mjs [--transcript <path>] [--conversation <id>] [--pricing <key>] [--json]'
      );
      process.exit(0);
    }
    const metrics = await getConversationMetrics(opts.convId, opts.pricing, {
      transcriptPath: opts.transcriptPath,
      includeRecent: false,
      rpcTimeoutMs: 800,
    });
    console.log(opts.json ? JSON.stringify(metrics, null, 2) : formatMetricsSummaryText(metrics));
  } catch (err) {
    console.error(`[context-monitor] ${err.message}`);
    process.exit(1);
  }
}
