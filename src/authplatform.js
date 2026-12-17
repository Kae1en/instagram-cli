'use strict';

// Instagram's web checkpoint (`/auth_platform/?apc=...`) is a Relay app. The page
// itself is only a shell; the actual challenge (email/SMS code, picker, approval)
// comes from GraphQL operations addressed by doc_id.
//
// Every doc_id and field name below was read back from a live response on
// 2026-12-17 (account avenixlabss): AuthPlatformCodeEntryViewQuery returned
//   {"challenge_name":"EMAIL","should_show_try_another_way":true,...}
// so the flow can be driven from a terminal with no browser involved.

const crypto = require('crypto');

const { ORIGIN, APP_ID, ASBD_ID, setCookies } = require('./loginroutes');

const GRAPHQL_PATH = '/api/graphql/';
const MAX_HOPS = 6;

const OPS = {
  codeEntry: {
    name: 'AuthPlatformCodeEntryViewQuery',
    docId: '34414353874878894',
    field: 'xfb_auth_platform_enter_code_content',
  },
  picker: {
    name: 'AuthPlatformChallengePickerViewQuery',
    docId: '26777000331897324',
    field: 'xfb_auth_platform_challenges',
  },
  submit: {
    name: 'useAuthPlatformSubmitCodeMutation',
    docId: '25017097917894476',
    field: 'xfb_auth_platform_submit_code',
    crn: 'comet.igweb.PolarisAuthPlatformCodeEntryRoute',
  },
  select: {
    name: 'useAuthPlatformSelectChallengeMutation',
    docId: '9771607989592788',
    field: 'xfb_auth_platform_select_challenge',
    crn: 'comet.igweb.PolarisAuthPlatformChallengePickerRoute',
  },
  resend: {
    name: 'useAuthPlatformSendCodeAgainMutation',
    docId: '29612122925068775',
    field: 'xfb_auth_platform_send_code_again',
  },
  another: {
    name: 'useAuthPlatformTryAnotherWayMutation',
    docId: '9378248908953318',
    field: 'xfb_auth_platform_try_another_way',
    crn: 'comet.igweb.PolarisAuthPlatformCodeEntryRoute',
  },
};

const debug = process.env.DEBUG ? (...parts) => console.error(`[authplatform] ${parts.join(' ')}`) : () => {};

// --- page config -------------------------------------------------------------

