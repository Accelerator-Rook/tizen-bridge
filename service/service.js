// Claude Bridge - TizenBrew service module.
// Runs inside TizenBrew's Node service (vm context with `require` and `tizen`).
// Every handler is wrapped so a bad request can never crash TizenBrew's service process.
var PORT = 8765;
var DATA_DIR = '/home/owner/share/claude-bridge';
var TOKEN_FILE = DATA_DIR + '/token';
var PAIR_WINDOW_MS = 10 * 60 * 1000;   // pairing only possible this long after (re)arming

var http = require('http');
var fs = require('fs');
var crypto = require('crypto');
var url = require('url');

var state = {
  started: new Date().toISOString(),
  token: null,
  pairOpenUntil: 0,
  pairedFrom: null,
  listening: false,
  errors: []
};

function note(msg) {
  state.errors.push(new Date().toISOString() + ' ' + msg);
  if (state.errors.length > 30) state.errors.shift();
}

function loadOrCreateToken() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { note('mkdir: ' + e.code); }
  try {
    state.token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (state.token) { state.pairOpenUntil = 0; return; }
  } catch (e) { /* no token yet */ }
  armPairing();
}

// New token + open a pairing window. Old token stops working immediately.
function armPairing() {
  state.token = crypto.randomBytes(24).toString('hex');
  state.pairedFrom = null;
  state.pairOpenUntil = Date.now() + PAIR_WINDOW_MS;
  try { fs.writeFileSync(TOKEN_FILE, state.token, { mode: 384 }); } catch (e) { note('write token: ' + e.code); }
}

