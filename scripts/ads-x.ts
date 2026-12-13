import { createServer } from 'node:http';
import { writeFile } from 'node:fs/promises';
import { callback, exchange, pkce } from '../lib/ad-performance/grant';

const { url, state, verifier } = pkce();
let pending = false;
const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const incoming = new URL(req.url || '/', callback);
  const code = incoming.searchParams.get('code');
  if (
    pending ||
    req.method !== 'GET' ||
    req.headers.host !== new URL(callback).host ||
    incoming.pathname !== '/callback' ||
    !code ||
    incoming.searchParams.get('state') !== state
  ) {
    res.writeHead(400).end('Invalid or declined authorization.');
    return;
  }
  pending = true;
  try {
    const token = await exchange({
      grant_type: 'authorization_code',
      code,
      redirect_uri: callback,
      code_verifier: verifier,
    });
    await writeFile('.ads-grant.local', token.sealed, { mode: 0o600, flag: 'wx' });
    res.end('X reporting authorized. You can close this tab.');
    console.log(
      'Saved encrypted grant to .ads-grant.local. Run the comparison before transferring the grant to the service.',
    );
  } catch {
    process.exitCode = 1;
    res
      .writeHead(400)
      .end(
        'Could not save the read-only grant. Verify the client and scopes. Existing grant files are never overwritten.',
      );
  } finally {
    server.close();
  }
});
server.listen(48371, '127.0.0.1', () =>
  console.log('Open on this computer and authorize read-only reporting within 10 minutes.\n' + url),
);
setTimeout(() => {
  if (!pending) {
    process.exitCode = 1;
    server.close();
  }
}, 600_000).unref();
