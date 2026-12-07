import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import {
  PRICING_PROFILES,
  resolvePricingProfileKey,
  computeTurnCost,
} from '../sidecars/context-monitor/pricing.mjs';
import {
  callConversationRpc,
  extractModelLabelsFromPayload,
  extractModelQuotasFromPayload,
  formatMetricsSummaryText,
  parseAutoCompactOverride,
  parseDurationSec,
  parseTranscriptMetrics,
  resolveCompactionLimit,
  getConversationMetrics,
} from '../sidecars/context-monitor/metrics.mjs';
import {
  formatStatusLine,
  formatTerminalTitle,
  resolveGitBranch,
  splitModelAndEffort,
  stripAnsi as stripAnsiStatus,
} from '../sidecars/context-monitor/statusline.mjs';

describe('Pricing & Cost Engine', () => {
  it('resolves model names to accurate pricing profiles in auto mode', () => {
    const cases = {
      'Gemini 4 Argon (High)': 'gemini_4_argon',
      'gemini-4-argon': 'gemini_4_argon',
      'Gemini 4 Carbon (Medium)': 'gemini_4_argon',
      'gemini-4-carbon': 'gemini_4_argon',
      'Gemini 4 Neon (High)': 'gemini_4_neon',
      'Gemini 4 Neon (Extra High)': 'gemini_4_neon',
      'gemini-4-neon': 'gemini_4_neon',
      'gemini-4-neon-xhigh': 'gemini_4_neon',
      'Orchestrator (Neon)': 'gemini_4_neon',
      'Orchestrator (Neon) gemini-pro-orchestrator-neon': 'gemini_4_neon',
      'Orchestrator (Neon) MODEL_PLACEHOLDER_M537': 'gemini_4_neon',
      'gemini-pro-orchestrator-neon': 'gemini_4_neon',
      'Orchestrator (Neon) gemini-flash-worker-agy': 'gemini_4_neon',
      'Gemini 4 Hydrogen (Orchestrator)': 'gemini_4_hydrogen',
      'gemini-4-hydrogen': 'gemini_4_hydrogen',
      'Gemini 4 Hydrogen (Orchestrator) gemini-flash-worker-agy': 'gemini_4_hydrogen',
      'Orchestrator (Carbon) gemini-flash-worker-agy': 'gemini_4_argon',
      'Gemini 3.1 Pro (High)': 'gemini_3_1_pro',
      'Gemini 2.5 Pro': 'gemini_pro',
      'Gemini 3.8 Flash': 'gemini_3_6_flash',
      'Gemini 3.7 Flash (High)': 'gemini_3_6_flash',
      'gemini-3.6-flash': 'gemini_3_6_flash',
      'Gemini 3.6 Flash gemini-3.6-flash-001': 'gemini_3_6_flash',
      'gemini-3.8-flash-20261001': 'gemini_3_6_flash',
      'gemini-3-flash-preview': 'gemini_3_flash',
      'Gemini 2.5 Flash': 'gemini_flash',
      'Claude Opus 5.5': 'claude_opus_5_5',
      'claude-opus-5-5': 'claude_opus_5_5',
      'Claude Opus 5.5 (Thinking)': 'claude_opus_5_5',
      // RPC turns join the display name with an opaque model ID.
      'Claude Opus 5.5 (Thinking) MODEL_PLACEHOLDER_M26': 'claude_opus_5_5',
      'Gemini 3.8 Flash MODEL_PLACEHOLDER_M26': 'gemini_3_6_flash',
      'Claude Opus 4.6 (Thinking)': 'claude_opus',
      'Claude Sonnet 5.5 (Thinking)': 'claude_sonnet_5_5',
      'claude-sonnet-5-5-20261001': 'claude_sonnet_5_5',
      'Claude Sonnet 4.6 (Thinking)': 'claude_sonnet',
      'claude-sonnet-4-6': 'claude_sonnet',
    };
    for (const [name, key] of Object.entries(cases)) {
      assert.equal(resolvePricingProfileKey(name, 'auto'), key, name);
    }
    assert.equal(resolvePricingProfileKey('Claude Opus 4.6', 'gemini_flash'), 'gemini_flash');
  });

  it('computes base-tier (<=200k) and high-tier (>200k) costs and prompt cache savings accurately', () => {
    const profile = PRICING_PROFILES.gemini_3_1_pro; // base: $2 / $0.2 / $12, high (>200k): $4 / $0.4 / $18
    const baseTurn = {
      inUncached: 50_000,
      inCached: 100_000,
      cacheWriteTokens: 0,
      totalInput: 150_000,
      outTokens: 10_000,
      thinkTokens: 4_000,
      respTokens: 6_000,
    };
    const baseRes = computeTurnCost(baseTurn, profile);
    assert.equal(baseRes.isHighTier, false);
    // inUncached: 0.05M * $2 = $0.10; inCached: 0.10M * $0.2 = $0.02; out: 0.01M * $12 = $0.12 -> total $0.24
    assert.ok(Math.abs(baseRes.costUsd - 0.24) < 1e-9);
    // Without cache: 0.15M * $2 + $0.12 = $0.42 -> saved $0.18
    assert.ok(Math.abs(baseRes.noCacheTotalCostUsd - 0.42) < 1e-9);
    assert.ok(Math.abs(baseRes.savedByCacheUsd - 0.18) < 1e-9);

    const highTurn = {
      inUncached: 50_000,
      inCached: 200_000,
      cacheWriteTokens: 0,
      totalInput: 250_000, // > 200,000 threshold
      outTokens: 10_000,
      thinkTokens: 5_000,
      respTokens: 5_000,
    };
    const highRes = computeTurnCost(highTurn, profile);
    assert.equal(highRes.isHighTier, true);
    // inUncached: 0.05M * $4 = $0.20; inCached: 0.20M * $0.4 = $0.08; out: 0.01M * $18 = $0.18 -> total $0.46
    assert.ok(Math.abs(highRes.costUsd - 0.46) < 1e-9);
  });

  it('bills Gemini 4 Argon and Claude 4.6 or later without a 200k tier, and Argon by the date of each turn', () => {
    const turn = (createdAt) => ({
      inUncached: 50_000,
      inCached: 200_000,
      cacheWriteTokens: 0,
      totalInput: 250_000,
      outTokens: 10_000,
      thinkTokens: 0,
      respTokens: 10_000,
      createdAt,
    });
    const intro = computeTurnCost(turn('2026-11-30T23:59:59Z'), PRICING_PROFILES.gemini_4_argon);
    assert.equal(intro.isHighTier, false);
    // 0.05M * $2 + 0.20M * $0.1 + 0.01M * $10 = $0.10 + $0.02 + $0.10
    assert.ok(Math.abs(intro.costUsd - 0.22) < 1e-9);
    const standard = computeTurnCost(turn('2026-12-01T00:00:00Z'), PRICING_PROFILES.gemini_4_argon);
    // 0.05M * $4 + 0.20M * $0.2 + 0.01M * $20 = $0.20 + $0.04 + $0.20
    assert.ok(Math.abs(standard.costUsd - 0.44) < 1e-9);

    const sonnet = computeTurnCost(turn(null), PRICING_PROFILES.claude_sonnet);
    assert.equal(sonnet.isHighTier, false);
    // 0.05M * $3 + 0.20M * $0.3 + 0.01M * $15 = $0.15 + $0.06 + $0.15
    assert.ok(Math.abs(sonnet.costUsd - 0.36) < 1e-9);

    const hydrogen = computeTurnCost(turn(null), PRICING_PROFILES.gemini_4_hydrogen);
    assert.equal(hydrogen.isHighTier, false);
    // 0.05M * $1.50 + 0.20M * $0.075 + 0.01M * $7.50 = $0.075 + $0.015 + $0.075 = $0.165
    assert.ok(Math.abs(hydrogen.costUsd - 0.165) < 1e-9);

    const neon = computeTurnCost(turn(null), PRICING_PROFILES.gemini_4_neon);
    assert.equal(neon.isHighTier, false);
    // 0.05M * $3.00 + 0.20M * $0.15 + 0.01M * $15.00 = $0.15 + $0.03 + $0.15 = $0.33
    assert.ok(Math.abs(neon.costUsd - 0.33) < 1e-9);
  });

  it('parses duration strings in ms and s', () => {
    assert.equal(parseDurationSec('450ms'), 0.45);
    assert.equal(parseDurationSec('2.5s'), 2.5);
    assert.equal(parseDurationSec(1.25), 1.25);
    assert.equal(parseDurationSec(''), 0);
  });
});