function isLoopback(req) {
  var a = (req.socket && req.socket.remoteAddress) || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function send(res, code, obj, noCors) {
  if (res.headersSent) return;   // a second writeHead would throw outside any try (timer/promise callback) and kill the service
  var body;
  try { body = JSON.stringify(obj, null, 1); } catch (e) { body = JSON.stringify({ error: 'unserializable: ' + e.message }); }
  var headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (!noCors) {
    headers['Access-Control-Allow-Origin'] = '*';
    headers['Access-Control-Allow-Headers'] = '*';
    headers['Access-Control-Allow-Private-Network'] = 'true';
  }
  res.writeHead(code, headers);
  res.end(body);
}

// cb runs from a stream event, outside the try in createServer, so it is wrapped here.
// It runs at most once, and not at all for an oversized or aborted body.
function readBody(req, res, cb) {
  var data = '';
  var done = false;
  req.setEncoding('utf8');
  req.on('data', function (c) {
    if (done) return;
    data += c;
    if (data.length > 1e6) { done = true; send(res, 413, { error: 'body too large' }); req.destroy(); }
  });
  req.on('end', function () {
    if (done) return;
    done = true;
    try { cb(data); }
    catch (e) { note('body handler: ' + e.message); try { send(res, 500, { error: e.message }); } catch (e2) {} }
  });
  req.on('error', function () { done = true; });
}

function authed(req) {
  var h = String(req.headers['authorization'] || '');
  if (!state.token) return false;
  var want = 'Bearer ' + state.token;
  if (typeof crypto.timingSafeEqual !== 'function' || typeof Buffer.from !== 'function') return h === want;   // very old Node
  var a = Buffer.from(h), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Safe-ish serializer for eval results (handles cycles, functions, errors).
function toPlain(v, depth) {
  depth = depth || 0;
  if (v === null || v === undefined) return v === undefined ? '[undefined]' : null;
  var t = typeof v;
  if (t === 'string' || t === 'number' || t === 'boolean') return v;
  if (t === 'function') return '[function ' + (v.name || 'anonymous') + ']';
  // toString check too: errors from the outer realm (TizenBrew's Function) fail instanceof here,
  // and their message/stack are not enumerable, so they used to serialize as {}.
  if (v instanceof Error || Object.prototype.toString.call(v) === '[object Error]') return { error: v.name, message: v.message, stack: String(v.stack || '').split('\n').slice(0, 5) };
  if (depth > 4) return '[depth limit]';
  if (Array.isArray(v)) return v.slice(0, 200).map(function (x) { return toPlain(x, depth + 1); });
  var out = {};
  var keys = [];
  try { for (var k in v) keys.push(k); } catch (e) { return '[unenumerable]'; }
  keys.slice(0, 200).forEach(function (k) {
    try { out[k] = toPlain(v[k], depth + 1); } catch (e) { out[k] = '[threw: ' + e.message + ']'; }
  });
  return out;
}

// TizenBrew copies the outer realm's eval/Function into the sandbox, so a plain eval
// would not see this context's `tizen`/`require`. Pass them in explicitly instead.
var CTX = {
  tizen: (typeof tizen !== 'undefined') ? tizen : undefined,
  require: require,
  process: process,
  state: state,
  store: {}            // scratch space that persists between /eval calls
};
function runCode(code) {
  var names = ['tizen', 'require', 'process', 'state', 'store'];
  var vals = names.map(function (n) { return CTX[n]; });
  var fn;
  try { fn = Function.apply(null, names.concat(['return (' + code + '\n);'])); }   // expression form
  catch (e) { fn = Function.apply(null, names.concat([code])); }                 // statement form (use `return`)
  return fn.apply(null, vals);
}

// v0.1.0's all-in-one /caps took down the whole TizenBrew service process on the TV
// (suspected: touching native `tizen` bindings). /caps now covers only pure-JS checks;
// sdb and the tizen surface get probed one at a time via /eval (/exec is disabled).
function capabilities(done) {
  var caps = {
    node: process.version,
    platform: process.platform + ' ' + process.arch,
    uid: typeof process.getuid === 'function' ? process.getuid() : '?',
    tizenType: typeof CTX.tizen,
    memoryMB: null
  };
  try { var os = require('os'); caps.memoryMB = { total: Math.round(os.totalmem() / 1048576), free: Math.round(os.freemem() / 1048576) }; } catch (e) {}
  done(caps);
}

function capabilitiesFullUnsafe(done) {
  var caps = {
    node: process.version,
    platform: process.platform + ' ' + process.arch,
    uid: typeof process.getuid === 'function' ? process.getuid() : '?',
    memoryMB: null,
    modules: {},
    tizen: null
  };
  try { var os = require('os'); caps.memoryMB = { total: Math.round(os.totalmem() / 1048576), free: Math.round(os.freemem() / 1048576) }; } catch (e) {}
  ['child_process', 'net', 'dgram', 'dns', 'zlib', 'crypto', 'https'].forEach(function (m) {
    try { require(m); caps.modules[m] = 'ok'; } catch (e) { caps.modules[m] = 'missing: ' + e.message; }
  });
  try {
    if (typeof tizen === 'undefined' || !tizen) caps.tizen = 'undefined';
    else {
      caps.tizen = {};
      Object.keys(tizen).forEach(function (k) {
        try { caps.tizen[k] = tizen[k] && typeof tizen[k] === 'object' ? Object.keys(tizen[k]).slice(0, 40) : typeof tizen[k]; }
        catch (e) { caps.tizen[k] = 'threw: ' + e.message; }
      });
    }
  } catch (e) { caps.tizen = 'threw: ' + e.message; }

  var pending = 2;
  function fin() { if (--pending === 0) done(caps); }

  // Can we run programs?
  try {
    require('child_process').exec('id; uname -a', { timeout: 5000 }, function (err, out, errOut) {
      caps.exec = err ? { ok: false, error: err.message, stderr: String(errOut || '') } : { ok: true, stdout: String(out).trim() };
      fin();
    });
  } catch (e) { caps.exec = { ok: false, error: e.message }; fin(); }

  // Is the local developer bridge (sdb) reachable from here?
  try {
    var s = require('net').connect({ host: '127.0.0.1', port: 26101 });
    var settled = false;
    function end(v) { if (!settled) { settled = true; caps.sdb26101 = v; try { s.destroy(); } catch (e) {} fin(); } }
    s.setTimeout(2000, function () { end('timeout'); });
    s.on('connect', function () { end('open'); });
    s.on('error', function (e) { end('error: ' + e.code); });
  } catch (e) { caps.sdb26101 = 'threw: ' + e.message; fin(); }
}

function handle(req, res) {
  var u = url.parse(req.url, true);
  var p = u.pathname;

  if (req.method === 'OPTIONS') { send(res, 204, {}); return; }

  // ---- loopback-only endpoints (used by the on-TV app page) ----
  if (p === '/local/status') {
    if (!isLoopback(req)) { send(res, 403, { error: 'loopback only' }); return; }
    send(res, 200, {
      started: state.started, port: PORT, listening: state.listening,
      pairingOpen: Date.now() < state.pairOpenUntil,
      pairingSecondsLeft: Math.max(0, Math.round((state.pairOpenUntil - Date.now()) / 1000)),
      pairedFrom: state.pairedFrom, errors: state.errors.slice(-5)
    });
    return;
  }
  if (p === '/local/arm') {
    if (!isLoopback(req)) { send(res, 403, { error: 'loopback only' }); return; }
    armPairing();
    send(res, 200, { ok: true, pairingSecondsLeft: PAIR_WINDOW_MS / 1000 });
    return;
  }

  // ---- unauthenticated ----
  if (p === '/' || p === '/health') {
    send(res, 200, { name: 'claude-bridge', version: '0.1.2', pairingOpen: Date.now() < state.pairOpenUntil });
    return;
  }
  if (p === '/pair') {
    if (Date.now() >= state.pairOpenUntil) { send(res, 403, { error: 'pairing closed - open Claude Bridge on the TV and press RED to re-arm' }); return; }
    state.pairOpenUntil = 0;   // one claim per arming
    state.pairedFrom = req.socket.remoteAddress;
    // No CORS on the token: otherwise any web page (in the TV's browser, or on a LAN PC) could read it.
    send(res, 200, { token: state.token }, true);
    return;
  }

  // ---- authenticated ----
  if (!authed(req)) { send(res, 401, { error: 'unauthorized' }); return; }

  if (p === '/caps') { capabilities(function (c) { send(res, 200, c); }); return; }

  if (p === '/exec') {
    // Spawning a child process kills TizenBrew's whole service process on Tizen 5.5 (confirmed 2026-11-23).
    send(res, 410, { error: 'disabled: spawning processes crashes the TizenBrew service on this TV' });
    return;
  }
  if (p === '/exec-unsafe' && req.method === 'POST') {
    readBody(req, res, function (body) {
      var cmd = '';
      var timeout = 15000;
      try { var j = JSON.parse(body); cmd = String(j.cmd || ''); if (j.timeout) timeout = Math.min(120000, +j.timeout); } catch (e) { cmd = body; }
      if (!cmd) { send(res, 400, { error: 'no cmd' }); return; }
      try {
        require('child_process').exec(cmd, { timeout: timeout, maxBuffer: 2 * 1024 * 1024 }, function (err, out, errOut) {
          send(res, 200, { code: err ? (err.code === undefined ? null : err.code) : 0, killed: !!(err && err.killed), stdout: String(out || ''), stderr: String(errOut || '') });
        });
      } catch (e) { send(res, 500, { error: e.message }); }
    });
    return;
  }

  if (p === '/eval' && req.method === 'POST') {
    readBody(req, res, function (body) {
      var code = '';
      try { code = String(JSON.parse(body).code || ''); } catch (e) { code = body; }
      var result;
      try { result = runCode(code); } catch (e) { send(res, 200, { ok: false, result: toPlain(e) }); return; }
      if (result && typeof result.then === 'function') {
        var t = setTimeout(function () { send(res, 200, { ok: false, result: 'promise timeout 30s' }); t = null; }, 30000);
        result.then(function (v) { if (t) { clearTimeout(t); send(res, 200, { ok: true, result: toPlain(v) }); } },
                    function (e) { if (t) { clearTimeout(t); send(res, 200, { ok: false, result: toPlain(e) }); } });
      } else send(res, 200, { ok: true, result: toPlain(result) });
    });
    return;
  }

  send(res, 404, { error: 'not found' });
}

function start() {
  loadOrCreateToken();
  var server = http.createServer(function (req, res) {
    try { handle(req, res); }
    catch (e) { note('handler: ' + e.message); try { send(res, 500, { error: e.message }); } catch (e2) {} }
  });
  server.on('error', function (e) {
    note('server: ' + (e.code || e.message));
    // EADDRINUSE means an earlier instance is still serving; leave it alone.
  });
  server.listen(PORT, '0.0.0.0', function () { state.listening = true; });
}

try { start(); } catch (e) { note('start: ' + e.message); }
module.exports = { state: state };
