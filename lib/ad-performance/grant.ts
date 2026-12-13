import { createHash, hkdfSync, randomBytes } from 'node:crypto';
import { encryptString, decryptString } from '@/lib/tiktok/oauth';
import { readJson, ReportError, required } from './http';

export const callback = 'http://127.0.0.1:48371/callback';
const scopes = ['ads.read', 'offline.access'];
function client() {
  const id = process.env.X_ADS_CLIENT_ID?.trim();
  const secret = process.env.X_ADS_CLIENT_SECRET?.trim();
  const account = process.env.X_ADS_ACCOUNT_ID?.trim();
  if (!id || !secret || !account) throw new ReportError('config');
  const key = Buffer.from(hkdfSync('sha256', secret, id, 'lotlister/x-ads/' + account, 32));
  return { id, secret, key };
}
export function pkce() {
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: client().id,
    redirect_uri: callback,
    scope: scopes.join(' '),
    state,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  return { state, verifier, url: 'https://x.com/i/oauth2/authorize?' + query };
}
type Grant = { access: string; refresh: string; expires: number };
export async function exchange(params: Record<string, string>) {
  const { id, secret, key } = client();
  const result = await readJson('https://api.x.com/2/oauth2/token', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(id + ':' + secret).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params),
  });
  const approved = new Set(required(result.scope).split(/\s+/));
  if (!scopes.every((s) => approved.has(s)) || approved.size !== scopes.length || !(result.expires_in > 0))
    throw new ReportError('access');
  const grant: Grant = {
    access: required(result.access_token),
    refresh: required(result.refresh_token),
    expires: Date.now() + Number(result.expires_in) * 1000,
  };
  return { access: grant.access, sealed: encryptString(JSON.stringify(grant), key) };
}
export async function getXAccess(sealed: string, save: (next: string) => Promise<void>) {
  if (!sealed) throw new ReportError('config');
  const { key } = client();
  let grant: Grant;
  try {
    grant = JSON.parse(decryptString(sealed, key));
  } catch {
    throw new ReportError('access');
  }
  if (grant.expires > Date.now() + 300_000) return required(grant.access);
  const updated = await exchange({ grant_type: 'refresh_token', refresh_token: required(grant.refresh) });
  // Rotated refresh tokens are single-use. Persist before ANY reporting calls.
  await save(updated.sealed);
  return updated.access;
}
export function grantIdentity(initial: string) {
  return createHash('sha256')
    .update('x-ads:' + initial)
    .digest('hex');
}
