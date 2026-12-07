import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

import { server } from '../sidecars/context-monitor/server.mjs';

function getWithHost(port, host) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/metrics', headers: { host } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

const readUi = (name) =>
  readFileSync(new URL(`../sidecars/context-monitor/ui/${name}`, import.meta.url), 'utf-8');

describe('Offline UI & HTTP Server', () => {
  let tmpRoot;
  let baseUrl;

  before(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'agy-srv-test-'));
    process.env.AGY_GEMINI_ROOT = tmpRoot;
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((r) => server.close(r));
    delete process.env.AGY_GEMINI_ROOT;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('ships a self-contained page with no external scripts, styles, or fonts', () => {
    const HTML_PAGE = readUi('index.html');
    assert.doesNotMatch(HTML_PAGE, /(src|href)=["']?https?:/i);
    assert.doesNotMatch(HTML_PAGE, /@import|url\(\s*["']?https?:/i);
    assert.ok(HTML_PAGE.includes('id="langToggle"'));
    assert.ok(HTML_PAGE.includes('const I18N ='));
    assert.ok(HTML_PAGE.includes('modeMulti'));
    assert.ok(HTML_PAGE.includes('dataset.theme'));
    assert.ok(HTML_PAGE.includes('window.sidecar'));
    assert.ok(HTML_PAGE.includes('value="gemini_4_neon"'));
    assert.ok(HTML_PAGE.includes('MODEL_PLACEHOLDER_'));
    assert.ok(HTML_PAGE.includes('id="compSourceBadge"'));
    assert.ok(HTML_PAGE.includes('compactionLimitSource'));
    assert.ok(HTML_PAGE.includes('id="tokenBreakdownSection"'));
    assert.ok(HTML_PAGE.includes('setTabTitle'));
    assert.ok(HTML_PAGE.includes('id="quotaBadge"'));
    assert.ok(HTML_PAGE.includes('id="subagentsSection"'));
    assert.ok(HTML_PAGE.includes('subagents'));
    assert.ok(HTML_PAGE.includes('override'));
    assert.ok(HTML_PAGE.includes('AGY_CLI_AUTO_COMPACT_OVERRIDE'));
    assert.ok(HTML_PAGE.includes('RUN_STATE_RUNNING'));
    assert.ok(HTML_PAGE.includes('prefers-reduced-motion'));
    const preload = readUi('preload.js');
    assert.doesNotMatch(preload, /https?:/i);
    assert.ok(preload.includes('theme-change'));
    assert.ok(preload.includes('window.sidecar'));
    assert.ok(preload.includes('__ANTIGRAVITY_SIDECAR_CONFIG__'));
    assert.ok(preload.includes('__ANTIGRAVITY_SIDECAR_SEARCH__'));
    assert.ok(preload.includes('onWorkspaceChange'));
    assert.ok(preload.includes('setTabTitle'));
    assert.ok(preload.includes('set-tab-title'));
    const serverSrc = readFileSync(
      new URL('../sidecars/context-monitor/server.mjs', import.meta.url),
      'utf-8'
    );
    assert.ok(serverSrc.includes('discoveryCacheTtlMs: 5000'));
    assert.ok(serverSrc.includes('listCacheTtlMs: 30000'));
    assert.ok(serverSrc.includes('convCacheTtlMs: 5000'));
    assert.ok(serverSrc.includes('metaCacheTtlMs: 5000'));
    assert.equal(HTML_PAGE.includes('setInterval('), false);
    assert.ok(HTML_PAGE.includes('isPaneVisible'));
    assert.ok(HTML_PAGE.includes('ResizeObserver'));
    assert.ok(HTML_PAGE.includes('inFlight'));
    assert.ok(HTML_PAGE.includes('ACTIVE_POLL_MS'));
    assert.ok(HTML_PAGE.includes('IDLE_POLL_MS'));
  });

  it('preload.js resolves host bootstrap globals, workspace subscriptions, and setTabTitle', async () => {
    const preload = readUi('preload.js');
    const listeners = new Map();
    const posted = [];
    const docStyle = new Map();
    const windowObj = {
      __ANTIGRAVITY_SIDECAR_CONFIG__: { token: 'cfg-tok', conversationId: 'conv-from-cfg' },
      __ANTIGRAVITY_SIDECAR_SEARCH__: '?token=search-tok&conversationId=conv-from-search',
      location: { search: '?token=url-tok&conversationId=conv-from-url' },
      parent: {
        postMessage(msg, targetOrigin) {
          posted.push({ msg, targetOrigin });
        },
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      fetch: async () => ({ ok: true }),
    };
    const context = {
      window: windowObj,
      document: { documentElement: { style: { setProperty: (k, v) => docStyle.set(k, v) } } },
      URLSearchParams,
      Headers,
      console,
      queueMicrotask,
    };
    vm.runInNewContext(preload, context);

    assert.equal(windowObj.sidecar.conversationId, 'conv-from-cfg');
    const seen = [];
    const unsub = windowObj.sidecar.onWorkspaceChange((uris) => seen.push(uris));
    for (const fn of listeners.get('message') || []) {
      fn({ data: { type: 'workspace-change', payload: { workspaceUris: ['file:///repo'] } } });
    }
    assert.deepEqual(structuredClone(seen), [['file:///repo']]);

    // Late subscriber receives initial workspace state asynchronously
    const lateSeen = [];
    windowObj.sidecar.onWorkspaceChange((uris) => lateSeen.push(uris));
    await new Promise((r) => queueMicrotask(r));
    assert.deepEqual(structuredClone(lateSeen), [['file:///repo']]);

    unsub();
    for (const fn of listeners.get('message') || []) {
      fn({ data: { type: 'workspace-change', payload: { workspaceUris: ['file:///repo-2'] } } });
    }
    assert.equal(seen.length, 1);
    assert.deepEqual(structuredClone(lateSeen), [['file:///repo'], ['file:///repo-2']]);

    windowObj.sidecar.ui.setTabTitle('Context 42%');
    windowObj.sidecar.ui.setTabTitle(null);
    assert.deepEqual(structuredClone(posted), [
      { msg: { type: 'set-tab-title', payload: { title: 'Context 42%' } }, targetOrigin: '*' },
      { msg: { type: 'set-tab-title', payload: { title: null } }, targetOrigin: '*' },
    ]);

    const searchWin = {
      __ANTIGRAVITY_SIDECAR_SEARCH__: 'token=from-search&conversationId=conv-search',
      location: { search: '?token=from-loc&conversationId=conv-loc' },
      parent: null,
      addEventListener() {},
      fetch: async () => ({ ok: true }),
    };
    vm.runInNewContext(preload, {
      ...context,
      window: searchWin,
    });
    assert.equal(searchWin.sidecar.conversationId, 'conv-search');
  });

  it('serves /, /preload.js, /api/metrics (with etag), and 404', async () => {
    const html = await fetch(`${baseUrl}/`);
    assert.equal(html.status, 200);
    assert.match(html.headers.get('content-type'), /text\/html/);
    assert.ok((await html.text()).includes('Context & TPS Monitor'));

    const preload = await fetch(`${baseUrl}/preload.js`);
    assert.equal(preload.status, 200);
    assert.ok((await preload.text()).includes('theme-change'));

    const api = await fetch(`${baseUrl}/api/metrics`);
    assert.equal(api.status, 200);
    const json = await api.json();
    assert.equal(typeof json.etag, 'string');
    assert.ok(json.etag.length > 0);
    assert.equal(json.summary.turnCount, 0);
    assert.equal(json.summary.compactionLimitSource, 'fallback');
    assert.equal(json.summary.compactionLimitFallbackReason, 'no_rpc');
    assert.equal(json.runState, '');
    assert.equal(json.quota, null);
    assert.equal(json.subagents, null);
    assert.equal(json.tokenBreakdown, null);
    assert.deepEqual(json.recentConversations, []);

    const unchangedRes = await fetch(`${baseUrl}/api/metrics?etag=${encodeURIComponent(json.etag)}`);
    assert.equal(unchangedRes.status, 200);
    const unchangedJson = await unchangedRes.json();
    assert.deepEqual(unchangedJson, {
      unchanged: true,
      etag: json.etag,
      conversationId: json.conversationId,
    });

    const missing = await fetch(`${baseUrl}/unknown-route`);
    assert.equal(missing.status, 404);
    await missing.text();
  });

  it('accepts loopback Host names on any port and rejects others (DNS rebinding)', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const { port } = server.address();
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, 'LOCALHOST:1', 'localhost']) {
      assert.equal(await getWithHost(port, host), 200, host);
    }
    for (const host of [`evil.example:${port}`, 'evil.example', `127.0.0.1.nip.io:${port}`, 'localhost.:1']) {
      assert.equal(await getWithHost(port, host), 403, host);
    }
  });
});
