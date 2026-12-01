// Stand-in for the extension host (src/tiffEditor.ts) and the VS Code webview API.
// window.__host lets tests hold answers back, replace the file, reload, hide,
// change settings and run commands; it records what the viewer sends besides reads.
(() => {
  let size = Number(document.body.dataset.size);
  let path = document.body.dataset.file;
  const fileName = document.body.dataset.name;
  const stateKey = `state:${path}`;
  const settings = { defaultContrast: 'minmax', defaultColormap: 'grey', parallelDecoding: true, ...JSON.parse(document.body.dataset.settings || '{}') };
  const h = (window.__host = { requests: 0, session: 0, perSession: 0, hold: null, held: [], messages: [] });
  if (document.body.dataset.hold) h.hold = (e) => e.session === 0;
  const dispatch = (data) => window.dispatchEvent(new MessageEvent('message', { data }));

  async function answer(msg) {
    try {
      const data = await Promise.all(
        msg.ranges.map(async (r) => {
          const res = await fetch(`/file?path=${path}&offset=${r.offset}&length=${r.length}`);
          return new Uint8Array(await res.arrayBuffer());
        }),
      );
      return { type: 'readResult', id: msg.id, data };
    } catch (error) {
      return { type: 'readError', id: msg.id, message: String(error) };
    }
  }

  window.acquireVsCodeApi = () => ({
    postMessage(msg) {
      if (msg.type === 'ready') {
        dispatch({ type: 'init', fileName, fileSize: size, settings, panelId: '1' });
      } else if (msg.type !== 'read') {
        h.messages.push(msg); // copy, export, notice
      } else {
        h.requests++;
        h.perSession++;
        const entry = { session: h.session, n: h.perSession, reply: answer(msg) };
        if (h.hold && h.hold(entry)) h.held.push(entry);
        else entry.reply.then(dispatch);
      }
    },
    // Kept across page reloads, as VS Code keeps a webview's state when it recreates it.
    getState: () => JSON.parse(sessionStorage.getItem(stateKey) ?? 'null') ?? undefined,
    setState: (state) => sessionStorage.setItem(stateKey, JSON.stringify(state)),
  });

  /** Sends the held answers that match `filter`, in the order they were asked. */
  h.release = async (filter) => {
    const out = h.held.filter(filter);
    h.held = h.held.filter((e) => !filter(e));
    for (const e of out) dispatch(await e.reply);
  };
  /** Serves another file from now on, as if the file had been replaced on disk. */
  h.setFile = (newPath, newSize) => {
    path = encodeURIComponent(newPath);
    size = newSize;
  };
  h.reload = () => {
    h.session++;
    h.perSession = 0;
    dispatch({ type: 'reload', fileSize: size });
  };
  h.setVisible = (visible) => dispatch({ type: 'visibility', visible });
  h.setSettings = (changes) => dispatch({ type: 'settings', settings: Object.assign(settings, changes) });
  /** Runs a command as the context menu would, and resolves with the next message the viewer sends. */
  h.command = (command) => {
    const count = h.messages.length;
    dispatch({ type: 'command', command });
    return new Promise((resolve) => {
      const check = () => (h.messages.length > count ? resolve(h.messages[count]) : setTimeout(check, 20));
      check();
    });
  };
  window.TIFF_WORKER_URL = '/dist/webview/worker.js';
  // Relative, on purpose: only the page can fetch them (in VS Code, a service worker of the
  // page serves them); the decoder worker, started from a blob: URL, could not resolve them.
  window.TIFF_WASM_URLS = { openjpeg: '/dist/webview/openjpeg.wasm', libjxl: '/dist/webview/libjxl.wasm' };
})();
