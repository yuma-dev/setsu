'use strict';
// the studio as an outside MCP client of the T3 Code server on this machine, so a message typed in
// the studio lands in a T3 thread and the reply comes back. sign in is T3's own OAuth for MCP
// clients (dynamic registration, PKCE S256, a loopback redirect): T3 opens its approval page once,
// the credential is kept in local/t3.json until it expires or is revoked in T3

const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const PROTOCOL = '2025-06-18';
const CONNECT_TIMEOUT_MS = 5 * 60 * 1000;
// the desktop app's server, then whatever the runtime file says (it can be left over from an old run)
const PORTS = [3773, 3774];

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function makeT3({ statePath, openExternal }) {
  let state = (() => {
    try {
      return JSON.parse(fs.readFileSync(statePath, 'utf8'));
    } catch (_) {
      return {};
    }
  })();
  const save = () => {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state, null, 1));
  };
  let session = null;
  let connecting = null;

  async function metadata(origin) {
    const r = await fetch(`${origin}/.well-known/oauth-authorization-server`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) throw new Error(`${origin} answered ${r.status}`);
    return r.json();
  }

  async function findOrigin() {
    const tried = [];
    const list = [state.origin];
    try {
      list.push(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.t3', 'userdata', 'server-runtime.json'), 'utf8')).origin);
    } catch (_) {}
    for (const p of PORTS) list.push(`http://127.0.0.1:${p}`);
    for (const o of [...new Set(list.filter(Boolean))]) {
      try {
        return { origin: o, meta: await metadata(o) };
      } catch (_) {
        tried.push(o);
      }
    }
    throw new Error(`no T3 Code server answered (${tried.join(', ')}). Is T3 Code open?`);
  }

  // the approval page is T3's. it opens in a studio window that carries the session a pairing link
  // gave (pair()), the default browser has none when T3 Connect is off in this build
  async function connect() {
    if (connecting) return connecting;
    connecting = (async () => {
      const { origin, meta } = await findOrigin();
      const server = http.createServer();
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const redirect = `http://127.0.0.1:${server.address().port}/callback`;
      try {
        const reg = await fetch(meta.registration_endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_name: 'Setsu design studio', redirect_uris: [redirect], grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
        });
        if (!reg.ok) throw new Error(`T3 refused the registration: ${reg.status} ${(await reg.text()).slice(0, 200)}`);
        const { client_id: clientId } = await reg.json();
        const verifier = b64url(crypto.randomBytes(32));
        const nonce = b64url(crypto.randomBytes(16));
        const url = new URL(meta.authorization_endpoint);
        const q = { response_type: 'code', client_id: clientId, redirect_uri: redirect, code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', state: nonce, resource: `${origin}/mcp` };
        if (Array.isArray(meta.scopes_supported)) q.scope = meta.scopes_supported.join(' ');
        for (const [k, v] of Object.entries(q)) url.searchParams.set(k, v);
        const code = await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('no approval in T3 within 5 minutes')), CONNECT_TIMEOUT_MS);
          server.on('request', (req, res) => {
            const u = new URL(req.url, redirect);
            if (u.pathname !== '/callback') return res.writeHead(404).end();
            const ok = u.searchParams.get('code') && u.searchParams.get('state') === nonce;
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end(`<body style="font:15px system-ui;background:#0b0b0f;color:#ddd;padding:40px">${ok ? 'The studio is connected to T3 Code. You can close this tab.' : `T3 said: ${u.searchParams.get('error') || 'no code'}`}</body>`);
            clearTimeout(t);
            if (ok) resolve(u.searchParams.get('code'));
            else reject(new Error(`T3 did not approve: ${u.searchParams.get('error_description') || u.searchParams.get('error') || 'no code'}`));
          });
          openExternal(url.href, state);
        });
        const tok = await fetch(meta.token_endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier }),
        });
        const body = await tok.json().catch(() => ({}));
        if (!tok.ok || !body.access_token) throw new Error(`T3 gave no token: ${body.error_description || body.error || tok.status}`);
        state = { ...state, origin, clientId, token: body.access_token, expiresAt: body.expires_in ? Date.now() + body.expires_in * 1000 : null, revoke: meta.revocation_endpoint || null };
        save();
        session = null;
        return status();
      } finally {
        server.close();
      }
    })().finally(() => {
      connecting = null;
    });
    return connecting;
  }

  // a pairing link from T3 (Settings, pair a device: .../pair#token=X) signs the studio in as a
  // browser would, the cookie is what lets it open the approval page
  async function pair(link) {
    const m = /token=([A-Za-z0-9]+)/.exec(String(link || ''));
    if (!m) throw new Error('that is not a T3 pairing link, it ends in #token=...');
    const { origin } = await findOrigin();
    const r = await fetch(`${origin}/api/auth/browser-session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ credential: m[1] }) });
    if (!r.ok) throw new Error(`T3 did not take the pairing token (${r.status}), it may have expired`);
    state = { ...state, origin, cookie: r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') };
    save();
    return status();
  }

  // a one use sign-in code for the approval page, minted with the paired session so nobody has to
  // fetch one from T3's settings. no access level in it, the page still asks for that
  async function signInCode() {
    if (!state.cookie || !state.origin) return null;
    const r = await fetch(`${state.origin}/api/auth/pairing-token`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: state.cookie, origin: state.origin }, body: JSON.stringify({ label: 'setsu design studio sign-in' }) }).catch(() => null);
    if (!r || !r.ok) return null;
    return (await r.json()).credential || null;
  }

  async function disconnect() {
    if (state.token && state.revoke) await fetch(state.revoke, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: state.token, client_id: state.clientId || '' }) }).catch(() => {});
    state = { origin: state.origin, cookie: state.cookie };
    save();
    session = null;
    return status();
  }

  function status() {
    const live = Boolean(state.token) && (!state.expiresAt || state.expiresAt > Date.now());
    return { connected: live, paired: Boolean(state.cookie), origin: state.origin || null, expiresAt: state.expiresAt || null, connecting: Boolean(connecting) };
  }

  // streamable http: an answer is plain json or one sse event
  async function rpc(method, params, notify, retried) {
    if (!status().connected) throw new Error('not connected to T3 Code');
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${state.token}`, 'mcp-protocol-version': PROTOCOL };
    if (session) headers['mcp-session-id'] = session;
    const r = await fetch(`${state.origin}/mcp`, { method: 'POST', headers, body: JSON.stringify(notify ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id: crypto.randomUUID(), method, params }) });
    const sid = r.headers.get('mcp-session-id');
    if (sid) session = sid;
    // T3 restarted and forgot the mcp session
    if (r.status === 404 && session && !retried && method !== 'initialize') {
      session = null;
      await ready();
      return rpc(method, params, notify, true);
    }
    if (r.status === 401) {
      state.token = null;
      save();
      throw new Error('T3 Code dropped the studio, connect again');
    }
    if (notify) return null;
    const text = await r.text();
    const json = /text\/event-stream/.test(r.headers.get('content-type') || '')
      ? JSON.parse(text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).pop() || '{}')
      : JSON.parse(text || '{}');
    if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
    return json.result;
  }

  async function ready() {
    if (session) return;
    await rpc('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'setsu-design-studio', version: '1' } });
    await rpc('notifications/initialized', {}, true).catch(() => {});
  }

  async function call(name, args) {
    await ready();
    const res = await rpc('tools/call', { name, arguments: args || {} });
    if (res && res.isError) throw new Error((res.content || []).map((c) => c.text).join(' ').slice(0, 400) || `${name} failed`);
    if (res && res.structuredContent) return res.structuredContent;
    const text = (res && res.content ? res.content : []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    try {
      return JSON.parse(text);
    } catch (_) {
      return text;
    }
  }

  // T3 hands out a signed url per file, the id it gives stays valid once the bytes are posted
  async function upload(buf, name, mimeType) {
    const prep = await call('t3_attachment_prepare_upload', { upload: { type: /^image\//.test(mimeType) ? 'image' : 'file', name, mimeType, sizeBytes: buf.length } });
    const r = await fetch(prep.uploadUrl || `${state.origin}${prep.relativeUrl}`, { method: 'POST', headers: { 'content-type': mimeType }, body: buf });
    if (!r.ok) throw new Error(`T3 refused the upload of ${name}: ${r.status} ${(await r.text()).slice(0, 160)}`);
    return { type: /^image\//.test(mimeType) ? 'image' : 'file', id: prep.attachmentId, name, mimeType, sizeBytes: buf.length };
  }

  async function tools() {
    await ready();
    return (await rpc('tools/list', {})).tools;
  }

  return { connect, disconnect, pair, status, call, tools, upload, signInCode, origin: () => state.origin };
}

module.exports = { makeT3 };
