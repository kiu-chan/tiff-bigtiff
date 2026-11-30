// Serves the viewer's webview outside VS Code, with a stand-in for the extension
// host (host.js). The page is /?file=<absolute path of a TIFF>; add &hold=1 to
// hold back every answer to the first decoder worker, and &settings=<JSON> to
// change the extension's settings.
import { createServer } from 'node:http';
import { open, readFile, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.wasm': 'application/wasm' };

/** The webview's HTML, with the body markup taken from the extension's own (src/tiffEditor.ts). */
async function page(file, hold, settings) {
  const source = await readFile(join(repo, 'src', 'tiffEditor.ts'), 'utf8');
  const body = /<body>([\s\S]*?)<script nonce/.exec(source)[1];
  const size = (await stat(file)).size;
  // The extension's policy, with 'self' for the webview's resource origin.
  const csp = [
    `default-src 'none'`,
    `img-src 'self' blob: data:`,
    `style-src 'self'`,
    `script-src 'nonce-test' 'wasm-unsafe-eval'`,
    `connect-src 'self' data:`,
    `worker-src blob:`,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <link rel="icon" href="data:,">
  <link rel="stylesheet" href="/harness/theme.css">
  <link rel="stylesheet" href="/media/viewer.css">
</head>
<body class="vscode-dark" data-size="${size}" data-name="${basename(file)}" data-file="${encodeURIComponent(file)}"${hold ? ' data-hold="1"' : ''}${settings ? ` data-settings="${settings.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"` : ''}>${body}
  <script nonce="test" src="/harness/host.js"></script>
  <script nonce="test" src="/dist/webview/main.js"></script>
</body>
</html>`;
}

export function startServer() {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/') {
        const html = await page(url.searchParams.get('file'), url.searchParams.has('hold'), url.searchParams.get('settings'));
        res.writeHead(200, { 'content-type': 'text/html' }).end(html);
      } else if (url.pathname === '/size') {
        res.writeHead(200).end(String((await stat(url.searchParams.get('path'))).size));
      } else if (url.pathname === '/file') {
        const length = Number(url.searchParams.get('length'));
        const handle = await open(url.searchParams.get('path'), 'r');
        try {
          const buf = Buffer.alloc(length);
          const { bytesRead } = await handle.read(buf, 0, length, Number(url.searchParams.get('offset')));
          res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(buf.subarray(0, bytesRead));
        } finally {
          await handle.close();
        }
      } else if (url.pathname.startsWith('/harness/')) {
        const name = basename(url.pathname);
        res.writeHead(200, { 'content-type': types[extname(name)] }).end(await readFile(join(here, name)));
      } else if (url.pathname.startsWith('/dist/') || url.pathname.startsWith('/media/')) {
        const file = join(repo, url.pathname);
        res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(await readFile(file));
      } else {
        res.writeHead(404).end();
      }
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}