function parseJsonAt(html, key) {
  const start = html.indexOf(`"${key}",[],{`);
  if (start === -1) return null;
  const open = html.indexOf('{', start);
  if (open === -1) return null;
  let depth = 0;
  for (let i = open; i < Math.min(html.length, open + 5000); i += 1) {
    if (html[i] === '{') depth += 1;
    else if (html[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(open, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function cookieJar(cookies = []) {
  const jar = new Map();
  for (const cookie of cookies) jar.set(cookie.name, cookie.value);
  return jar;
}

function headerOf(jar) {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

function absorb(jar, headers) {
  const raw = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  for (const cookie of setCookies({ getSetCookie: () => raw })) {
    if (cookie.value === '') jar.delete(cookie.name);
    else jar.set(cookie.name, cookie.value);
  }
}

function jazoest(token) {
  let sum = 0;
  for (const ch of String(token || '')) sum += ch.charCodeAt(0);
  return `2${sum}`;
}

async function readJson(response) {
  const text = await response.text();
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 300) };
  }
  return { text, body };
}

// --- checkpoint state --------------------------------------------------------

function resolveCheckpointUrl(raw) {
  const url = new URL(raw, ORIGIN);
  if (url.protocol !== 'https:' || url.hostname !== 'www.instagram.com') {
    throw new Error(`unexpected checkpoint host: ${url.hostname}`);
  }
  if (!url.pathname.startsWith('/auth_platform/')) {
    throw new Error(`not an auth_platform checkpoint: ${url.pathname}`);
  }
  const apc = url.searchParams.get('apc');
  if (!apc) throw new Error('auth_platform URL has no apc');
  return { url: url.toString(), apc, path: url.pathname };
}

async function openCheckpoint({ checkpointUrl, session, fetchImpl = fetch } = {}) {
  if (!checkpointUrl) throw new Error('openCheckpoint needs checkpointUrl');
  let target = resolveCheckpointUrl(checkpointUrl);
  const jar = cookieJar(session?.cookies || []);
  let page = null;

  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    page = await fetchImpl(target.url, {
      redirect: 'manual',
      headers: {
        'user-agent': session?.userAgent || 'Mozilla/5.0',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
        referer: `${ORIGIN}/accounts/login/`,
        ...(jar.size ? { cookie: headerOf(jar) } : {}),
      },
      signal: AbortSignal.timeout(30000),
    });
    absorb(jar, page.headers);
    if (page.status >= 300 && page.status < 400) {
      const location = page.headers.get('location');
      if (!location) throw new Error(`checkpoint redirect ${page.status} with no location`);
      target = resolveCheckpointUrl(new URL(location, ORIGIN).toString());
      continue;
    }
    if (page.status !== 200) throw new Error(`checkpoint page answered http ${page.status}`);
    break;
  }
  if (!page || page.status !== 200) throw new Error('checkpoint redirect chain did not settle');

  const html = await page.text();
  const lsd = parseJsonAt(html, 'LSD')?.token || '';
  const site = parseJsonAt(html, 'SiteData') || {};
  const csrf = jar.get('csrftoken') || session?.csrf || '';
  if (!lsd) throw new Error('checkpoint page did not carry an lsd token');
  debug(`checkpoint open path=${target.path} rev=${site.client_revision} cookies=${[...jar.keys()].join(',')}`);

  return {
    url: target.url,
    apc: target.apc,
    path: target.path,
    jar,
    csrf,
    lsd,
    rev: site.client_revision || 1059600866,
    hs: site.haste_session || '20804.HYP:instagram_web_pkg.2.1...0',
    mutationId: 0,
    userAgent: session?.userAgent || 'Mozilla/5.0',
  };
}

// --- Relay call --------------------------------------------------------------

async function call(state, op, input, fetchImpl = fetch, rootExtra = null) {
  let variables;
  if (input) {
    state.mutationId += 1;
    const payload = { ...input };
    payload.actor_id = '0';
    payload.client_mutation_id = String(state.mutationId);
    if (!('encrypted_ap_context' in payload)) payload.encrypted_ap_context = state.apc;
    variables = { input: payload };
  } else {
    variables = { apc: state.apc, ...(rootExtra || {}) };
  }
  const form = {
    av: '0',
    __user: '0',
    __a: '1',
    __req: String(Math.floor(Math.random() * 9000) + 100),
    __hs: state.hs,
    dpr: '1',
    __ccg: 'UNKNOWN',
    __rev: String(state.rev),
    __s: ':::' + crypto.createHash('sha256').update(String(Date.now())).digest('base64').slice(0, 24),
    __hsi: String(Math.floor(Date.now() / 1000)),
    __comet_req: '7',
    lsd: state.lsd,
    jazoest: jazoest(state.lsd),
    __spin_r: String(state.rev),
    __spin_b: 'trunk',
    __spin_t: String(Math.floor(Date.now() / 1000)),
    fb_api_caller_class: 'RelayModern',
    fb_api_req_friendly_name: op.name,
    variables: JSON.stringify(variables),
    server_timestamps: 'true',
    doc_id: op.docId,
    ...(op.crn ? { __crn: op.crn } : {}),
  };

  const response = await fetchImpl(`${ORIGIN}${GRAPHQL_PATH}`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'user-agent': state.userAgent,
      'content-type': 'application/x-www-form-urlencoded',
      accept: '*/*',
      'accept-language': 'en-US,en;q=0.9',
      'x-csrftoken': state.csrf,
      'x-fb-lsd': state.lsd,
      'x-fb-friendly-name': op.name,
      'x-ig-app-id': APP_ID,
      'x-ig-www-claim': '0',
      'x-asbd-id': ASBD_ID,
      'x-instagram-ajax': String(state.rev),
      origin: ORIGIN,
      referer: state.url,
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
      ...(state.jar.size ? { cookie: headerOf(state.jar) } : {}),
    },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(30000),
  });
  absorb(state.jar, response.headers);
  const { text, body } = await readJson(response);
  if (response.status !== 200) {
    throw new Error(`${op.name} answered http ${response.status}: ${text.slice(0, 160)}`);
  }
  if (body.errors?.length) {
    throw new Error(`${op.name}: ${body.errors[0].message || 'graphql error'} ${JSON.stringify(body.errors[0]).slice(0, 600)}`);
  }
  const data = body.data?.[op.field];
  if (data === undefined) throw new Error(`${op.name}: response had no ${op.field}`);
  debug(`${op.name}: ${JSON.stringify(data).slice(0, 200)}`);
  return data;
}

async function viewChallenge(state, { fetchImpl = fetch } = {}) {
  if (state.path === '/auth_platform/challengepicker/') {
    return { kind: 'picker', data: await call(state, OPS.picker, null, fetchImpl) };
  }
  const data = await call(state, OPS.codeEntry, null, fetchImpl);
  return { kind: 'code', data };
}

async function viewPicker(state, { fetchImpl = fetch } = {}) {
  return call(state, OPS.picker, null, fetchImpl);
}

async function submitCode(state, code, { fetchImpl = fetch } = {}) {
  return call(state, OPS.submit, { code: String(code).trim() }, fetchImpl);
}

async function resendCode(state, { fetchImpl = fetch } = {}) {
  return call(state, OPS.resend, { device_id: null }, fetchImpl);
}

async function tryAnotherWay(state, { fetchImpl = fetch } = {}) {
  return call(state, OPS.another, {}, fetchImpl);
}

// Follow a redirect_uri from a mutation. Returns the last response and whether a
// sessionid landed in the jar.
async function followRedirect(state, redirectUri, { fetchImpl = fetch } = {}) {
  let url = new URL(redirectUri || '/', ORIGIN).toString();
  let last = null;
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    const response = await fetchImpl(url, {
      redirect: 'manual',
      headers: {
        'user-agent': state.userAgent,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
        referer: state.url,
        ...(state.jar.size ? { cookie: headerOf(state.jar) } : {}),
      },
      signal: AbortSignal.timeout(30000),
    });
    absorb(state.jar, response.headers);
    last = { url, status: response.status, location: response.headers.get('location') };
    if (response.status >= 300 && response.status < 400 && last.location) {
      url = new URL(last.location, ORIGIN).toString();
      if (!url.startsWith(ORIGIN)) break;
      continue;
    }
    break;
  }
  return { ...last, cookies: [...state.jar.entries()].map(([name, value]) => ({ name, value })), sessionid: state.jar.get('sessionid') || '' };
}

module.exports = {
  call,
  OPS,
  openCheckpoint,
  viewChallenge,
  viewPicker,
  submitCode,
  resendCode,
  tryAnotherWay,
  followRedirect,
  parseJsonAt,
};