describe('Transcript Parser & Multi-Model Aggregation', () => {
  let tmpRoot;
  let transcriptFile;

  before(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'agy-ctx-test-'));
    process.env.AGY_GEMINI_ROOT = tmpRoot;
    const logDir = join(
      tmpRoot,
      'antigravity',
      'brain',
      'conv-12345678',
      '.system_generated',
      'logs'
    );
    mkdirSync(logDir, { recursive: true });
    transcriptFile = join(logDir, 'transcript.jsonl');

    const lines = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content:
          '<USER_REQUEST>\nBuild Context & TPS Monitor\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Argon (High). No need to comment on this change.\n</USER_SETTINGS_CHANGE>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-10-14T06:00:00.000Z',
        input_tokens: 20000,
        cache_read_tokens: 80000,
        output_tokens: 500,
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        created_at: '2026-10-14T06:00:05.000Z',
      }),
      JSON.stringify({
        step_index: 3,
        type: 'CHECKPOINT',
      }),
      JSON.stringify({
        step_index: 4,
        type: 'USER_INPUT',
        content:
          '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Gemini 4 Argon (High) to Claude Sonnet 4.6. No need to comment.\n</USER_SETTINGS_CHANGE>',
      }),
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-10-14T06:01:00.000Z',
        input_tokens: 15000,
        cache_read_tokens: 210000,
        output_tokens: 600,
      }),
      JSON.stringify({
        step_index: 6,
        type: 'ERROR_MESSAGE',
        created_at: '2026-10-14T06:03:00.000Z',
      }),
    ];
    lines.splice(3, 0, 'null', '[]', '{not json');
    writeFileSync(transcriptFile, lines.join('\n') + '\n', 'utf-8');
  });

  after(() => {
    delete process.env.AGY_GEMINI_ROOT;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('extracts turns, models, checkpoints, and excludes interrupted ERROR_MESSAGE steps from TPS', () => {
    const parsed = parseTranscriptMetrics(transcriptFile);
    assert.equal(parsed.firstUserPrompt, 'Build Context & TPS Monitor');
    assert.equal(parsed.checkpointCount, 1);
    assert.equal(parsed.turns.length, 2);

    // Turn 1: Gemini 4 Argon (High), 5.0s duration, 500 output tokens -> 100 tok/s E2E
    assert.equal(parsed.turns[0].model, 'Gemini 4 Argon (High)');
    assert.equal(parsed.turns[0].interrupted, false);
    assert.equal(parsed.turns[0].e2eSec, 5);
    assert.equal(parsed.turns[0].e2eTps, 100);
    assert.equal(parsed.turns[0].cacheHitRate, 80);

    // Turn 2: Claude Sonnet 4.6, followed by ERROR_MESSAGE -> interrupted = true, e2eTps = 0
    assert.equal(parsed.turns[1].model, 'Claude Sonnet 4.6');
    assert.equal(parsed.turns[1].interrupted, true);
    assert.equal(parsed.turns[1].e2eTps, 0);
    assert.equal(parsed.turns[1].totalInput, 225000);

    for (const t of parsed.turns) {
      assert.deepEqual(
        Object.keys(t).filter((k) => k.startsWith('_')),
        []
      );
    }
  });

  it('aggregates dual-track context watermarks and per-model billing in getConversationMetrics', async () => {
    const metrics = await getConversationMetrics('conv-12345678', 'auto');
    assert.equal(metrics.conversationId, 'conv-12345678');
    assert.equal(metrics.summary.turnCount, 2);
    assert.equal(metrics.summary.modelCount, 2);
    assert.equal(metrics.summary.checkpointCount, 1);
    assert.equal(metrics.summary.contextUsed, 225000);
    assert.equal(metrics.summary.maxContext, 1048576);
    assert.equal(metrics.summary.compactionMaxContext, 256000);
    assert.equal(metrics.summary.compactionLimitSource, 'fallback');
    assert.equal(metrics.summary.compactionLimitFallbackReason, 'no_rpc');
    // The 225k turn runs on Claude Sonnet 4.6, which has no long-context tier, and was interrupted.
    assert.equal(metrics.summary.highTierTurnCount, 0);
    assert.equal(metrics.summary.priceTierThreshold, 0);
    assert.equal(metrics.summary.lastTurnInterrupted, true);
    assert.equal(metrics.summary.lastOutTokens, 600);

    const forced = await getConversationMetrics('conv-12345678', 'gemini_3_1_pro');
    assert.equal(forced.summary.priceTierThreshold, 200000);
    assert.equal(forced.summary.highTierTurnCount, 1);
    assert.equal(metrics.modelStats.length, 2);
  });

  it('does not show another conversation\'s transcript for an unknown conversation id', async () => {
    const metrics = await getConversationMetrics('../../outside', 'auto');
    assert.equal(metrics.conversationId, '../../outside');
    assert.equal(metrics.summary.turnCount, 0);
  });

  it('filters out approval stalls (<8 tok/s) and micro tool-call turns (<100 tokens) from transcript avgE2eTps while keeping final turn output tokens', async () => {
    const convDir = join(
      tmpRoot,
      'antigravity',
      'brain',
      'conv-tps-filter',
      '.system_generated',
      'logs'
    );
    mkdirSync(convDir, { recursive: true });
    const tPath = join(convDir, 'transcript.jsonl');
    const lines = [
      // Turn 1: substantive turn (600 tokens in 6s = 100 tok/s)
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-10-16T08:00:00Z',
        input_tokens: 10000,
        cache_read_tokens: 40000,
        output_tokens: 600,
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        created_at: '2026-10-16T08:00:06Z',
      }),
      // Turn 2: micro tool-call turn (50 tokens in 5s = 10 tok/s, dominated by TTFT)
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-10-16T08:00:10Z',
        input_tokens: 2000,
        cache_read_tokens: 48000,
        output_tokens: 50,
      }),
      JSON.stringify({
        step_index: 4,
        type: 'GENERIC',
        created_at: '2026-10-16T08:00:15Z',
      }),
      // Turn 3: tool call waiting 40s for human approval (120 tokens in 40s = 3 tok/s < 8 tok/s)
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-10-16T08:00:20Z',
        input_tokens: 2000,
        cache_read_tokens: 50000,
        output_tokens: 120,
      }),
      JSON.stringify({
        step_index: 6,
        type: 'GENERIC',
        created_at: '2026-10-16T08:01:00Z',
      }),
      // Turn 4: final text response with no trailing GENERIC step (1500 output tokens)
      JSON.stringify({
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-10-16T08:01:05Z',
        input_tokens: 3000,
        cache_read_tokens: 52000,
        output_tokens: 1500,
      }),
    ];
    writeFileSync(tPath, lines.join('\n') + '\n', 'utf-8');

    const metrics = await getConversationMetrics('conv-tps-filter', 'auto');
    assert.equal(metrics.turns.length, 4);
    // Turn 3 approval stall has e2eSec = 0 and e2eTps = 0
    assert.equal(metrics.turns[2].e2eSec, 0);
    assert.equal(metrics.turns[2].e2eTps, 0);
    // Session and per-model avgE2eTps use substantive Turn 1 (100 tok/s), ignoring micro Turn 2 (10 tok/s)
    assert.equal(metrics.summary.avgE2eTps, 100);
    assert.equal(metrics.modelStats[0].avgE2eTps, 100);
    // Final turn output tokens are preserved in summary.lastOutTokens
    assert.equal(metrics.summary.lastOutTokens, 1500);
    // Last measured and peak speed use substantive Turn 1 (100 tok/s), ignoring micro Turn 2 (10 tok/s)
    assert.equal(metrics.summary.lastE2eTps, 100);
    assert.equal(metrics.summary.peakE2eTps, 100);
  });

  it('drops a long turn that also waited for approval from transcript avgE2eTps and lastE2eTps', async () => {
    const convDir = join(
      tmpRoot,
      'antigravity',
      'brain',
      'conv-tps-long-wait',
      '.system_generated',
      'logs'
    );
    mkdirSync(convDir, { recursive: true });
    const planner = (step, at, out) =>
      JSON.stringify({
        step_index: step,
        type: 'PLANNER_RESPONSE',
        created_at: at,
        input_tokens: 2000,
        cache_read_tokens: 40000,
        output_tokens: out,
      });
    const generic = (step, at) => JSON.stringify({ step_index: step, type: 'GENERIC', created_at: at });
    const lines = [
      // 600 tokens in 6s = 100 tok/s
      planner(1, '2026-10-16T09:00:00Z', 600),
      generic(2, '2026-10-16T09:00:06Z'),
      // 800 tokens in 10s = 80 tok/s
      planner(3, '2026-10-16T09:00:10Z', 800),
      generic(4, '2026-10-16T09:00:20Z'),
      // 1500 tokens, then about 150s waiting for approval: 165s gap = 9.1 tok/s, above the 8 tok/s floor
      planner(5, '2026-10-16T09:00:25Z', 1500),
      generic(6, '2026-10-16T09:03:10Z'),
    ];
    writeFileSync(join(convDir, 'transcript.jsonl'), lines.join('\n') + '\n', 'utf-8');

    const metrics = await getConversationMetrics('conv-tps-long-wait', 'auto');
    assert.equal(metrics.turns[2].e2eSec, 165);
    assert.equal(metrics.turns[2].stalled, true);
    // Time-weighted over all three turns would be 2900 / 181 = 16 tok/s
    assert.equal(metrics.summary.avgE2eTps, 1400 / 16);
    assert.equal(metrics.modelStats[0].avgE2eTps, 1400 / 16);
    // Last measured speed falls back to Turn 2 (80 tok/s), ignoring stalled Turn 3 (9.1 tok/s)
    assert.equal(metrics.summary.lastE2eTps, 80);
  });

  it('keeps slower-model turns in session avgE2eTps when mixed with a much faster model', async () => {
    const convDir = join(
      tmpRoot,
      'antigravity',
      'brain',
      'conv-tps-multimodel',
      '.system_generated',
      'logs'
    );
    mkdirSync(convDir, { recursive: true });
    const switchModel = (step, from, to) =>
      JSON.stringify({
        step_index: step,
        type: 'USER_INPUT',
        content: `<USER_SETTINGS_CHANGE>\nThe user changed setting \`Model Selection\` from ${from} to ${to}.\n</USER_SETTINGS_CHANGE>`,
      });
    const planner = (step, at, out) =>
      JSON.stringify({
        step_index: step,
        type: 'PLANNER_RESPONSE',
        created_at: at,
        input_tokens: 5000,
        cache_read_tokens: 20000,
        output_tokens: out,
      });
    const generic = (step, at) => JSON.stringify({ step_index: step, type: 'GENERIC', created_at: at });

    const lines = [
      switchModel(0, 'None', 'Gemini 3.8 Flash'),
      // 5 Flash turns: 720 tokens in 4s = 180 tok/s each (3600 tok / 20s)
      planner(1, '2026-10-16T10:00:00Z', 720),
      generic(2, '2026-10-16T10:00:04Z'),
      planner(3, '2026-10-16T10:00:05Z', 720),
      generic(4, '2026-10-16T10:00:09Z'),
      planner(5, '2026-10-16T10:00:10Z', 720),
      generic(6, '2026-10-16T10:00:14Z'),
      planner(7, '2026-10-16T10:00:15Z', 720),
      generic(8, '2026-10-16T10:00:19Z'),
      planner(9, '2026-10-16T10:00:20Z', 720),
      generic(10, '2026-10-16T10:00:24Z'),
      switchModel(11, 'Gemini 3.8 Flash', 'Claude Opus 5.5 (Thinking)'),
      // 4 Opus turns: 450 tokens in 10s = 45 tok/s each (1800 tok / 40s)
      planner(12, '2026-10-16T10:01:00Z', 450),
      generic(13, '2026-10-16T10:01:10Z'),
      planner(14, '2026-10-16T10:01:15Z', 450),
      generic(15, '2026-10-16T10:01:25Z'),
      planner(16, '2026-10-16T10:01:30Z', 450),
      generic(17, '2026-10-16T10:01:40Z'),
      planner(18, '2026-10-16T10:01:45Z', 450),
      generic(19, '2026-10-16T10:01:55Z'),
    ];
    writeFileSync(join(convDir, 'transcript.jsonl'), lines.join('\n') + '\n', 'utf-8');

    const metrics = await getConversationMetrics('conv-tps-multimodel', 'auto');
    const byModel = new Map(metrics.modelStats.map((m) => [m.model, m]));
    assert.equal(byModel.get('Gemini 3.8 Flash').avgE2eTps, 180);
    assert.equal(byModel.get('Claude Opus 5.5 (Thinking)').avgE2eTps, 45);
    // Pooled across both models: (3600 + 1800) / (20 + 40) = 90 tok/s (not 180 tok/s)
    assert.equal(metrics.summary.avgE2eTps, 90);
  });

  it('filters approval stalls even when a majority of turns waited, and preserves >180s active turns', async () => {
    const convDir = join(
      tmpRoot,
      'antigravity',
      'brain',
      'conv-tps-majority-wait',
      '.system_generated',
      'logs'
    );
    mkdirSync(convDir, { recursive: true });
    const planner = (step, at, out) =>
      JSON.stringify({
        step_index: step,
        type: 'PLANNER_RESPONSE',
        created_at: at,
        input_tokens: 2000,
        cache_read_tokens: 40000,
        output_tokens: out,
      });
    const generic = (step, at) => JSON.stringify({ step_index: step, type: 'GENERIC', created_at: at });

    const lines = [
      // Turn 1: 600 tokens in 6s = 100 tok/s (auto-approved read)
      planner(1, '2026-10-16T11:00:00Z', 600),
      generic(2, '2026-10-16T11:00:06Z'),
      // Turn 2: 500 tokens in 40s = 12.5 tok/s (waited ~35s for approval)
      planner(3, '2026-10-16T11:00:10Z', 500),
      generic(4, '2026-10-16T11:00:50Z'),
      // Turn 3: 500 tokens in 50s = 10 tok/s (waited ~45s for approval)
      planner(5, '2026-10-16T11:01:00Z', 500),
      generic(6, '2026-10-16T11:01:50Z'),
      // Turn 4: long 200s reasoning turn at 80 tok/s (16,000 tokens, >180s)
      planner(7, '2026-10-16T11:02:00Z', 16000),
      generic(8, '2026-10-16T11:05:20Z'),
    ];
    writeFileSync(join(convDir, 'transcript.jsonl'), lines.join('\n') + '\n', 'utf-8');

    const metrics = await getConversationMetrics('conv-tps-majority-wait', 'auto');
    assert.equal(metrics.turns[3].e2eSec, 200);
    // Keeps Turn 1 (600 / 6s) and Turn 4 (16000 / 200s), dropping the two approval waits
    assert.equal(metrics.summary.avgE2eTps, 16600 / 206);
  });

  it('filters transcript-fallback turns in RPC mode and includes cacheWriteTokens in cache hit rate', async () => {
    const convDir = join(
      tmpRoot,
      'antigravity',
      'brain',
      'conv-rpc-fallback',
      '.system_generated',
      'logs'
    );
    mkdirSync(convDir, { recursive: true });
    const lines = [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-10-16T12:00:00Z',
        input_tokens: 10000,
        cache_read_tokens: 60000,
        output_tokens: 600,
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', created_at: '2026-10-16T12:00:06Z' }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-10-16T12:00:10Z',
        input_tokens: 10000,
        cache_read_tokens: 60000,
        output_tokens: 800,
      }),
      JSON.stringify({ step_index: 4, type: 'GENERIC', created_at: '2026-10-16T12:00:20Z' }),
      // Turn 3 waited ~150s for approval in transcript (1500 / 165s = 9.1 tok/s)
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-10-16T12:00:25Z',
        input_tokens: 10000,
        cache_read_tokens: 60000,
        output_tokens: 1500,
      }),
      JSON.stringify({ step_index: 6, type: 'GENERIC', created_at: '2026-10-16T12:03:10Z' }),
    ];
    writeFileSync(join(convDir, 'transcript.jsonl'), lines.join('\n') + '\n', 'utf-8');

    const lsServer = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                modelDisplayName: 'Claude Opus 5.5 (Thinking)',
                timeToFirstToken: '1.0s',
                streamingDuration: '5.0s',
                usage: {
                  inputTokens: 10000,
                  cacheReadTokens: 60000,
                  cacheWriteTokens: 30000,
                  outputTokens: 600,
                  thinkingOutputTokens: 200,
                  responseOutputTokens: 400,
                },
              },
            },
            {
              stepIndices: [3],
              chatModel: {
                modelDisplayName: 'Claude Opus 5.5 (Thinking)',
                timeToFirstToken: '2.0s',
                streamingDuration: '8.0s',
                usage: {
                  inputTokens: 10000,
                  cacheReadTokens: 60000,
                  cacheWriteTokens: 30000,
                  outputTokens: 800,
                  thinkingOutputTokens: 300,
                  responseOutputTokens: 500,
                },
              },
            },
            {
              // Missing RPC durations and usage -> falls back to transcript (165s approval wait)
              stepIndices: [5],
              chatModel: {
                modelDisplayName: 'Claude Opus 5.5 (Thinking)',
              },
            },
          ],
        })
      );
    });

    await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${lsServer.address().port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf';
    try {
      const metrics = await getConversationMetrics('conv-rpc-fallback', 'auto');
      assert.equal(metrics.rpcConnected, true);
      // Turn 1 & 2 each have 60k cached / (10k + 60k + 30k) = 60% cache hit rate
      assert.equal(metrics.turns[0].totalInput, 100000);
      assert.equal(metrics.turns[0].cacheHitRate, 60);
      // Session input: 30k uncached + 180k cached + 60k cacheWrite = 270k -> 180k / 270k = 66.67%
      assert.ok(Math.abs(metrics.summary.sessionCacheHitRate - (180000 / 270000) * 100) < 1e-9);
      // Turn 3's 165s transcript-fallback stall is filtered out; avgE2eTps uses Turns 1 & 2 (1400 / 16s)
      assert.equal(metrics.summary.avgE2eTps, 1400 / 16);
      // Visible TPS uses only RPC turns with token split: (400 + 500) / 16s
      assert.equal(metrics.summary.avgVisibleE2eTps, 900 / 16);
      // Net cache savings account for Claude's 1.25x cache write premium (cost + saved === noCacheTotalCost)
      assert.ok(
        Math.abs(
          metrics.summary.totalCostUsd +
            metrics.summary.savedByCacheUsd -
            metrics.summary.noCacheTotalCostUsd
        ) < 1e-9
      );
    } finally {
      delete process.env.ANTIGRAVITY_LS_ADDRESS;
      delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      await new Promise((r) => lsServer.close(r));
    }
  });

  it('preserves historical transcript turns when RPC only covers recent post-reload turns, and nets cache write costs', async () => {
    const convDir = join(
      tmpRoot,
      'antigravity',
      'brain',
      'conv-rpc-partial',
      '.system_generated',
      'logs'
    );
    mkdirSync(convDir, { recursive: true });
    const lines = [
      // Historical Turn 1 before reload: two model switches in a single USER_INPUT (None -> Pro -> Flash)
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content:
          '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 3.1 Pro (High).\n</USER_SETTINGS_CHANGE>\n' +
          '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Gemini 3.1 Pro (High) to Gemini 3.8 Flash.\n</USER_SETTINGS_CHANGE>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-10-16T13:00:00Z',
        input_tokens: 20000,
        cache_read_tokens: 0,
        output_tokens: 800,
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', created_at: '2026-10-16T13:00:05Z' }),
      // Historical Turn 2: 1s timestamp rounding spike (180 tok in 1s = 180 tok/s vs Turn 1's 160 tok/s)
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-10-16T13:00:10Z',
        input_tokens: 5000,
        cache_read_tokens: 18000,
        output_tokens: 180,
      }),
      JSON.stringify({ step_index: 4, type: 'GENERIC', created_at: '2026-10-16T13:00:11Z' }),
      // Post-reload Turn 3 & Turn 4 on Claude Opus 5.5
      JSON.stringify({
        step_index: 5,
        type: 'USER_INPUT',
        content:
          '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Gemini 3.8 Flash to Claude Opus 5.5 (Thinking).\n</USER_SETTINGS_CHANGE>',
      }),
      JSON.stringify({
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-10-16T13:05:00Z',
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 500,
      }),
      JSON.stringify({ step_index: 7, type: 'GENERIC', created_at: '2026-10-16T13:05:10Z' }),
      JSON.stringify({
        step_index: 8,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-10-16T13:05:15Z',
        input_tokens: 0,
        cache_read_tokens: 100000,
        output_tokens: 500,
      }),
    ];
    writeFileSync(join(convDir, 'transcript.jsonl'), lines.join('\n') + '\n', 'utf-8');

    // RPC only has post-reload steps 6 and 8:
    // Step 6 writes 100k cache ($5/M = $0.50 vs $0.40 uncached -> -$0.10 premium)
    // Step 8 reads 100k cache ($0.20/M = $0.02 vs $0.40 uncached -> +$0.38 gross, +$0.28 net)
    const lsServer = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          generatorMetadata: [
            {
              stepIndices: [6],
              chatModel: {
                modelDisplayName: 'Claude Opus 5.5 (Thinking)',
                timeToFirstToken: '1.0s',
                streamingDuration: '9.0s',
                usage: {
                  inputTokens: 0,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 100000,
                  outputTokens: 500,
                  thinkingOutputTokens: 200,
                  responseOutputTokens: 300,
                },
              },
            },
            {
              stepIndices: [8],
              chatModel: {
                modelDisplayName: 'Claude Opus 5.5 (Thinking)',
                timeToFirstToken: '0.8s',
                streamingDuration: '9.2s',
                usage: {
                  inputTokens: 0,
                  cacheReadTokens: 100000,
                  cacheWriteTokens: 0,
                  outputTokens: 500,
                  thinkingOutputTokens: 200,
                  responseOutputTokens: 300,
                },
              },
            },
          ],
        })
      );
    });

    await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${lsServer.address().port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf';
    try {
      const metrics = await getConversationMetrics('conv-rpc-partial', 'auto');
      // All 4 turns (2 historical transcript + 2 live RPC) are preserved in step order
      assert.equal(metrics.summary.turnCount, 4);
      assert.equal(metrics.turns[0].model, 'Gemini 3.8 Flash');
      assert.equal(metrics.turns[0].source, 'transcript');
      assert.equal(metrics.turns[2].model, 'Claude Opus 5.5 (Thinking)');
      assert.equal(metrics.turns[2].source, 'rpc');
      assert.equal(metrics.model, 'Claude Opus 5.5 (Thinking)');

      // 1-second quantization spike on Turn 2 (180 tok/s) is skipped in favor of >=2s Turn 1 (160 tok/s)
      assert.equal(metrics.summary.peakE2eTps, 160);

      // Opus net cache savings = ($0.40 + $0.40) - ($0.50 + $0.02) = $0.28 (not $0.38)
      const opusStats = metrics.modelStats.find((m) => m.model === 'Claude Opus 5.5 (Thinking)');
      assert.ok(Math.abs(opusStats.savedByCacheUsd - 0.28) < 1e-9);
    } finally {
      delete process.env.ANTIGRAVITY_LS_ADDRESS;
      delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      await new Promise((r) => lsServer.close(r));
    }
  });

  it('merges placeholder and display-only modelIds for Orchestrator (Neon) and prices Gemini 4 Neon without >200k tier', async () => {
    const convDir = join(
      tmpRoot,
      'antigravity',
      'brain',
      'conv-neon-placeholder',
      '.system_generated',
      'logs'
    );
    mkdirSync(convDir, { recursive: true });
    const lines = [
      // Historical transcript turn before reload: display-only modelId 'Orchestrator (Neon)'
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content:
          '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Orchestrator (Neon).\n</USER_SETTINGS_CHANGE>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-20T09:00:00Z',
        input_tokens: 10000,
        cache_read_tokens: 40000,
        output_tokens: 500,
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', created_at: '2026-11-20T09:00:05Z' }),
      // RPC turns: step 3 & 5 (Neon), step 4 (Hydrogen), step 6 (in-flight/empty Neon with MODEL_PLACEHOLDER_M537)
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-20T09:01:00Z',
        input_tokens: 50000,
        cache_read_tokens: 200000,
        output_tokens: 10000,
      }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T09:02:00Z' }),
      JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T09:03:00Z' }),
      JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T09:04:00Z' }),
    ];
    writeFileSync(join(convDir, 'transcript.jsonl'), lines.join('\n') + '\n', 'utf-8');

    const lsServer = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          generatorMetadata: [
            {
              stepIndices: [3],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M537',
                modelDisplayName: 'Orchestrator (Neon)',
                responseModel: 'gemini-pro-orchestrator-neon',
                timeToFirstToken: '0.8s',
                streamingDuration: '4.2s',
                usage: {
                  inputTokens: 50000,
                  cacheReadTokens: 200000,
                  outputTokens: 10000,
                },
              },
            },
            {
              stepIndices: [4],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M400',
                modelDisplayName: 'Gemini 4 Hydrogen (Orchestrator)',
                responseModel: 'gemini-flash-worker-agy',
                timeToFirstToken: '0.4s',
                streamingDuration: '2.6s',
                usage: {
                  inputTokens: 10000,
                  cacheReadTokens: 90000,
                  outputTokens: 600,
                },
              },
            },
            {
              stepIndices: [5],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M537',
                modelDisplayName: 'Orchestrator (Neon)',
                responseModel: 'gemini-pro-orchestrator-neon',
                timeToFirstToken: '0.6s',
                streamingDuration: '3.4s',
                usage: {
                  inputTokens: 10000,
                  cacheReadTokens: 90000,
                  outputTokens: 800,
                },
              },
            },
            {
              // Empty/in-flight turn with no responseModel or usage -> falls back to MODEL_PLACEHOLDER_M537
              stepIndices: [6],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M537',
                modelDisplayName: 'Orchestrator (Neon)',
              },
            },
          ],
        })
      );
    });

    await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${lsServer.address().port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf';
    try {
      const metrics = await getConversationMetrics('conv-neon-placeholder', 'auto');
      assert.equal(metrics.summary.turnCount, 5);
      assert.equal(metrics.summary.modelCount, 2);
      assert.equal(metrics.modelStats.length, 2);
      // 250k input turn on Neon must NOT trigger >200k tier
      assert.equal(metrics.summary.highTierTurnCount, 0);
      assert.equal(metrics.summary.priceTierThreshold, 0);
      assert.equal(metrics.summary.pricingProfileKey, 'gemini_4_neon');

      const neonStats = metrics.modelStats.find((m) => m.model === 'Orchestrator (Neon)');
      assert.ok(neonStats);
      assert.equal(neonStats.modelId, 'gemini-pro-orchestrator-neon');
      assert.equal(neonStats.pricingProfileKey, 'gemini_4_neon');
      // Historical step 1 + RPC steps 3, 5, 6 = 4 turns merged under gemini-pro-orchestrator-neon
      assert.equal(neonStats.turnCount, 4);
      assert.equal(neonStats.highTierTurnCount, 0);

      const hydrogenStats = metrics.modelStats.find(
        (m) => m.model === 'Gemini 4 Hydrogen (Orchestrator)'
      );
      assert.ok(hydrogenStats);
      assert.equal(hydrogenStats.modelId, 'gemini-flash-worker-agy');
      assert.equal(hydrogenStats.pricingProfileKey, 'gemini_4_hydrogen');
      assert.equal(hydrogenStats.turnCount, 1);
    } finally {
      delete process.env.ANTIGRAVITY_LS_ADDRESS;
      delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      await new Promise((r) => lsServer.close(r));
    }
  });

  it('keeps distinct concrete backend modelIds separate and prices placeholder-only turns by display name', async () => {
    const convDir = join(
      tmpRoot,
      'antigravity',
      'brain',
      'conv-modelid-edge',
      '.system_generated',
      'logs'
    );
    mkdirSync(convDir, { recursive: true });
    writeFileSync(
      join(convDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T09:10:00Z' }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T09:11:00Z' }),
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T09:12:00Z' }),
        JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T09:13:00Z' }),
      ].join('\n') + '\n',
      'utf-8'
    );

    const lsServer = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                modelDisplayName: 'Shared Display',
                responseModel: 'backend-route-a',
                usage: { inputTokens: 1000, cacheReadTokens: 0, outputTokens: 100 },
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                modelDisplayName: 'Shared Display',
                responseModel: 'backend-route-b',
                usage: { inputTokens: 1000, cacheReadTokens: 0, outputTokens: 100 },
              },
            },
            {
              stepIndices: [3],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M999',
                modelDisplayName: 'Shared Display',
              },
            },
            {
              // Only MODEL_PLACEHOLDER_M537 for this display name -> stays one group and prices via display name
              stepIndices: [4],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M537',
                modelDisplayName: 'Orchestrator (Neon)',
                usage: { inputTokens: 50000, cacheReadTokens: 200000, outputTokens: 10000 },
              },
            },
          ],
        })
      );
    });

    await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${lsServer.address().port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf';
    try {
      const metrics = await getConversationMetrics('conv-modelid-edge', 'auto');
      // backend-route-a, backend-route-b, MODEL_PLACEHOLDER_M999 (not guessed), plus Orchestrator (Neon)
      assert.equal(metrics.modelStats.length, 4);
      assert.ok(metrics.modelStats.some((m) => m.modelId === 'backend-route-a'));
      assert.ok(metrics.modelStats.some((m) => m.modelId === 'backend-route-b'));
      assert.ok(metrics.modelStats.some((m) => m.modelId === 'MODEL_PLACEHOLDER_M999'));
      const neonOnly = metrics.modelStats.find((m) => m.model === 'Orchestrator (Neon)');
      assert.ok(neonOnly);
      assert.equal(neonOnly.modelId, 'MODEL_PLACEHOLDER_M537');
      assert.equal(neonOnly.pricingProfileKey, 'gemini_4_neon');
      assert.ok(Math.abs(neonOnly.costUsd - 0.33) < 1e-9);
    } finally {
      delete process.env.ANTIGRAVITY_LS_ADDRESS;
      delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      await new Promise((r) => lsServer.close(r));
    }
  });

  it('collapses dual-route Orchestrator placeholders onto the matching backend route via placeholderId', async () => {
    const convDir = join(
      tmpRoot,
      'antigravity',
      'brain',
      'conv-orchestrator-dual-route',
      '.system_generated',
      'logs'
    );
    mkdirSync(convDir, { recursive: true });
    writeFileSync(
      join(convDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          content:
            '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Orchestrator (Carbon).\n</USER_SETTINGS_CHANGE>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-20T10:00:00Z',
          model: 'gemini-pro-orchestrator',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-20T10:01:00Z',
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-20T10:02:00Z',
        }),
        JSON.stringify({
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-20T10:03:00Z',
          model: 'gemini-pro-orchestrator',
        }),
      ].join('\n') + '\n',
      'utf-8'
    );

    const lsServer = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M667',
                modelDisplayName: 'Orchestrator (Carbon)',
                responseModel: 'gemini-pro-orchestrator',
                usage: { inputTokens: 10000, cacheReadTokens: 40000, outputTokens: 500 },
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M400',
                modelDisplayName: 'Orchestrator (Carbon)',
                responseModel: 'gemini-flash-worker-agy',
                usage: { inputTokens: 5000, cacheReadTokens: 20000, outputTokens: 300 },
              },
            },
            {
              // Empty/in-flight turn with no responseModel; same display name has 2 routes, so must match via M667
              stepIndices: [3],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M667',
                modelDisplayName: 'Orchestrator (Carbon)',
              },
            },
            {
              // RPC only reports placeholder, while matched transcript turn holds s.model = gemini-pro-orchestrator
              stepIndices: [4],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M667',
              },
            },
          ],
        })
      );
    });

    await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${lsServer.address().port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf-dual-route';
    try {
      const metrics = await getConversationMetrics('conv-orchestrator-dual-route', 'auto');
      assert.equal(metrics.summary.turnCount, 4);
      assert.equal(metrics.summary.modelCount, 2);
      assert.equal(metrics.modelStats.length, 2);
      const proStats = metrics.modelStats.find((m) => m.modelId === 'gemini-pro-orchestrator');
      const workerStats = metrics.modelStats.find((m) => m.modelId === 'gemini-flash-worker-agy');
      assert.ok(proStats);
      assert.ok(workerStats);
      assert.equal(proStats.model, 'Orchestrator (Carbon)');
      assert.equal(proStats.turnCount, 3);
      assert.equal(proStats.pricingProfileKey, 'gemini_4_argon');
      assert.equal(workerStats.model, 'Orchestrator (Carbon)');
      assert.equal(workerStats.turnCount, 1);
      assert.equal(workerStats.pricingProfileKey, 'gemini_4_argon');
    } finally {
      delete process.env.ANTIGRAVITY_LS_ADDRESS;
      delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      await new Promise((r) => lsServer.close(r));
    }
  });

  it('resolves placeholder display names lazily from LS model catalog and preserves activeModel on unresolvable placeholders', async () => {
    const createRpcTestConv = (id, transcriptLines) => {
      const dir = join(tmpRoot, 'antigravity', 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript.jsonl'), transcriptLines.join('\n') + '\n', 'utf-8');
    };

    // Case A: placeholder modelDisplayName + GetCommandModelConfigs resolution
    createRpcTestConv('conv-ls-catalog-cmd', [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T10:10:00Z' }),
    ]);
    const cmdServer = createServer((req, res) => {
      const url = req.url || '';
      if (url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            generatorMetadata: [
              {
                stepIndices: [1],
                chatModel: {
                  model: 'MODEL_PLACEHOLDER_M667',
                  modelDisplayName: 'MODEL_PLACEHOLDER_M667',
                  responseModel: 'gemini-4-hydrogen-tiered-high',
                  usage: { inputTokens: 10000, cacheReadTokens: 0, outputTokens: 1000 },
                },
              },
            ],
          })
        );
        return;
      }
      if (url.endsWith('/GetCommandModelConfigs')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            clientModelConfigs: [
              {
                label: 'Gemini 4 Hydrogen (High)',
                modelOrAlias: { model: 'MODEL_PLACEHOLDER_M667' },
              },
            ],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => cmdServer.listen(0, '127.0.0.1', r));
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${cmdServer.address().port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf-cmd';
    try {
      const mA = await getConversationMetrics('conv-ls-catalog-cmd', 'auto');
      assert.equal(mA.model, 'Gemini 4 Hydrogen (High)');
      assert.equal(mA.turns[0].model, 'Gemini 4 Hydrogen (High)');
      assert.equal(mA.turns[0].modelId, 'gemini-4-hydrogen-tiered-high');
      assert.equal(mA.turns[0].pricingProfileKey, 'gemini_4_hydrogen');
    } finally {
      delete process.env.ANTIGRAVITY_LS_ADDRESS;
      delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      await new Promise((r) => cmdServer.close(r));
    }

    // Case B: placeholder-only turn + fallback to GetUserStatus catalog
    createRpcTestConv('conv-ls-catalog-user-status', [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T10:15:00Z' }),
    ]);
    const userStatusServer = createServer((req, res) => {
      const url = req.url || '';
      if (url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            generatorMetadata: [
              {
                stepIndices: [1],
                chatModel: {
                  model: 'MODEL_PLACEHOLDER_M667',
                  usage: {
                    model: 'MODEL_PLACEHOLDER_M667',
                    inputTokens: 50000,
                    cacheReadTokens: 200000,
                    outputTokens: 10000,
                  },
                },
              },
            ],
          })
        );
        return;
      }
      if (url.endsWith('/GetUserStatus')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            userStatus: {
              cascadeModelConfigData: {
                clientModelConfigs: [
                  {
                    label: 'Gemini 4 Neon (High)',
                    modelOrAlias: { model: 'MODEL_PLACEHOLDER_M667' },
                  },
                ],
              },
            },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => userStatusServer.listen(0, '127.0.0.1', r));
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${userStatusServer.address().port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf-user-status';
    try {
      const mB = await getConversationMetrics('conv-ls-catalog-user-status', 'auto');
      assert.equal(mB.model, 'Gemini 4 Neon (High)');
      assert.equal(mB.modelStats[0].model, 'Gemini 4 Neon (High)');
      assert.equal(mB.modelStats[0].pricingProfileKey, 'gemini_4_neon');
      assert.ok(Math.abs(mB.modelStats[0].costUsd - 0.33) < 1e-9);
    } finally {
      delete process.env.ANTIGRAVITY_LS_ADDRESS;
      delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      await new Promise((r) => userStatusServer.close(r));
    }

    // Case C: unresolvable placeholder does not overwrite activeModel; worker responseModel still prices accurately
    createRpcTestConv('conv-unresolvable-placeholder', [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T10:20:00Z' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T10:21:00Z' }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T10:22:00Z' }),
    ]);
    const emptyCatalogServer = createServer((req, res) => {
      const url = req.url || '';
      if (url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            generatorMetadata: [
              {
                stepIndices: [1],
                chatModel: {
                  model: 'MODEL_PLACEHOLDER_M667',
                  modelDisplayName: 'MODEL_PLACEHOLDER_M667',
                  responseModel: 'gemini-flash-worker-agy',
                  usage: { inputTokens: 10000, cacheReadTokens: 0, outputTokens: 500 },
                },
              },
              {
                stepIndices: [2],
                chatModel: {
                  model: 'MODEL_PLACEHOLDER_M26',
                  modelDisplayName: 'Claude Opus 5.5 (Thinking)',
                  responseModel: 'claude-opus-5-5',
                  usage: { inputTokens: 10000, cacheReadTokens: 0, outputTokens: 500 },
                },
              },
              {
                stepIndices: [3],
                chatModel: {
                  model: 'MODEL_PLACEHOLDER_M998',
                },
              },
            ],
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ clientModelConfigs: [] }));
    });
    await new Promise((r) => emptyCatalogServer.listen(0, '127.0.0.1', r));
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${emptyCatalogServer.address().port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf-empty-catalog';
    try {
      const mC = await getConversationMetrics('conv-unresolvable-placeholder', 'auto');
      assert.equal(mC.turns[0].model, 'gemini-flash-worker-agy');
      assert.equal(mC.turns[0].pricingProfileKey, 'gemini_flash');
      assert.equal(mC.turns[2].model, 'MODEL_PLACEHOLDER_M998');
      assert.equal(mC.model, 'Claude Opus 5.5 (Thinking)');
      assert.equal(mC.turns[0]._placeholderModelId, undefined);
    } finally {
      delete process.env.ANTIGRAVITY_LS_ADDRESS;
      delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      await new Promise((r) => emptyCatalogServer.close(r));
    }
  });

  it('backfills transcript turns that only recorded a MODEL_PLACEHOLDER_* id from subsequent Model Selection fromModel', async () => {
    const convDir = join(
      tmpRoot,
      'antigravity',
      'brain',
      'conv-transcript-backfill-placeholder',
      '.system_generated',
      'logs'
    );
    mkdirSync(convDir, { recursive: true });
    const tPath = join(convDir, 'transcript.jsonl');
    writeFileSync(
      tPath,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-20T10:30:00Z',
          model: 'MODEL_PLACEHOLDER_M667',
          input_tokens: 10000,
          cache_read_tokens: 40000,
          output_tokens: 500,
        }),
        JSON.stringify({
          step_index: 2,
          type: 'USER_INPUT',
          content:
            '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Orchestrator (Carbon) to Claude Opus 5.5 (Thinking). No need to comment.\n</USER_SETTINGS_CHANGE>',
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-20T10:31:00Z',
          input_tokens: 5000,
          cache_read_tokens: 45000,
          output_tokens: 600,
        }),
      ].join('\n') + '\n',
      'utf-8'
    );

    const parsed = parseTranscriptMetrics(tPath);
    assert.equal(parsed.turns[0].model, 'Orchestrator (Carbon)');
    assert.equal(parsed.turns[1].model, 'Claude Opus 5.5 (Thinking)');

    const metrics = await getConversationMetrics('conv-transcript-backfill-placeholder', 'auto');
    assert.equal(metrics.turns[0].model, 'Orchestrator (Carbon)');
    assert.equal(metrics.turns[0].pricingProfileKey, 'gemini_4_argon');
    assert.equal(metrics.turns[1].model, 'Claude Opus 5.5 (Thinking)');
    assert.equal(metrics.turns[1].pricingProfileKey, 'claude_opus_5_5');

    // Also backfill earlier slug turns and when an earlier Model Selection had a placeholder
    const slugBackfillPath = join(convDir, 'transcript-slug-backfill.jsonl');
    writeFileSync(
      slugBackfillPath,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          content:
            '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to MODEL_PLACEHOLDER_M667.\n</USER_SETTINGS_CHANGE>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-20T10:32:00Z',
          model: 'gemini-pro-orchestrator',
          input_tokens: 10000,
          cache_read_tokens: 40000,
          output_tokens: 500,
        }),
        JSON.stringify({
          step_index: 2,
          type: 'USER_INPUT',
          content:
            '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Orchestrator (Carbon) to Claude Opus 5.5 (Thinking). No need to comment.\n</USER_SETTINGS_CHANGE>',
        }),
      ].join('\n') + '\n',
      'utf-8'
    );
    const parsedSlug = parseTranscriptMetrics(slugBackfillPath);
    assert.equal(parsedSlug.turns[0].model, 'Orchestrator (Carbon)');
  });

  it('tracks compaction limit source, inherits host RPC limits across same model/family turns, and clears internal fields', async () => {
    const metricsScript = fileURLToPath(new URL('../sidecars/context-monitor/metrics.mjs', import.meta.url));
    const createRpcTestConv = (id, transcriptLines) => {
      const dir = join(tmpRoot, 'antigravity', 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript.jsonl'), transcriptLines.join('\n') + '\n', 'utf-8');
    };

    const withLsServer = async (generatorMetadata, fn) => {
      const lsServer = createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ generatorMetadata }));
      });
      await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
      process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${lsServer.address().port}`;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf-compaction';
      try {
        return await fn();
      } finally {
        delete process.env.ANTIGRAVITY_LS_ADDRESS;
        delete process.env.ANTIGRAVITY_CSRF_TOKEN;
        await new Promise((r) => lsServer.close(r));
      }
    };

    // 1. Host returns 512k on Turn 1, omits on Turn 2, Turn 3 is unmatched transcript tail on same model
    createRpcTestConv('conv-comp-inherit-same-model', [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:00:00Z' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:01:00Z' }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T10:02:00Z',
        input_tokens: 10000,
        cache_read_tokens: 110000,
        output_tokens: 400,
      }),
    ]);
    await withLsServer(
      [
        {
          stepIndices: [1],
          chatModel: {
            modelDisplayName: 'Gemini 4 Neon (High)',
            chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000 } },
            usage: { inputTokens: 20000, cacheReadTokens: 80000, outputTokens: 500 },
          },
        },
        {
          stepIndices: [2],
          chatModel: {
            modelDisplayName: 'Gemini 4 Neon (High)',
            usage: { inputTokens: 10000, cacheReadTokens: 100000, outputTokens: 500 },
          },
        },
      ],
      async () => {
        const m = await getConversationMetrics('conv-comp-inherit-same-model', 'auto');
        assert.equal(m.summary.compactionMaxContext, 512000);
        assert.equal(m.summary.compactionLimitSource, 'rpc');
        assert.equal(m.summary.compactionLimitFallbackReason, '');
        assert.equal(m.turns[1].compactionMaxContext, 512000);
        assert.equal(m.turns[1].compactionLimitSource, 'rpc');
        assert.equal(m.turns[2].compactionMaxContext, 512000);
        assert.equal(m.turns[2].compactionLimitSource, 'rpc');
        for (const t of m.turns) {
          assert.equal('_hostCompactionMaxContext' in t, false);
        }
      }
    );

    // 2. In-flight RPC turn (contextUsed === 0) carries maxContextTokens: 512000 after transcript turn
    createRpcTestConv('conv-comp-inflight', [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content:
          '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Neon (High).\n</USER_SETTINGS_CHANGE>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T10:10:00Z',
        input_tokens: 20000,
        cache_read_tokens: 80000,
        output_tokens: 500,
      }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:11:00Z' }),
    ]);
    await withLsServer(
      [
        {
          stepIndices: [2],
          chatModel: {
            modelDisplayName: 'Gemini 4 Neon (High)',
            chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000 } },
          },
        },
      ],
      async () => {
        const m = await getConversationMetrics('conv-comp-inflight', 'auto');
        assert.equal(m.summary.contextUsed, 100000);
        assert.equal(m.summary.compactionMaxContext, 512000);
        assert.equal(m.summary.compactionLimitSource, 'rpc');
        assert.equal(m.summary.compactionLimitFallbackReason, '');
      }
    );

    // 3. Orchestrator planner (Neon, 512k) followed by worker (Hydrogen, no limit) inherits 512k within Gemini 4 family
    createRpcTestConv('conv-comp-family-inherit', [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:20:00Z' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:21:00Z' }),
    ]);
    await withLsServer(
      [
        {
          stepIndices: [1],
          chatModel: {
            modelDisplayName: 'Orchestrator (Neon)',
            responseModel: 'gemini-pro-orchestrator-neon',
            chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000 } },
            usage: { inputTokens: 10000, cacheReadTokens: 40000, outputTokens: 500 },
          },
        },
        {
          stepIndices: [2],
          chatModel: {
            modelDisplayName: 'Gemini 4 Hydrogen (Orchestrator)',
            responseModel: 'gemini-flash-worker-agy',
            usage: { inputTokens: 10000, cacheReadTokens: 50000, outputTokens: 300 },
          },
        },
      ],
      async () => {
        const m = await getConversationMetrics('conv-comp-family-inherit', 'auto');
        assert.equal(m.summary.compactionMaxContext, 512000);
        assert.equal(m.summary.compactionLimitSource, 'rpc');
        assert.equal(m.summary.compactionLimitFallbackReason, '');
      }
    );

    // 4. Cross-family switch (Gemini 4 Argon 512k -> Claude Sonnet 4.6 without limit) falls back to 256k
    createRpcTestConv('conv-comp-cross-family', [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:30:00Z' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:31:00Z' }),
    ]);
    await withLsServer(
      [
        {
          stepIndices: [1],
          chatModel: {
            modelDisplayName: 'Gemini 4 Argon (High)',
            chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000 } },
            usage: { inputTokens: 10000, cacheReadTokens: 40000, outputTokens: 500 },
          },
        },
        {
          stepIndices: [2],
          chatModel: {
            modelDisplayName: 'Claude Sonnet 4.6',
            usage: { inputTokens: 10000, cacheReadTokens: 60000, outputTokens: 400 },
          },
        },
      ],
      async () => {
        const m = await getConversationMetrics('conv-comp-cross-family', 'auto');
        assert.equal(m.summary.compactionMaxContext, 256000);
        assert.equal(m.summary.compactionLimitSource, 'fallback');
        assert.equal(m.summary.compactionLimitFallbackReason, 'missing_rpc_limit');
      }
    );

    // 5. Host lowers limit from 512k on Turn 1 to 256k on Turn 2 -> keeps explicit 256k from RPC and CLI has no '~'/'est.'
    createRpcTestConv('conv-comp-explicit-256k', [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:40:00Z' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:41:00Z' }),
    ]);
    await withLsServer(
      [
        {
          stepIndices: [1],
          chatModel: {
            modelDisplayName: 'Gemini 4 Neon (High)',
            chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000 } },
            usage: { inputTokens: 10000, cacheReadTokens: 40000, outputTokens: 500 },
          },
        },
        {
          stepIndices: [2],
          chatModel: {
            modelDisplayName: 'Gemini 4 Neon (High)',
            chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 256000 } },
            usage: { inputTokens: 10000, cacheReadTokens: 60000, outputTokens: 500 },
          },
        },
      ],
      async () => {
        const m = await getConversationMetrics('conv-comp-explicit-256k', 'auto');
        assert.equal(m.summary.compactionMaxContext, 256000);
        assert.equal(m.summary.compactionLimitSource, 'rpc');
        assert.equal(m.summary.compactionLimitFallbackReason, '');

        const { stdout: textOut } = await execFileAsync(
          process.execPath,
          [metricsScript, '--conversation', 'conv-comp-explicit-256k'],
          { encoding: 'utf-8' }
        );
        assert.match(textOut, /70\.0k \/ 256\.0k \([^)]+ of compaction limit;/);
        assert.doesNotMatch(textOut, /~256\.0k|est\. compaction limit/);
      }
    );

    // 6 & 7. RPC connected with no maxContextTokens reported + etag sensitivity to compaction limit/source
    createRpcTestConv('conv-comp-missing-and-etag', [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:50:00Z' }),
    ]);
    const etagMissing = await withLsServer(
      [
        {
          stepIndices: [1],
          chatModel: {
            modelDisplayName: 'Gemini 4 Neon (High)',
            usage: { inputTokens: 10000, cacheReadTokens: 40000, outputTokens: 500 },
          },
        },
      ],
      async () => {
        const m = await getConversationMetrics('conv-comp-missing-and-etag', 'auto');
        assert.equal(m.summary.compactionMaxContext, 256000);
        assert.equal(m.summary.compactionLimitSource, 'fallback');
        assert.equal(m.summary.compactionLimitFallbackReason, 'missing_rpc_limit');
        return m.etag;
      }
    );
    const etagRpc256 = await withLsServer(
      [
        {
          stepIndices: [1],
          chatModel: {
            modelDisplayName: 'Gemini 4 Neon (High)',
            chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 256000 } },
            usage: { inputTokens: 10000, cacheReadTokens: 40000, outputTokens: 500 },
          },
        },
      ],
      async () => {
        const m = await getConversationMetrics('conv-comp-missing-and-etag', 'auto');
        assert.equal(m.summary.compactionLimitSource, 'rpc');
        return m.etag;
      }
    );
    const etagRpc512 = await withLsServer(
      [
        {
          stepIndices: [1],
          chatModel: {
            modelDisplayName: 'Gemini 4 Neon (High)',
            chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000 } },
            usage: { inputTokens: 10000, cacheReadTokens: 40000, outputTokens: 500 },
          },
        },
      ],
      async () => {
        const m = await getConversationMetrics('conv-comp-missing-and-etag', 'auto');
        assert.equal(m.summary.compactionMaxContext, 512000);
        return m.etag;
      }
    );
    assert.notEqual(etagMissing, etagRpc256);
    assert.notEqual(etagRpc256, etagRpc512);

    // 8. Manual pricing override does NOT break cross-family compaction isolation
    await withLsServer(
      [
        {
          stepIndices: [1],
          chatModel: {
            modelDisplayName: 'Gemini 4 Argon (High)',
            chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000 } },
            usage: { inputTokens: 10000, cacheReadTokens: 40000, outputTokens: 500 },
          },
        },
        {
          stepIndices: [2],
          chatModel: {
            modelDisplayName: 'Claude Sonnet 4.6',
            usage: { inputTokens: 10000, cacheReadTokens: 60000, outputTokens: 400 },
          },
        },
      ],
      async () => {
        const m = await getConversationMetrics('conv-comp-cross-family', 'gemini_4_neon');
        assert.equal(m.summary.compactionMaxContext, 256000);
        assert.equal(m.summary.compactionLimitSource, 'fallback');
        assert.equal(m.summary.compactionLimitFallbackReason, 'missing_rpc_limit');
      }
    );

    // 9. Unknown placeholder model does NOT inherit gemini_3 compaction limit
    createRpcTestConv('conv-comp-placeholder-no-inherit', [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:55:00Z' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:56:00Z' }),
    ]);
    await withLsServer(
      [
        {
          stepIndices: [1],
          chatModel: {
            modelDisplayName: 'Gemini 3.8 Flash',
            chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000 } },
            usage: { inputTokens: 10000, cacheReadTokens: 40000, outputTokens: 500 },
          },
        },
        {
          stepIndices: [2],
          chatModel: {
            model: 'MODEL_PLACEHOLDER_M998',
            usage: { inputTokens: 10000, cacheReadTokens: 60000, outputTokens: 400 },
          },
        },
      ],
      async () => {
        const m = await getConversationMetrics('conv-comp-placeholder-no-inherit', 'auto');
        assert.equal(m.summary.compactionMaxContext, 256000);
        assert.equal(m.summary.compactionLimitSource, 'fallback');
        assert.equal(m.summary.compactionLimitFallbackReason, 'missing_rpc_limit');
      }
    );

    // 10. Newer in-flight RPC turn (contextUsed === 0) overrides prior host limit on same model
    createRpcTestConv('conv-comp-inflight-override', [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T11:00:00Z' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T11:01:00Z' }),
    ]);
    await withLsServer(
      [
        {
          stepIndices: [1],
          chatModel: {
            modelDisplayName: 'Gemini 4 Neon (High)',
            chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000 } },
            usage: { inputTokens: 20000, cacheReadTokens: 80000, outputTokens: 500 },
          },
        },
        {
          stepIndices: [2],
          chatModel: {
            modelDisplayName: 'Gemini 4 Neon (High)',
            chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 256000 } },
          },
        },
      ],
      async () => {
        const m = await getConversationMetrics('conv-comp-inflight-override', 'auto');
        assert.equal(m.summary.contextUsed, 100000);
        assert.equal(m.summary.compactionMaxContext, 256000);
        assert.equal(m.summary.compactionLimitSource, 'rpc');
        assert.equal(m.summary.compactionLimitFallbackReason, '');
      }
    );

    // 11. Placeholder-only turn merges with slug-only turn when catalog is empty
    createRpcTestConv('conv-placeholder-slug-merge', [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T11:05:00Z' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T11:06:00Z' }),
    ]);
    await withLsServer(
      [
        {
          stepIndices: [1],
          chatModel: {
            model: 'MODEL_PLACEHOLDER_M667',
            responseModel: 'gemini-flash-worker-agy',
            usage: { inputTokens: 10000, cacheReadTokens: 20000, outputTokens: 300 },
          },
        },
        {
          stepIndices: [2],
          chatModel: {
            model: 'MODEL_PLACEHOLDER_M667',
            usage: { inputTokens: 10000, cacheReadTokens: 30000, outputTokens: 400 },
          },
        },
      ],
      async () => {
        const m = await getConversationMetrics('conv-placeholder-slug-merge', 'auto');
        assert.equal(m.modelStats.length, 1);
        assert.equal(m.modelStats[0].model, 'gemini-flash-worker-agy');
        assert.equal(m.modelStats[0].modelId, 'gemini-flash-worker-agy');
        assert.equal(m.modelStats[0].turnCount, 2);
      }
    );
  });

  it('parses AGY_CLI_AUTO_COMPACT_OVERRIDE tokens, K/M shorthand, and percentages and applies rpc > override > fallback precedence', async () => {
    assert.equal(parseAutoCompactOverride('700000'), 700000);
    assert.equal(parseAutoCompactOverride('1'), 1);
    assert.equal(parseAutoCompactOverride('800K'), 800000);
    assert.equal(parseAutoCompactOverride('800k'), 800000);
    assert.equal(parseAutoCompactOverride('0.5M'), 500000);
    assert.equal(parseAutoCompactOverride('0.29m'), 290000);
    assert.equal(parseAutoCompactOverride('1.5k'), 1500);
    assert.equal(parseAutoCompactOverride('80%'), Math.trunc(1048576 * 0.8));
    assert.equal(parseAutoCompactOverride('50%', 500000), 250000);
    assert.equal(parseAutoCompactOverride('29%', 1000000), 290000);
    // Clamping to [1, maxContext]
    assert.equal(parseAutoCompactOverride('2000000'), 1048576);
    assert.equal(parseAutoCompactOverride('2M'), 1048576);
    assert.equal(parseAutoCompactOverride('150%'), 1048576);
    assert.equal(parseAutoCompactOverride('300000', 200000), 200000);
    // Empty, invalid, or non-positive values return 0
    for (const bad of ['', '   ', null, undefined, false, '0', '-500', '0K', '0%', '-10%', 'abc', '800G']) {
      assert.equal(parseAutoCompactOverride(bad), 0, String(bad));
    }
    assert.equal(parseAutoCompactOverride('0.00001%', 1000), 0);

    // resolveCompactionLimit precedence: rpc > override > fallback
    const rpcTurn = { model: 'Gemini 4 Neon (High)', modelId: 'gemini-pro-orchestrator-neon', _hostCompactionMaxContext: 512000 };
    const noLimitSameFamily = { model: 'Gemini 4 Hydrogen (Orchestrator)', modelId: 'gemini-flash-worker-agy', _hostCompactionMaxContext: 0 };
    const noLimitCrossFamily = { model: 'Claude Sonnet 4.6', modelId: 'claude-sonnet-4-6', _hostCompactionMaxContext: 0 };

    assert.deepEqual(
      resolveCompactionLimit([rpcTurn, noLimitSameFamily], noLimitSameFamily, true, 700000),
      { limit: 512000, source: 'rpc', fallbackReason: '' }
    );
    assert.deepEqual(
      resolveCompactionLimit([rpcTurn, noLimitCrossFamily], noLimitCrossFamily, true, 700000),
      { limit: 700000, source: 'override', fallbackReason: '' }
    );
    assert.deepEqual(
      resolveCompactionLimit([noLimitCrossFamily], noLimitCrossFamily, false, 700000),
      { limit: 700000, source: 'override', fallbackReason: '' }
    );
    assert.deepEqual(
      resolveCompactionLimit([noLimitCrossFamily], noLimitCrossFamily, true, 0),
      { limit: 256000, source: 'fallback', fallbackReason: 'missing_rpc_limit' }
    );
    assert.deepEqual(
      resolveCompactionLimit([], null, false, 700000),
      { limit: 700000, source: 'override', fallbackReason: '' }
    );

    // End-to-end with AGY_CLI_AUTO_COMPACT_OVERRIDE & options.autoCompactOverride
    const convDir = join(tmpRoot, 'antigravity', 'brain', 'conv-compact-override', '.system_generated', 'logs');
    mkdirSync(convDir, { recursive: true });
    writeFileSync(
      join(convDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-01T10:00:00Z',
          input_tokens: 20000,
          cache_read_tokens: 50000,
          output_tokens: 400,
        }),
      ].join('\n') + '\n',
      'utf-8'
    );

    const prevOverride = process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
    const prevLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    const lsServer = createServer((req, res) => {
      if (req.url?.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            generatorMetadata: [
              {
                stepIndices: [1],
                chatModel: {
                  modelDisplayName: 'Gemini 4 Neon (High)',
                  chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000 } },
                  usage: { inputTokens: 20000, cacheReadTokens: 50000, outputTokens: 400 },
                },
              },
            ],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));

    try {
      process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '700K';
      delete process.env.ANTIGRAVITY_LS_ADDRESS;
      delete process.env.ANTIGRAVITY_CSRF_TOKEN;

      const fromEnv = await getConversationMetrics('conv-compact-override', 'auto');
      assert.equal(fromEnv.summary.compactionMaxContext, 700000);
      assert.equal(fromEnv.summary.compactionLimitSource, 'override');
      assert.equal(fromEnv.summary.compactionLimitFallbackReason, '');
      assert.equal(fromEnv.turns[0].compactionMaxContext, 700000);
      assert.equal(fromEnv.turns[0].compactionLimitSource, 'override');

      const summaryText = formatMetricsSummaryText(fromEnv);
      assert.match(summaryText, /70\.0k \/ 700\.0k \(10\.0% of compaction override;/);
      assert.doesNotMatch(summaryText, /~700\.0k|est\. compaction limit/);

      // options.autoCompactOverride overrides env (including disabling via '')
      const fromOption = await getConversationMetrics('conv-compact-override', 'auto', {
        autoCompactOverride: '800K',
      });
      assert.equal(fromOption.summary.compactionMaxContext, 800000);
      assert.equal(fromOption.summary.compactionLimitSource, 'override');
      assert.notEqual(fromOption.etag, fromEnv.etag);

      const disabledOption = await getConversationMetrics('conv-compact-override', 'auto', {
        autoCompactOverride: '',
      });
      assert.equal(disabledOption.summary.compactionMaxContext, 256000);
      assert.equal(disabledOption.summary.compactionLimitSource, 'fallback');

      // RPC limit beats AGY_CLI_AUTO_COMPACT_OVERRIDE
      process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${lsServer.address().port}`;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf-override-rpc';
      const rpcWins = await getConversationMetrics('conv-compact-override', 'auto');
      assert.equal(rpcWins.summary.compactionMaxContext, 512000);
      assert.equal(rpcWins.summary.compactionLimitSource, 'rpc');
      assert.equal(rpcWins.turns[0].compactionLimitSource, 'rpc');
    } finally {
      if (prevOverride === undefined) delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
      else process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = prevOverride;
      if (prevLsAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
      else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddr;
      if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
      await new Promise((r) => lsServer.close(r));
    }
  });

  it('calls ConversationService RPCs cleanly, enriches recentConversations, tracks runState/title, and rolls up subagent costs', async () => {
    const createConv = (id, lines) => {
      const dir = join(tmpRoot, 'antigravity', 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript.jsonl'), lines.join('\n') + '\n', 'utf-8');
    };

    createConv('conv-parent-main', [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nFallback prompt title\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T11:00:00Z',
        model: 'Claude Sonnet 4.6',
        input_tokens: 10000,
        cache_read_tokens: 90000,
        output_tokens: 500,
      }),
    ]);

    createConv('conv-child-1', [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nInvestigate parser\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T11:01:00Z',
        model: 'Gemini 3.8 Flash',
        input_tokens: 100000,
        cache_read_tokens: 900000,
        output_tokens: 10000,
      }),
    ]);

    createConv('conv-child-2', [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T11:02:00Z',
        model: 'Gemini 4 Neon (High)',
        input_tokens: 50000,
        cache_read_tokens: 200000,
        output_tokens: 10000,
      }),
    ]);

    let mode = 'normal';
    const seenHeaders = [];
    const lsServer = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let reqBody = {};
      try {
        reqBody = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      } catch {
        reqBody = {};
      }
      const url = req.url || '';

      if (url.startsWith('/product.v1.ConversationService/')) {
        seenHeaders.push({
          url,
          connectVer: req.headers['connect-protocol-version'],
          csrf: req.headers['x-antigravity-csrf-token'],
        });
      }

      if (url.endsWith('/non200')) {
        res.writeHead(500);
        res.end('fail');
        return;
      }
      if (url.endsWith('/badjson')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{not json');
        return;
      }
      if (url.endsWith('/slow')) {
        await new Promise((r) => setTimeout(r, 200));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }

      if (url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            generatorMetadata: [
              {
                stepIndices: [1],
                chatModel: {
                  modelDisplayName: 'Claude Sonnet 4.6',
                  usage: { inputTokens: 10000, cacheReadTokens: 90000, outputTokens: 500 },
                },
              },
            ],
          })
        );
        return;
      }

      if (url.endsWith('/GetConversation')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (reqBody.conversationId === 'conv-child-1') {
          res.end(
            JSON.stringify({
              conversationId: 'conv-child-1',
              annotations: { title: 'Child 1' },
              state: { runState: 'RUN_STATE_RUNNING' },
              metadata: { parentConversationId: 'conv-parent-main' },
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            conversationId: reqBody.conversationId,
            annotations: { title: mode === 'updated' ? 'Updated Parent Title' : 'Main Conversation' },
            state: { runState: mode === 'updated' ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING', summary: 'Summary Fallback' },
            metadata: {},
          })
        );
        return;
      }

      if (url.endsWith('/ListConversations')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (reqBody.parentConversationId === 'conv-parent-main') {
          if (mode === 'nochildren') {
            res.end(JSON.stringify({ conversations: [] }));
            return;
          }
          res.end(
            JSON.stringify({
              conversations: [
                {
                  conversationId: 'conv-child-1',
                  annotations: { title: 'Parser Worker' },
                  state: { runState: mode === 'updated' ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING' },
                  metadata: { parentConversationId: 'conv-parent-main' },
                },
                {
                  conversationId: 'conv-child-2',
                  state: { summary: 'Neon Reviewer', runState: 'RUN_STATE_IDLE' },
                  metadata: { parentConversationId: 'conv-parent-main' },
                },
                {
                  conversationId: 'conv-child-no-transcript',
                  annotations: { title: 'Starting Worker' },
                  state: { runState: 'RUN_STATE_RUNNING' },
                  metadata: { parentConversationId: 'conv-parent-main' },
                },
              ],
            })
          );
          return;
        }
        if (reqBody.parentConversationId === 'conv-child-1') {
          res.end(
            JSON.stringify({
              conversations: [{ conversationId: 'conv-grandchild', state: { runState: 'RUN_STATE_IDLE' } }],
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            conversations: [
              {
                conversationId: 'conv-parent-main',
                annotations: { title: 'Main Conversation' },
                state: { runState: 'RUN_STATE_RUNNING' },
                updateTime: '2026-12-07T10:00:00Z',
              },
              {
                conversationId: 'conv-rpc-only-newest',
                annotations: { title: 'RPC Only Latest' },
                state: { runState: 'RUN_STATE_IDLE' },
                updateTime: '2099-01-01T00:00:00Z',
              },
              {
                conversationId: 'conv-child-1',
                state: {},
              },
            ],
          })
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ clientModelConfigs: [] }));
    });

    const prevLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));

    try {
      // Missing env -> null
      delete process.env.ANTIGRAVITY_LS_ADDRESS;
      delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      assert.equal(await callConversationRpc('GetConversation', { conversationId: 'x' }), null);

      // Non-loopback -> null
      process.env.ANTIGRAVITY_LS_ADDRESS = 'evil.example:9999';
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf-conv';
      assert.equal(await callConversationRpc('GetConversation', { conversationId: 'x' }), null);

      // Point to mock server
      process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${lsServer.address().port}`;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf-conv';

      assert.equal(await callConversationRpc('non200', {}), null);
      assert.equal(await callConversationRpc('badjson', {}), null);
      assert.equal(await callConversationRpc('slow', {}, 40), null);

      const m = await getConversationMetrics('conv-parent-main', 'auto');
      // Verify Connect-RPC headers were sent properly
      assert.ok(seenHeaders.length > 0);
      for (const h of seenHeaders) {
        assert.equal(h.connectVer, '1');
        assert.equal(h.csrf, 'test-csrf-conv');
      }

      // Title & runState from GetConversation
      assert.equal(m.title, 'Main Conversation');
      assert.equal(m.runState, 'RUN_STATE_RUNNING');

      // recentConversations enrichment + RPC-only sorted by updateTime
      assert.equal(m.recentConversations[0].conversationId, 'conv-rpc-only-newest');
      assert.equal(m.recentConversations[0].title, 'RPC Only Latest');
      assert.equal(m.recentConversations[0].runState, 'RUN_STATE_IDLE');
      const mainRecent = m.recentConversations.find((r) => r.conversationId === 'conv-parent-main');
      assert.equal(mainRecent.title, 'Main Conversation');
      assert.equal(mainRecent.runState, 'RUN_STATE_RUNNING');
      const child1Recent = m.recentConversations.find((r) => r.conversationId === 'conv-child-1');
      assert.equal('title' in child1Recent, false);
      assert.equal('runState' in child1Recent, false);

      // Subagents rollup:
      // child-1: Gemini 3.8 Flash (date >= 2027-01-01? 2026-12-01 < 2027-01-01 -> $0.75 / $0.075 / $3.75):
      //   0.1M * 0.75 + 0.9M * 0.075 + 0.01M * 3.75 = 0.075 + 0.0675 + 0.0375 = $0.18
      //   noCache: 1.0M * 0.75 + 0.0375 = $0.7875 -> saved = $0.6075
      // child-2: Gemini 4 Neon ($3 / $0.15 / $15):
      //   0.05M * 3 + 0.2M * 0.15 + 0.01M * 15 = 0.15 + 0.03 + 0.15 = $0.33
      //   noCache: 0.25M * 3 + 0.15 = $0.90 -> saved = $0.57
      assert.ok(m.subagents);
      assert.equal(m.subagents.count, 3);
      assert.equal(m.subagents.runningCount, 2);
      assert.equal(m.subagents.totalTokens, 1010000 + 260000);
      assert.ok(Math.abs(m.subagents.totalCostUsd - 0.51) < 1e-9);
      assert.ok(Math.abs(m.subagents.savedByCacheUsd - 1.1775) < 1e-9);
      assert.equal(m.subagents.items[0].title, 'Parser Worker');
      assert.equal(m.subagents.items[0].model, 'Gemini 3.8 Flash');
      assert.equal(m.subagents.items[1].title, 'Neon Reviewer');
      assert.equal(m.subagents.items[2].turnCount, 0);

      // Parent summary totals remain unaltered by subagents
      // Claude Sonnet 4.6: 0.01M*3 + 0.09M*0.3 + 0.0005M*15 = 0.03 + 0.027 + 0.0075 = 0.0645
      assert.ok(Math.abs(m.summary.totalCostUsd - 0.0645) < 1e-9);
      assert.equal(m.summary.contextUsed, 100000);

      // ETag updates when title/runState/subagent runState change
      mode = 'updated';
      const mUpdated = await getConversationMetrics('conv-parent-main', 'auto');
      assert.equal(mUpdated.title, 'Updated Parent Title');
      assert.equal(mUpdated.runState, 'RUN_STATE_IDLE');
      assert.equal(mUpdated.subagents.runningCount, 1);
      assert.notEqual(mUpdated.etag, m.etag);

      // No children -> subagents === null; includeSubagents: false -> null; child with parentConversationId -> null
      mode = 'nochildren';
      const mNoChildren = await getConversationMetrics('conv-parent-main', 'auto');
      assert.equal(mNoChildren.subagents, null);

      mode = 'normal';
      const mDisabledSub = await getConversationMetrics('conv-parent-main', 'auto', {
        includeSubagents: false,
      });
      assert.equal(mDisabledSub.subagents, null);

      const mAsChild = await getConversationMetrics('conv-child-1', 'auto');
      assert.equal(mAsChild.subagents, null);
    } finally {
      if (prevLsAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
      else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddr;
      if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
      await new Promise((r) => lsServer.close(r));
    }
  });

  it('extracts cfg.modelId labels and quotaInfo from GetUserStatus, caches catalog, and keeps GetCommandModelConfigs fallback', async () => {
    const samplePayload = {
      userStatus: {
        cascadeModelConfigData: {
          clientModelConfigs: [
            {
              label: 'Gemini 4 Neon (High)',
              modelId: 'gemini-pro-orchestrator-neon',
              modelOrAlias: { model: 'MODEL_PLACEHOLDER_M537', alias: 'neon-high' },
              quotaInfo: { remainingFraction: 0.94, resetTime: '2026-12-07T18:00:00Z' },
            },
            {
              label: 'Exhausted Model',
              modelId: 'exhausted-id',
              quotaInfo: { remainingFraction: 0, resetTime: '2026-12-07T19:00:00Z' },
            },
            {
              label: 'Invalid Null Quota',
              modelId: 'null-quota-id',
              quotaInfo: { remainingFraction: null, resetTime: '2026-12-07T19:00:00Z' },
            },
          ],
        },
      },
    };
    const labelsMap = extractModelLabelsFromPayload(samplePayload);
    assert.equal(labelsMap.get('gemini-pro-orchestrator-neon'), 'Gemini 4 Neon (High)');
    assert.equal(labelsMap.get('MODEL_PLACEHOLDER_M537'), 'Gemini 4 Neon (High)');
    assert.equal(labelsMap.get('neon-high'), 'Gemini 4 Neon (High)');

    const quotasMap = extractModelQuotasFromPayload(samplePayload);
    assert.deepEqual(quotasMap.get('gemini-pro-orchestrator-neon'), {
      remainingFraction: 0.94,
      resetTime: '2026-12-07T18:00:00Z',
    });
    assert.deepEqual(quotasMap.get('Gemini 4 Neon (High)'), {
      remainingFraction: 0.94,
      resetTime: '2026-12-07T18:00:00Z',
    });
    assert.deepEqual(quotasMap.get('exhausted-id'), {
      remainingFraction: 0,
      resetTime: '2026-12-07T19:00:00Z',
    });
    assert.equal(quotasMap.has('null-quota-id'), false);

    const convDir = join(tmpRoot, 'antigravity', 'brain', 'conv-quota-status', '.system_generated', 'logs');
    mkdirSync(convDir, { recursive: true });
    writeFileSync(
      join(convDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-01T12:00:00Z',
          input_tokens: 10000,
          cache_read_tokens: 40000,
          output_tokens: 500,
        }),
      ].join('\n') + '\n',
      'utf-8'
    );

    let userStatusCalls = 0;
    let cmdConfigCalls = 0;
    let quotaVal = 0.88;
    let dropUserStatusLabels = false;
    const lsServer = createServer((req, res) => {
      const url = req.url || '';
      if (url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            generatorMetadata: [
              {
                stepIndices: [1],
                chatModel: {
                  model: 'MODEL_PLACEHOLDER_M537',
                  responseModel: 'gemini-pro-orchestrator-neon',
                  usage: { inputTokens: 10000, cacheReadTokens: 40000, outputTokens: 500 },
                },
              },
            ],
          })
        );
        return;
      }
      if (url.endsWith('/GetUserStatus')) {
        userStatusCalls++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            userStatus: {
              cascadeModelConfigData: {
                clientModelConfigs: [
                  {
                    ...(dropUserStatusLabels ? {} : { label: 'Gemini 4 Neon (High)' }),
                    modelId: 'gemini-pro-orchestrator-neon',
                    quotaInfo: { remainingFraction: quotaVal, resetTime: '2026-12-07T20:00:00Z' },
                  },
                ],
              },
            },
          })
        );
        return;
      }
      if (url.endsWith('/GetCommandModelConfigs')) {
        cmdConfigCalls++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            clientModelConfigs: [
              {
                label: 'Gemini 4 Neon (Command Fallback)',
                modelId: 'gemini-pro-orchestrator-neon',
              },
            ],
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });

    const prevLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
    try {
      process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${lsServer.address().port}`;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf-quota-1';

      const m1 = await getConversationMetrics('conv-quota-status', 'auto');
      assert.equal(m1.model, 'Gemini 4 Neon (High)');
      assert.deepEqual(m1.quota, { remainingFraction: 0.88, resetTime: '2026-12-07T20:00:00Z' });
      assert.equal(userStatusCalls, 1);
      assert.equal(cmdConfigCalls, 0);

      // Second call hits 60s catalog cache (even if server quota changes, cache is reused without RPC)
      quotaVal = 0.25;
      const m2 = await getConversationMetrics('conv-quota-status', 'auto');
      assert.equal(userStatusCalls, 1);
      assert.equal(m2.quota.remainingFraction, 0.88);

      // Different CSRF token busts cache key, refreshes quota & changes etag; also test GetCommandModelConfigs fallback when UserStatus has no labels
      dropUserStatusLabels = true;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf-quota-2';
      const m3 = await getConversationMetrics('conv-quota-status', 'auto');
      assert.equal(userStatusCalls, 2);
      assert.equal(cmdConfigCalls, 1);
      assert.equal(m3.model, 'Gemini 4 Neon (Command Fallback)');
      assert.equal(m3.quota.remainingFraction, 0.25);
      assert.notEqual(m3.etag, m1.etag);
    } finally {
      if (prevLsAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
      else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddr;
      if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
      await new Promise((r) => lsServer.close(r));
    }
  });

  it('caches local transcript discovery when discoveryCacheTtlMs > 0 while always refreshing the active conversation transcript', async () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), 'agy-disc-cache-'));
    const prevRoot = process.env.AGY_GEMINI_ROOT;
    try {
      process.env.AGY_GEMINI_ROOT = cacheRoot;
      const convADir = join(cacheRoot, 'antigravity', 'brain', 'conv-disc-a', '.system_generated', 'logs');
      mkdirSync(convADir, { recursive: true });
      const pathA = join(convADir, 'transcript.jsonl');
      const turn1 = JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T13:00:00Z',
        input_tokens: 10000,
        cache_read_tokens: 20000,
        output_tokens: 200,
      });
      writeFileSync(pathA, turn1 + '\n', 'utf-8');

      const first = await getConversationMetrics('conv-disc-a', 'auto', {
        discoveryCacheTtlMs: 5000,
      });
      assert.equal(first.summary.turnCount, 1);
      assert.equal(first.recentConversations.length, 1);

      // Write a new sibling conversation B AND update active conversation A on disk
      const convBDir = join(cacheRoot, 'antigravity', 'brain', 'conv-disc-b', '.system_generated', 'logs');
      mkdirSync(convBDir, { recursive: true });
      writeFileSync(join(convBDir, 'transcript.jsonl'), turn1 + '\n', 'utf-8');

      const turn2 = JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T13:01:00Z',
        input_tokens: 12000,
        cache_read_tokens: 30000,
        output_tokens: 300,
      });
      writeFileSync(pathA, `${turn1}\n${turn2}\n`, 'utf-8');

      // Discovery list remains cached (still 1 recent), while active conv-disc-a refreshes immediately via statSync
      const second = await getConversationMetrics('conv-disc-a', 'auto', {
        discoveryCacheTtlMs: 5000,
      });
      assert.equal(second.recentConversations.length, 1);
      assert.equal(second.summary.turnCount, 2);
      assert.equal(second.summary.contextUsed, 42000);
      assert.notEqual(second.etag, first.etag);

      // Direct lookup for conv-disc-b still succeeds via findTranscriptById fallback even while discovery is cached
      const directB = await getConversationMetrics('conv-disc-b', 'auto', {
        discoveryCacheTtlMs: 5000,
      });
      assert.equal(directB.summary.turnCount, 1);

      // With default discoveryCacheTtlMs (0), sibling conv-disc-b is discovered immediately
      const uncached = await getConversationMetrics('conv-disc-a', 'auto');
      assert.equal(uncached.recentConversations.length, 2);
    } finally {
      if (prevRoot === undefined) delete process.env.AGY_GEMINI_ROOT;
      else process.env.AGY_GEMINI_ROOT = prevRoot;
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  it('caches and coalesces LS/ConversationService RPCs when TTLs are set and invalidates metadata on transcript change', async () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), 'agy-rpc-cache-'));
    const prevRoot = process.env.AGY_GEMINI_ROOT;
    const prevLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;

    const counts = {
      meta: 0,
      conv: 0,
      listRecent: 0,
      listChildren: 0,
    };

    const lsServer = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let reqBody = {};
      try {
        reqBody = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      } catch {
        reqBody = {};
      }
      const url = req.url || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });

      if (url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        counts.meta++;
        await new Promise((r) => setTimeout(r, 20));
        res.end(
          JSON.stringify({
            generatorMetadata: [
              {
                stepIndices: [1],
                chatModel: {
                  modelDisplayName: 'Gemini 4 Neon (High)',
                  usage: { inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 100 },
                },
              },
            ],
          })
        );
        return;
      }

      if (url.endsWith('/GetConversation')) {
        counts.conv++;
        await new Promise((r) => setTimeout(r, 20));
        res.end(
          JSON.stringify({
            conversationId: reqBody.conversationId,
            annotations: { title: 'Cached Session' },
            state: { runState: 'RUN_STATE_IDLE' },
            metadata: {},
          })
        );
        return;
      }

      if (url.endsWith('/ListConversations')) {
        await new Promise((r) => setTimeout(r, 20));
        if (reqBody.parentConversationId) {
          counts.listChildren++;
        } else {
          counts.listRecent++;
        }
        res.end(JSON.stringify({ conversations: [] }));
        return;
      }

      res.end(JSON.stringify({ clientModelConfigs: [] }));
    });

    await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));

    try {
      process.env.AGY_GEMINI_ROOT = cacheRoot;
      process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${lsServer.address().port}`;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf-rpc-cache';

      const convDir = join(cacheRoot, 'antigravity', 'brain', 'conv-rpc-cache', '.system_generated', 'logs');
      mkdirSync(convDir, { recursive: true });
      const transcriptPath = join(convDir, 'transcript.jsonl');
      const turn1 = JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T14:00:00Z',
        model: 'Gemini 4 Neon (High)',
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 100,
      });
      writeFileSync(transcriptPath, `${turn1}\n`, 'utf-8');

      const opts = {
        discoveryCacheTtlMs: 5000,
        listCacheTtlMs: 30000,
        convCacheTtlMs: 5000,
        metaCacheTtlMs: 5000,
      };

      // Concurrent polls coalesce in-flight RPCs
      const [r1, r2] = await Promise.all([
        getConversationMetrics('conv-rpc-cache', 'auto', opts),
        getConversationMetrics('conv-rpc-cache', 'auto', opts),
      ]);
      assert.equal(r1.title, 'Cached Session');
      assert.equal(r2.title, 'Cached Session');
      assert.deepEqual(counts, { meta: 1, conv: 1, listRecent: 1, listChildren: 1 });

      // Subsequent poll within TTL hits cache for all 4 RPCs
      await getConversationMetrics('conv-rpc-cache', 'auto', opts);
      assert.deepEqual(counts, { meta: 1, conv: 1, listRecent: 1, listChildren: 1 });

      // Transcript update invalidates metadata immediately while keeping conv/list cached
      const turn2 = JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T14:01:00Z',
        model: 'Gemini 4 Neon (High)',
        input_tokens: 1500,
        cache_read_tokens: 3000,
        output_tokens: 150,
      });
      writeFileSync(transcriptPath, `${turn1}\n${turn2}\n`, 'utf-8');

      await getConversationMetrics('conv-rpc-cache', 'auto', opts);
      assert.deepEqual(counts, { meta: 2, conv: 1, listRecent: 1, listChildren: 1 });

      // Default options (TTLs = 0) bypass RPC cache completely
      await getConversationMetrics('conv-rpc-cache', 'auto');
      assert.deepEqual(counts, { meta: 3, conv: 2, listRecent: 2, listChildren: 2 });
    } finally {
      if (prevRoot === undefined) delete process.env.AGY_GEMINI_ROOT;
      else process.env.AGY_GEMINI_ROOT = prevRoot;
      if (prevLsAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
      else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddr;
      if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
      await new Promise((r) => lsServer.close(r));
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });
});

describe('CLI StatusLine Renderer (statusline.mjs)', () => {
  const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

  it('splits model name and thinking effort cleanly', () => {
    assert.deepEqual(splitModelAndEffort('models/Gemini 3.1 Pro (High)'), {
      model: 'Gemini 3.1 Pro',
      effort: 'High',
    });
    assert.deepEqual(splitModelAndEffort('Gemini 4 Argon', 'max'), {
      model: 'Gemini 4 Argon',
      effort: 'max',
    });
    assert.deepEqual(splitModelAndEffort('Orchestrator (Carbon)', 'medium'), {
      model: 'Orchestrator (Carbon)',
      effort: 'medium',
    });
    assert.deepEqual(splitModelAndEffort('Orchestrator (Carbon)'), {
      model: 'Orchestrator (Carbon)',
      effort: '',
    });
    assert.deepEqual(splitModelAndEffort('Orchestrator (Neon)'), {
      model: 'Orchestrator (Neon)',
      effort: '',
    });
    assert.deepEqual(splitModelAndEffort('Gemini 4 Neon (Extra High)'), {
      model: 'Gemini 4 Neon',
      effort: 'Extra High',
    });
    assert.deepEqual(splitModelAndEffort('MODEL_PLACEHOLDER_M667'), {
      model: 'Model M667',
      effort: '',
    });
  });

  it('resolves git branch from vcs payload, worktree payload, .git directory, and worktree .git file', () => {
    assert.deepEqual(resolveGitBranch({ vcs: { branch: 'feat/pulse', dirty: true } }), {
      branch: 'feat/pulse',
      dirty: true,
    });
    assert.deepEqual(resolveGitBranch({ worktree: { branch: 'wt-feature', dirty: true } }), {
      branch: 'wt-feature',
      dirty: true,
    });

    const tmp = mkdtempSync(join(tmpdir(), 'agy-git-test-'));
    try {
      const repoDir = join(tmp, 'repo');
      const subDir = join(repoDir, 'packages', 'ui');
      mkdirSync(join(repoDir, '.git'), { recursive: true });
      mkdirSync(subDir, { recursive: true });
      writeFileSync(join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      assert.deepEqual(resolveGitBranch({ workspace: { current_dir: subDir } }), {
        branch: 'main',
        dirty: false,
      });

      const wtDir = join(tmp, 'worktree');
      const gitDir = join(tmp, 'actual-gitdir');
      mkdirSync(wtDir, { recursive: true });
      mkdirSync(gitDir, { recursive: true });
      writeFileSync(join(wtDir, '.git'), 'gitdir: ../actual-gitdir\n');
      writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/wt-branch\n');
      assert.deepEqual(resolveGitBranch({ cwd: wtDir }), {
        branch: 'wt-branch',
        dirty: false,
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('renders model, effort, branch, turns + compact count, context, cache, cost, and filtered avg TPS', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-statusline-test-'));
    try {
      const tPath = join(tmp, 'transcript.jsonl');
      const lines = [
        JSON.stringify({ step_index: 0, type: 'CHECKPOINT', created_at: '2026-10-16T08:00:00Z' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-10-16T08:00:01Z',
          input_tokens: 20000,
          cache_read_tokens: 80000,
          output_tokens: 500,
        }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', created_at: '2026-10-16T08:00:06Z' }),
      ];
      writeFileSync(tPath, lines.join('\n') + '\n');

      const out = await formatStatusLine({
        conversation_id: 'conv-statusline-1',
        transcript_path: pathToFileURL(tPath).href,
        model: { display_name: 'Gemini 4 Argon', effort: 'high' },
        vcs: { branch: 'feat/statusline', dirty: true },
        context_window: {
          current_usage: { input_tokens: 20000, cache_read_input_tokens: 80000, output_tokens: 500 },
          context_window_size: 1048576,
        },
      });
      const plain = stripAnsi(out);
      assert.match(plain, /^Gemini 4 Argon \[high\] │ ⎇ feat\/statusline\* │ Turns: 1 \(Compact: 1\)/);
      assert.match(plain, /Ctx: 100\.0k\/1\.05M \(9\.5%\)/);
      assert.match(plain, /Cache: 80\.0% \(80\.0k\)/);
      assert.match(plain, /ΣTok: 100\.5k \(\$0\.053\)/);
      assert.match(plain, /Avg: ~100 tok\/s$/);
      assert.doesNotMatch(plain, /\bOut:/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not leak another conversation transcript when conversation_id is missing and avoids cross-model effort mismatch', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-statusline-settings-'));
    try {
      const settingsPath = join(tmp, 'settings.json');
      writeFileSync(settingsPath, JSON.stringify({ model: 'Gemini 3.1 Pro (High)' }));

      const out = await formatStatusLine(
        {
          model: { display_name: 'Claude Sonnet 4.6' },
          vcs: { branch: 'main', dirty: false },
          context_window: {
            current_usage: { input_tokens: 10000, cache_read_input_tokens: 30000, output_tokens: 1000 },
            context_window_size: 1048576,
          },
        },
        { settingsPath }
      );
      const plain = stripAnsi(out);
      // Should NOT attach [High] from Gemini 3.1 Pro onto Claude Sonnet 4.6
      assert.match(plain, /^Claude Sonnet 4\.6 │ ⎇ main │ Turns: 0 \(Compact: 0\)/);
      // Without a transcript there is no session total to show.
      assert.doesNotMatch(plain, /ΣTok/);
      assert.match(plain, /Cache: 75\.0% \(30\.0k\) │ Avg: -- tok\/s$/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
  it('pairs the host used_percentage with total_input + total_output and counts cache writes', async () => {
    // Payload from https://antigravity.google/docs/cli/statusline
    const out = await formatStatusLine({
      model: { display_name: 'Gemini 3.1 Pro' },
      context_window: {
        total_input_tokens: 88244,
        total_output_tokens: 61074,
        context_window_size: 1048576,
        used_percentage: 14.24,
        current_usage: {
          input_tokens: 63382,
          output_tokens: 346,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 20857,
        },
      },
    });
    assert.match(stripAnsi(out), /Ctx: 149\.3k\/1\.05M \(14\.2%\)/);
    assert.match(stripAnsi(out), /Cache: 24\.8% \(20\.9k\)/);

    for (const used_percentage of [0, 'n/a']) {
      const recomputed = await formatStatusLine({
        context_window: { total_input_tokens: 104858, context_window_size: 1048576, used_percentage },
      });
      assert.match(stripAnsi(recomputed), /Ctx: 104\.9k\/1\.05M \(10\.0%\) \[█░░░░░░░\]/);
    }

    const withWrites = await formatStatusLine({
      model: { display_name: 'Claude Opus 4.7' },
      context_window: {
        context_window_size: 1000000,
        current_usage: {
          input_tokens: 10000,
          cache_creation_input_tokens: 30000,
          cache_read_input_tokens: 60000,
        },
      },
    });
    assert.match(stripAnsi(withWrites), /Ctx: 100\.0k\/1\.00M \(10\.0%\)/);
    assert.match(stripAnsi(withWrites), /Cache: 60\.0% \(60\.0k\)/);
  });

  it('renders without waiting for EOF when the CLI keeps stdin open', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-statusline-stdin-'));
    const script = fileURLToPath(new URL('../sidecars/context-monitor/statusline.mjs', import.meta.url));
    const run = (payload) =>
      new Promise((resolveRun, rejectRun) => {
        const child = spawn(process.execPath, [script], {
          cwd: tmp,
          env: { PATH: process.env.PATH, AGY_GEMINI_ROOT: tmp, AGY_CLI_SETTINGS_PATH: join(tmp, 's.json') },
        });
        let stdout = '';
        child.stdout.on('data', (c) => (stdout += c));
        const killer = setTimeout(() => {
          child.kill();
          rejectRun(new Error('statusline.mjs did not exit'));
        }, 4000);
        child.on('exit', (code) => {
          clearTimeout(killer);
          resolveRun({ code, stdout });
        });
        if (payload) child.stdin.write(payload); // never end()
      });
    try {
      const rendered = await run(JSON.stringify({ model: { display_name: 'Gemini 3.1 Pro' } }));
      assert.equal(rendered.code, 0);
      assert.match(stripAnsi(rendered.stdout), /^Gemini 3\.1 Pro │ Turns: 0/);

      const silent = await run('');
      assert.equal(silent.code, 0);
      assert.equal(silent.stdout, '');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('expands tilde transcript_path in statusline and supports cached metrics + read-only CLI summary', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-metrics-cli-'));
    const prevHome = process.env.HOME;
    const prevRoot = process.env.AGY_GEMINI_ROOT;
    try {
      const convDir = join(tmp, 'antigravity', 'brain', 'conv-cache-cli', '.system_generated', 'logs');
      mkdirSync(convDir, { recursive: true });
      const tPath = join(convDir, 'transcript.jsonl');
      const turn1 = JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-10-16T09:00:00Z',
        input_tokens: 10000,
        cache_read_tokens: 40000,
        output_tokens: 500,
      });
      const gen1 = JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        created_at: '2026-10-16T09:00:05Z',
      });
      writeFileSync(tPath, `${turn1}\n${gen1}\n`, 'utf-8');

      process.env.HOME = tmp;
      const tildePath = '~/antigravity/brain/conv-cache-cli/.system_generated/logs/transcript.jsonl';
      const statusOut = await formatStatusLine(
        {
          conversation_id: 'conv-cache-cli',
          transcript_path: tildePath,
          model: { display_name: 'Orchestrator (Carbon)' },
        },
        { cwd: tmp }
      );
      assert.match(stripAnsi(statusOut), /^Orchestrator \(Carbon\) │ Turns: 1/);

      process.env.AGY_GEMINI_ROOT = tmp;
      const first = await getConversationMetrics('conv-cache-cli', 'auto', { includeRecent: false });
      const second = await getConversationMetrics('conv-cache-cli', 'auto', { includeRecent: false });
      assert.deepEqual(first.recentConversations, []);
      assert.equal(typeof first.etag, 'string');
      assert.equal(first.etag, second.etag);

      const turn2 = JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-10-16T09:00:10Z',
        input_tokens: 12000,
        cache_read_tokens: 48000,
        output_tokens: 600,
      });
      writeFileSync(tPath, `${turn1}\n${gen1}\n${turn2}\n`, 'utf-8');

      const third = await getConversationMetrics('conv-cache-cli', 'auto', { includeRecent: false });
      assert.equal(third.summary.turnCount, 2);
      assert.notEqual(third.etag, first.etag);

      const metricsScript = fileURLToPath(new URL('../sidecars/context-monitor/metrics.mjs', import.meta.url));
      const textOut = execFileSync(process.execPath, [metricsScript, '--transcript', tPath], {
        encoding: 'utf-8',
      });
      assert.match(textOut, /Turns: 2/);
      assert.match(textOut, /~256\.0k \(.+ of est\. compaction limit/);
      assert.match(textOut, /Prompt Cache: 80\.0% last turn/);

      const jsonOut = JSON.parse(
        execFileSync(
          process.execPath,
          [metricsScript, '--transcript', tPath, '--conversation', 'conv-cache-cli', '--json'],
          { encoding: 'utf-8' }
        )
      );
      assert.equal(jsonOut.summary.turnCount, 2);
      assert.equal(jsonOut.etag, third.etag);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevRoot === undefined) delete process.env.AGY_GEMINI_ROOT;
      else process.env.AGY_GEMINI_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('labels pooled average speed as Avg(Nm) when multiple models are used in one session', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-statusline-multimodel-'));
    try {
      const tPath = join(tmp, 'transcript.jsonl');
      const switchModel = (step, from, to) =>
        JSON.stringify({
          step_index: step,
          type: 'USER_INPUT',
          content: `<USER_SETTINGS_CHANGE>\nThe user changed setting \`Model Selection\` from ${from} to ${to}.\n</USER_SETTINGS_CHANGE>`,
        });
      const planner = (step, at, out) =>
        JSON.stringify({
          step_index: step,
          type: 'PLANNER_RESPONSE',
          created_at: at,
          input_tokens: 5000,
          cache_read_tokens: 20000,
          output_tokens: out,
        });
      const generic = (step, at) => JSON.stringify({ step_index: step, type: 'GENERIC', created_at: at });
      const lines = [
        switchModel(0, 'None', 'Gemini 3.8 Flash'),
        // Flash turn: 720 tokens in 4s = 180 tok/s
        planner(1, '2026-10-16T10:00:00Z', 720),
        generic(2, '2026-10-16T10:00:04Z'),
        switchModel(3, 'Gemini 3.8 Flash', 'Claude Opus 5.5 (Thinking)'),
        // Opus turn: 720 tokens in 12s = 60 tok/s; pooled = 1440 / 16 = 90 tok/s
        planner(4, '2026-10-16T10:01:00Z', 720),
        generic(5, '2026-10-16T10:01:12Z'),
      ];
      writeFileSync(tPath, lines.join('\n') + '\n', 'utf-8');

      const out = await formatStatusLine({
        conversation_id: 'conv-statusline-multimodel',
        transcript_path: pathToFileURL(tPath).href,
        model: { display_name: 'Claude Opus 5.5 (Thinking)' },
        context_window: {
          current_usage: { input_tokens: 5000, cache_read_input_tokens: 20000, output_tokens: 720 },
          context_window_size: 1048576,
        },
      });
      const plain = stripAnsi(out);
      assert.match(plain, /Turns: 2 \(Compact: 0\)/);
      assert.match(plain, /Avg\(2m\): ~90 tok\/s$/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('skips MODEL_PLACEHOLDER_* ids in statusline when a readable model name is available and formats placeholder fallback', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-statusline-placeholder-'));
    try {
      const settingsPath = join(tmp, 'settings.json');
      writeFileSync(settingsPath, JSON.stringify({ model: 'Orchestrator (Neon)' }));

      const withSettings = await formatStatusLine(
        {
          model: { id: 'MODEL_PLACEHOLDER_M667' },
          context_window: {
            current_usage: { input_tokens: 1000, cache_read_input_tokens: 3000, output_tokens: 100 },
            context_window_size: 1048576,
          },
        },
        { settingsPath, cwd: tmp }
      );
      assert.match(stripAnsi(withSettings), /^Orchestrator \(Neon\) │ Turns: 0/);

      const tPath = join(tmp, 'transcript.jsonl');
      writeFileSync(
        tPath,
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          content:
            '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Carbon (High).\n</USER_SETTINGS_CHANGE>',
        }) +
          '\n' +
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            created_at: '2026-11-20T10:40:00Z',
            input_tokens: 1000,
            cache_read_tokens: 3000,
            output_tokens: 100,
          }) +
          '\n'
      );
      const withTranscript = await formatStatusLine(
        {
          conversation_id: 'conv-statusline-placeholder',
          transcript_path: pathToFileURL(tPath).href,
          model: { display_name: 'MODEL_PLACEHOLDER_M667', id: 'MODEL_PLACEHOLDER_M667' },
        },
        { settingsPath: join(tmp, 'missing-settings.json'), cwd: tmp }
      );
      assert.match(stripAnsi(withTranscript), /^Gemini 4 Carbon \[High\] │ Turns: 1/);

      const fallbackOnly = await formatStatusLine(
        { model: { id: 'MODEL_PLACEHOLDER_M667' } },
        { settingsPath: join(tmp, 'missing-settings.json'), cwd: tmp }
      );
      assert.match(stripAnsi(fallbackOnly), /^Model M667 │ Turns: 0/);

      const tModelless = join(tmp, 'transcript-modelless.jsonl');
      writeFileSync(
        tModelless,
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-20T10:45:00Z',
          input_tokens: 1000,
          cache_read_tokens: 3000,
          output_tokens: 100,
        }) + '\n'
      );
      const withModellessTranscript = await formatStatusLine(
        {
          conversation_id: 'conv-statusline-modelless',
          transcript_path: pathToFileURL(tModelless).href,
          model: { id: 'MODEL_PLACEHOLDER_M667' },
        },
        { settingsPath: join(tmp, 'missing-settings.json'), cwd: tmp }
      );
      assert.match(stripAnsi(withModellessTranscript), /^Model M667 │ Turns: 1/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('progressively compacts statusline segments for terminal_width and preserves full output when absent or 0', async () => {
    assert.equal(stripAnsiStatus('\x1b[32mQ:93%\x1b[0m \x1b]0;title\x07ok'), 'Q:93% ok');

    const basePayload = {
      model: { display_name: 'Gemini 4 Argon', effort: 'high' },
      vcs: { branch: 'feat/adaptive-width', dirty: true },
      quota: { 'gemini-5h': { remaining_fraction: 0.93 } },
      context_window: {
        current_usage: { input_tokens: 20000, cache_read_input_tokens: 80000, output_tokens: 500 },
        context_window_size: 1048576,
      },
    };
    const mockMetrics = {
      detectedModel: 'Gemini 4 Argon',
      summary: {
        turnCount: 4,
        modelCount: 1,
        checkpointCount: 0,
        sessionTotalTokens: 100500,
        totalCostUsd: 0.053,
        avgE2eTps: 100,
        avgDecodeTps: 140,
      },
    };

    const full = await formatStatusLine(basePayload, { metrics: mockMetrics });
    const fullZeroWidth = await formatStatusLine(
      { ...basePayload, terminal_width: 0 },
      { metrics: mockMetrics }
    );
    assert.equal(fullZeroWidth, full);

    const fullPlain = stripAnsi(full);
    assert.match(fullPlain, /\(Dec 140\)/);
    assert.match(fullPlain, /\(Compact: 0\)/);
    assert.match(fullPlain, /Cache: 80\.0% \(80\.0k\)/);
    assert.match(fullPlain, /⎇ feat\/adaptive-width\*/);
    assert.match(fullPlain, /Turns: 4 \(Compact: 0\)/);
    assert.match(fullPlain, /ΣTok: 100\.5k \(\$0\.053\)/);
    assert.match(fullPlain, /Q:93%/);

    // Step (1): drop (Dec N) & (Compact: 0), keep Cache token count
    const step1 = stripAnsi(
      await formatStatusLine(
        { ...basePayload, terminal_width: fullPlain.length - 1 },
        { metrics: mockMetrics }
      )
    );
    assert.ok(step1.length <= fullPlain.length - 1);
    assert.doesNotMatch(step1, /\(Dec 140\)/);
    assert.doesNotMatch(step1, /\(Compact: 0\)/);
    assert.match(step1, /Turns: 4/);
    assert.match(step1, /Cache: 80\.0% \(80\.0k\)/);

    // Non-zero compaction count stays visible at step (1)
    const withCompact = stripAnsi(
      await formatStatusLine(
        { ...basePayload, terminal_width: fullPlain.length - 1 },
        { metrics: { ...mockMetrics, summary: { ...mockMetrics.summary, checkpointCount: 2 } } }
      )
    );
    assert.match(withCompact, /Turns: 4 \(Compact: 2\)/);

    // Step (2): drop Cache token count, keep branch
    const step2 = stripAnsi(
      await formatStatusLine(
        { ...basePayload, terminal_width: step1.length - 1 },
        { metrics: mockMetrics }
      )
    );
    assert.ok(step2.length <= step1.length - 1);
    assert.match(step2, /Cache: 80\.0%/);
    assert.doesNotMatch(step2, /\(80\.0k\)/);
    assert.match(step2, /⎇ feat\/adaptive-width\*/);

    // Step (3): drop Git/VCS branch, keep Turns
    const step3 = stripAnsi(
      await formatStatusLine(
        { ...basePayload, terminal_width: step2.length - 1 },
        { metrics: mockMetrics }
      )
    );
    assert.ok(step3.length <= step2.length - 1);
    assert.doesNotMatch(step3, /⎇ feat\/adaptive-width/);
    assert.match(step3, /Turns: 4/);

    // Step (4): drop Turns, keep ΣTok
    const step4 = stripAnsi(
      await formatStatusLine(
        { ...basePayload, terminal_width: step3.length - 1 },
        { metrics: mockMetrics }
      )
    );
    assert.ok(step4.length <= step3.length - 1);
    assert.doesNotMatch(step4, /Turns:/);
    assert.match(step4, /ΣTok: 100\.5k/);

    // Step (5): drop ΣTok, keep Cache pct
    const step5 = stripAnsi(
      await formatStatusLine(
        { ...basePayload, terminal_width: step4.length - 1 },
        { metrics: mockMetrics }
      )
    );
    assert.ok(step5.length <= step4.length - 1);
    assert.doesNotMatch(step5, /ΣTok:/);
    assert.match(step5, /Cache: 80\.0%/);

    // Step (6): drop Cache pct, keep Quota
    const step6 = stripAnsi(
      await formatStatusLine(
        { ...basePayload, terminal_width: step5.length - 1 },
        { metrics: mockMetrics }
      )
    );
    assert.ok(step6.length <= step5.length - 1);
    assert.doesNotMatch(step6, /Cache:/);
    assert.match(step6, /Q:93%/);

    // Step (7): drop Quota, keep bar
    const step7 = stripAnsi(
      await formatStatusLine(
        { ...basePayload, terminal_width: step6.length - 1 },
        { metrics: mockMetrics }
      )
    );
    assert.ok(step7.length <= step6.length - 1);
    assert.doesNotMatch(step7, /Q:93%/);
    assert.match(step7, /\[█░░░░░░░\]/);

    // Step (8): shrink bar then omit bar while preserving Core (Model + Ctx + Avg TPS)
    const step8Shrunk = stripAnsi(
      await formatStatusLine(
        { ...basePayload, terminal_width: step7.length - 1 },
        { metrics: mockMetrics }
      )
    );
    assert.ok(step8Shrunk.length <= step7.length - 1);
    assert.match(step8Shrunk, /\[[█░]{4}\]/);

    const step8NoBar = stripAnsi(
      await formatStatusLine(
        { ...basePayload, terminal_width: step8Shrunk.length - 1 },
        { metrics: mockMetrics }
      )
    );
    assert.ok(step8NoBar.length <= step8Shrunk.length - 1);
    assert.doesNotMatch(step8NoBar, /\[[█░]+\]/);
    assert.match(step8NoBar, /Gemini 4 Argon/);
    assert.match(step8NoBar, /9\.5%/);
    assert.match(step8NoBar, /~100 tok\/s/);

    // Very narrow width stays bounded while retaining Core components
    const narrow = stripAnsi(
      await formatStatusLine(
        { ...basePayload, terminal_width: 45 },
        { metrics: mockMetrics }
      )
    );
    assert.ok(narrow.length <= 45);
    assert.match(narrow, /Gemini 4 Argon/);
    assert.match(narrow, /9\.5%/);
    assert.match(narrow, /~100/);
  });

  it('selects quota bucket by model family, applies green/yellow/red thresholds, and renders subagent cost and activity', async () => {
    const quotaPayload = {
      '3p-5h': { remaining_fraction: 0.93 },
      '3p-weekly': { remaining_fraction: 0.85 },
      'gemini-5h': { remaining_fraction: 0.25 },
      'gemini-weekly': { remaining_fraction: 0.7 },
    };

    // Claude selects lowest matching 3p bucket (0.85 -> 85%, green >30%)
    const claudeOut = await formatStatusLine({
      model: { display_name: 'Claude Opus 5.5' },
      quota: quotaPayload,
    });
    assert.match(stripAnsi(claudeOut), /Q:85%/);
    assert.ok(claudeOut.includes('\x1b[32mQ:85%\x1b[0m'));

    // Gemini selects lowest matching gemini bucket (0.25 -> 25%, yellow <=30%)
    const geminiOut = await formatStatusLine({
      model: { display_name: 'Gemini 4 Neon' },
      quota: quotaPayload,
    });
    assert.match(stripAnsi(geminiOut), /Q:25%/);
    assert.ok(geminiOut.includes('\x1b[33mQ:25%\x1b[0m'));

    // Unknown model uses lowest non-disabled finite bucket (<=20% -> red)
    const fallbackRedOut = await formatStatusLine({
      model: { display_name: 'Custom Model' },
      quota: {
        '3p-5h': { remaining_fraction: 0.05, disabled: true },
        'gemini-5h': { remaining_fraction: Number.NaN },
        'custom-bucket': { remaining_fraction: 0.2 },
      },
    });
    assert.match(stripAnsi(fallbackRedOut), /Q:20%/);
    assert.ok(fallbackRedOut.includes('\x1b[31mQ:20%\x1b[0m'));

    // Empty / invalid / disabled-only quota omits Q:
    const noQuotaOut = await formatStatusLine({
      model: { display_name: 'Gemini 4 Neon' },
      quota: { 'gemini-5h': { remaining_fraction: 0.5, disabled: true } },
    });
    assert.doesNotMatch(stripAnsi(noQuotaOut), /Q:/);

    // Subagent cost with transcript (turnCount > 0) + running subagent indicator
    const withSubCostAndRunning = await formatStatusLine(
      {
        model: { display_name: 'Gemini 4 Argon' },
        cost: { subagent_usd: 1.25, total_usd: 2.0 },
        subagents: [
          { id: 's1', status: 'running' },
          { id: 's2', status: 'completed' },
          { id: 's3', status: 'running' },
        ],
      },
      {
        metrics: {
          detectedModel: 'Gemini 4 Argon',
          summary: { turnCount: 2, modelCount: 1, sessionTotalTokens: 50000, totalCostUsd: 0.12 },
        },
      }
    );
    const subPlain = stripAnsi(withSubCostAndRunning);
    assert.match(subPlain, /ΣTok: 50\.0k \(\$0\.120 \+\$1\.25 sub\)/);
    assert.match(subPlain, /│ ⚡2 │/);

    // Host cost fallback when turnCount === 0
    const hostCostOnly = stripAnsi(
      await formatStatusLine({
        model: { display_name: 'Gemini 4 Argon' },
        cost: { total_usd: 0.42 },
        subagents: [{ id: 's1', status: 'completed' }],
      })
    );
    assert.match(hostCostOnly, /Cost: \$0\.420/);
    assert.doesNotMatch(hostCostOnly, /ΣTok:/);
    assert.doesNotMatch(hostCostOnly, /⚡/);
  });

  it('resolves orchestrator effort from settings.json, respects AGY_CLI_AUTO_COMPACT_OVERRIDE, and handles hg/jj vcs', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-statusline-v2-'));
    const prevOverride = process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
    try {
      const settingsPath = join(tmp, 'settings.json');
      writeFileSync(
        settingsPath,
        JSON.stringify({
          model: 'Orchestrator',
          orchestrator: {
            planner: 'Gemini 4 Neon (High)',
            executor: { model: 'Gemini 4 Hydrogen', effort: 'low' },
          },
        })
      );

      // Bare Orchestrator resolves planner effort
      const bareOrch = stripAnsi(
        await formatStatusLine({ model: { display_name: 'Orchestrator' } }, { settingsPath })
      );
      assert.match(bareOrch, /^Orchestrator \[High\]/);

      // Matching variant resolves corresponding orchestrator effort
      const executorOrch = stripAnsi(
        await formatStatusLine(
          { model: { display_name: 'Gemini 4 Hydrogen (Orchestrator)' } },
          { settingsPath }
        )
      );
      assert.match(executorOrch, /^Gemini 4 Hydrogen \(Orchestrator\) \[low\]/);

      // Mismatching variant does not attach Neon or Hydrogen effort
      const mismatchOrch = stripAnsi(
        await formatStatusLine(
          { model: { display_name: 'Orchestrator (Carbon)' } },
          { settingsPath }
        )
      );
      assert.match(mismatchOrch, /^Orchestrator \(Carbon\) │/);

      // AGY_CLI_AUTO_COMPACT_OVERRIDE updates fallback denominator, while preserving host used_percentage when hostUsed > 0
      process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '500K';
      const fallbackCtx = stripAnsi(
        await formatStatusLine(
          {
            model: { display_name: 'Gemini 4 Argon' },
            context_window: {
              current_usage: { input_tokens: 100000 },
              context_window_size: 1048576,
            },
          },
          { settingsPath }
        )
      );
      assert.match(fallbackCtx, /Ctx: 100\.0k\/500\.0k \(20\.0%\)/);

      const hostContractCtx = stripAnsi(
        await formatStatusLine(
          {
            model: { display_name: 'Gemini 4 Argon' },
            context_window: {
              total_input_tokens: 100000,
              total_output_tokens: 50000,
              context_window_size: 1048576,
              used_percentage: 14.3,
            },
          },
          { settingsPath }
        )
      );
      assert.match(hostContractCtx, /Ctx: 150\.0k\/1\.05M \(14\.3%\)/);

      // hg & jj VCS handling in resolveGitBranch
      const hgDir = join(tmp, 'hg-repo');
      mkdirSync(join(hgDir, '.hg'), { recursive: true });
      writeFileSync(join(hgDir, '.hg', 'branch'), 'feature-hg\n');
      assert.deepEqual(
        resolveGitBranch({ vcs: { type: 'hg', dirty: true }, workspace: { current_dir: hgDir } }),
        { branch: 'feature-hg', dirty: true }
      );

      const jjDir = join(tmp, 'jj-repo');
      mkdirSync(join(jjDir, '.jj'), { recursive: true });
      assert.deepEqual(
        resolveGitBranch({ vcs: { type: 'jj' }, workspace: { current_dir: jjDir } }),
        { branch: '', dirty: false }
      );
    } finally {
      if (prevOverride === undefined) delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
      else process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = prevOverride;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('formats plain-text terminal window titles with state icons, control-char stripping, and --title CLI mode', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-title-test-'));
    try {
      const settingsPath = join(tmp, 'missing-settings.json');
      const states = [
        ['working', '●'],
        ['tool_use', '●'],
        ['reviewing', '?'],
        ['error', '!'],
        ['idle', '✓'],
      ];
      for (const [agent_state, icon] of states) {
        const title = await formatTerminalTitle(
          {
            agent_state,
            workspace: { current_dir: '/Users/dev/agy-pulse' },
            model: { display_name: 'Gemini 4 Argon (High)' },
            context_window: {
              current_usage: { input_tokens: 104858 },
              context_window_size: 1048576,
            },
            cost: { total_usd: 0.42 },
          },
          { settingsPath }
        );
        assert.equal(title, `${icon} agy-pulse · Gemini 4 Argon · 10% · $0.420`);
      }

      // Omits absent segments and strips ANSI / OSC / control chars
      const sanitized = await formatTerminalTitle(
        {
          workspace: { project_dir: '/tmp/\x1b[31mproj\x1b[0m\n\r\x07\x7f' },
          model: { display_name: '\x1b]0;evil\x07Claude Opus 5.5 (Thinking)' },
        },
        { settingsPath }
      );
      assert.equal(sanitized, 'proj · Claude Opus 5.5');
      assert.equal(/[\x00-\x1f\x7f]/.test(sanitized), false);

      // Transcript cost + subagent_usd combination
      const withMetrics = await formatTerminalTitle(
        {
          agent_state: 'working',
          cwd: '/work/demo',
          model: { display_name: 'Claude Sonnet 4.6' },
          cost: { subagent_usd: 0.2 },
        },
        {
          settingsPath,
          metrics: {
            detectedModel: 'Claude Sonnet 4.6',
            summary: {
              turnCount: 3,
              lastUncachedTokens: 100000,
              lastCachedTokens: 400000,
              maxContext: 1000000,
              totalCostUsd: 0.85,
            },
          },
        }
      );
      assert.equal(withMetrics, '● demo · Claude Sonnet 4.6 · 50% · $1.05');

      // CLI --title entrypoint test
      const script = fileURLToPath(new URL('../sidecars/context-monitor/statusline.mjs', import.meta.url));
      const cliOut = await new Promise((resolveRun, rejectRun) => {
        const child = spawn(process.execPath, [script, '--title'], {
          cwd: tmp,
          env: { PATH: process.env.PATH, AGY_GEMINI_ROOT: tmp, AGY_CLI_SETTINGS_PATH: settingsPath },
        });
        let stdout = '';
        child.stdout.on('data', (c) => (stdout += c));
        const killer = setTimeout(() => {
          child.kill();
          rejectRun(new Error('statusline.mjs --title did not exit'));
        }, 4000);
        child.on('exit', (code) => {
          clearTimeout(killer);
          resolveRun({ code, stdout });
        });
        child.stdin.write(
          JSON.stringify({
            agent_state: 'idle',
            workspace: { current_dir: '/tmp/my-repo' },
            model: { display_name: 'Gemini 4 Neon (High)' },
            context_window: { used_percentage: 33.4, total_input_tokens: 1000 },
          })
        );
      });
      assert.equal(cliOut.code, 0);
      assert.equal(cliOut.stdout, '✓ my-repo · Gemini 4 Neon · 33%\n');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
