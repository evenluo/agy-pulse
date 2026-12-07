(function() {
  window.addEventListener("message", function(event) {
    if (event.data && event.data.type === "theme-change" && event.data.payload && event.data.payload.cssVariables) {
      const vars = event.data.payload.cssVariables;
      for (const [k, v] of Object.entries(vars)) {
        document.documentElement.style.setProperty(k, v);
      }
    }
  });

  if (!window.sidecar) {
    const injected =
      typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === "object" &&
      window.__ANTIGRAVITY_SIDECAR_CONFIG__ !== null
        ? window.__ANTIGRAVITY_SIDECAR_CONFIG__
        : null;
    const rawSearch =
      typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === "string" &&
      window.__ANTIGRAVITY_SIDECAR_SEARCH__
        ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
        : window.location.search || "";
    const search =
      rawSearch && !rawSearch.startsWith("?") ? "?" + rawSearch : rawSearch;
    const params = new URLSearchParams(search);
    const token =
      (injected && typeof injected.token === "string" ? injected.token : null) ??
      params.get("token") ??
      "";
    const conversationId =
      (injected && typeof injected.conversationId === "string"
        ? injected.conversationId
        : null) ??
      params.get("conversationId") ??
      "";
    let workspaceUris = [];
    let hasInitialWorkspace = false;
    const workspaceListeners = new Set();

    function areUriArraysEqual(a, b) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
      }
      return true;
    }

    function notifyWorkspaceListener(listener) {
      try {
        listener([...workspaceUris]);
      } catch (err) {
        console.error("workspace-change listener failed:", err);
      }
    }

    window.addEventListener("message", function(event) {
      if (event.data && event.data.type === "workspace-change") {
        const payload = event.data.payload || {};
        const nextWorkspaceUris = Array.isArray(payload.workspaceUris)
          ? [...payload.workspaceUris]
          : [];
        const isFirstPush = !hasInitialWorkspace;
        const hasChanged =
          isFirstPush || !areUriArraysEqual(workspaceUris, nextWorkspaceUris);
        workspaceUris = nextWorkspaceUris;
        hasInitialWorkspace = true;
        if (hasChanged) {
          for (const listener of workspaceListeners) {
            notifyWorkspaceListener(listener);
          }
        }
      }
    });

    window.sidecar = {
      conversationId,
      fetch: function(url, options) {
        const opts = options ? { ...options } : {};
        if (token) {
          const headers = new Headers(opts.headers || {});
          headers.set("X-Sidecar-Token", token);
          opts.headers = headers;
        }
        return window.fetch(url, opts);
      },
      getWorkspaceUris: async function() {
        return [...workspaceUris];
      },
      onWorkspaceChange: function(listener) {
        if (typeof listener !== "function") {
          return function() {};
        }
        workspaceListeners.add(listener);
        if (hasInitialWorkspace) {
          queueMicrotask(function() {
            if (workspaceListeners.has(listener)) {
              notifyWorkspaceListener(listener);
            }
          });
        }
        return function() {
          workspaceListeners.delete(listener);
        };
      },
      ui: {
        toggleAuxPane: function(request) {
          if (window.parent && window.parent !== window) {
            window.parent.postMessage({ type: "toggle-aux-pane", payload: request }, "*");
          }
        },
        toggleConversation: function(convId, options) {
          if (window.parent && window.parent !== window) {
            const payload =
              options && typeof options === "object"
                ? { conversationId: convId, ...options }
                : { conversationId: convId };
            window.parent.postMessage({ type: "toggle-conversation", payload }, "*");
          }
        },
        setTabTitle: function(title) {
          if (window.parent && window.parent !== window) {
            window.parent.postMessage(
              {
                type: "set-tab-title",
                payload: { title: typeof title === "string" ? title : null },
              },
              "*"
            );
          }
        },
      },
    };
  }
})();
