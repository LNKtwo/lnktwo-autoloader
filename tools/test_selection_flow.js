// The autoloader builds a single standalone index.html page carrying
// payloads/autoloader.js as a unified orchestrator. At runtime:
//   1. It probes 127.0.0.1:9021 for an active ELF loader.
//   2. It probes if the process is already jailbroken (uid 0).
//   3. ElNino firmwares (14.10/14.22/14.23) are handed off to the cached
//      ElNino mirror; every other firmware invokes Wobkot Relapse.
//   4. It dynamically executes the selected exploit via api.executePayload().
//   5. It dynamically executes autoload.js to stream autoload.elf to elfldr.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const ELNINO_FIRMWARES = ['14.10', '14.22', '14.23'];
const DEAD_FIRMWARES = ['2.50', '14.00', '11.00', '13.60'];

/* ---- installer page: frontend/installer-page/index.html ------------------- */

function loadPage(options) {
  const html = fs.readFileSync('frontend/installer-page/index.html', 'utf8');
  const code = html.match(/<script>([\s\S]*?)<\/script>/)[1]
    .replaceAll('[[VERSION_PLACEHOLDER]]', 'test-version')
    .replaceAll('[[APP_DIR_PLACEHOLDER]]', 'test-version');
  const nodes = Object.fromEntries(['status', 'repair', 'progress', 'percent', 'detail', 'progressBar', 'cacheButton', 'logContainer',
    'cacheCorruptOverlay', 'cancelRepair', 'repairMessage']
    .map(key => [key, { hidden: true, className: '', textContent: '', style: {}, focus() {},
      setAttribute(key, value) { this[key] = String(value); },
      removeAttribute(key) { delete this[key]; } }]));
  nodes.status.textContent = 'Caching content...';
  nodes.progress.hidden = false;
  nodes.percent.hidden = false;
  nodes.progress['aria-valuenow'] = '0';
  const saved = new Map(Object.entries(options.seed || {}));
  const listeners = {};
  const requests = [];
  const logRequests = [];
  let swaps = 0;
  let target;
  const sandbox = {
    URLSearchParams,
    XMLHttpRequest: function () {
      this.open = (method, path) => { this.path = path; };
      this.send = () => { logRequests.push(this); };
      this.abort = () => { this.aborted = true; };
      this.getResponseHeader = () => '42';
    },
    document: { getElementById: key => nodes[key] },
    navigator: {
      userAgent: options.fw ? 'PlayStation 5/' + options.fw : (options.ua !== undefined ? options.ua : 'Mozilla/5.0'),
    },
    localStorage: {
      getItem: key => (saved.has(key) ? saved.get(key) : null),
      setItem: (key, value) => { saved.set(key, value); },
      removeItem: key => { saved.delete(key); },
    },
    location: { search: options.search || '', pathname: '/', replace: p => { target = p; } },
    confirm: () => !!options.confirm, setTimeout: () => {},
    fetch: async (path) => {
      requests.push(path);
      if (path.endsWith('__complete__')) return { text: async () => options.incomplete ? 'wrong' : 'test-version' };
      return { ok: !options.requestFails };
    },
    applicationCache: options.noCache ? undefined : {
      UNCACHED: 0, UPDATEREADY: 4, CACHED: 5,
      status: options.status === undefined ? 4 : options.status,
      addEventListener: (event, fn) => { listeners[event] = fn; },
      swapCache() { if (this.status !== this.UPDATEREADY) throw new Error('The object is in an invalid state'); swaps++; },
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return { nodes, listeners, saved, requests, logRequests, swaps: () => swaps, target: () => target };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

/* ---- pointer page: frontend/pointer/index.html ----------------------------- */

function loadPointer(options) {
  const html = fs.readFileSync('frontend/pointer/index.html', 'utf8');
  const code = html.match(/<script>([\s\S]*?)<\/script>/)[1]
    .replaceAll('[[VERSION_PLACEHOLDER]]', 'test-version')
    .replaceAll('[[APP_DIR_PLACEHOLDER]]', 'test-version');
  const nodes = {
    panel: { className: '', hidden: true },
    status: { textContent: '', className: '' },
    detail: { textContent: '' },
    actions: { hidden: true },
    autoButton: { onclick: null, focus() {} },
  };
  let target;
  const sandbox = {
    URLSearchParams,
    document: { getElementById: key => nodes[key] },
    navigator: {
      userAgent: options.fw ? 'PlayStation 5/' + options.fw : (options.ua !== undefined ? options.ua : 'Mozilla/5.0'),
    },
    localStorage: { getItem: () => null },
    location: { search: options.search || '', pathname: '/', replace: path => { target = path; } },
    setTimeout: () => 0,
    clearTimeout: () => {},
    fetch: async () => ({ ok: true, text: async () => (options.incomplete ? 'wrong' : 'test-version') }),
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return { nodes, target: () => target };
}

/* ---- autoloader orchestrator: payloads/autoloader.js ----------------------- */

const autoloaderSrc = fs.readFileSync('payloads/autoloader.js', 'utf8');

function testSelectExploit(ua) {
  const sandbox = ua ? { navigator: { userAgent: ua } } : {};
  vm.createContext(sandbox);
  const code = `(function() {
    ${autoloaderSrc.replace('return async function', 'return selectExploit; return async function')}
  })()()`;
  return vm.runInContext(code, sandbox);
}

// Run the whole orchestrator in a browser-like sandbox (navigator + location
// stubs), the way the modular page would execute it.
async function runOrchestratorInSandbox(ua, options = {}) {
  const executed = [];
  const logs = [];
  const replaced = [];
  const memory = new Map();
  let next = 0x20000000;
  const pointer = low => ({ low: low >>> 0, hi: 0, add32(n) { return pointer(this.low + n); } });
  const api = {
    args: ['custom.elf'],
    log: async (msg, type) => { logs.push({ msg, type }); },
    p: {
      malloc: size => { const p = pointer(next); next += size; return p; },
      write1: (p, v) => { memory.set(p.low, v); },
    },
    chain: {
      syscall: async (nr) => {
        if (nr === 0x61) return pointer(10); // socket fd 10
        if (nr === 0x62) return pointer(options.elfldrRunning ? 0 : -1); // connect 9021
        if (nr === 6) return pointer(0); // close
        if (nr === 24) return pointer(options.jailbroken ? 0 : 1000); // getuid
        throw new Error('Unexpected syscall: ' + nr);
      },
    },
    executePayload: async (code, payloadArgs) => {
      executed.push({ code, payloadArgs });
      return { failed: !!options.exploitFails && executed.length === 1 };
    },
  };
  const sandbox = {
    navigator: ua ? { userAgent: ua } : undefined,
    fetch: async (url) => ({ ok: true, text: async () => '// code for ' + url,
      arrayBuffer: async () => new ArrayBuffer(8) }),
    location: { replace: p => { replaced.push(p); } },
  };
  vm.createContext(sandbox);
  const run = vm.runInContext('(function(){\n' + autoloaderSrc + '\n})()', sandbox);
  await run(api);
  return { executed, logs, replaced };
}

(async () => {
  // 1. ElNino firmwares start caching immediately on bare load without user
  //    interaction; the installer treats them as its only supported target.
  for (const fw of ELNINO_FIRMWARES) {
    const page = loadPage({ fw });
    assert(Object.keys(page.listeners).length > 0,
      fw + ': caching must start immediately without user intervention');
    assert.equal(page.nodes.progress.hidden, false);
    assert.equal(page.logRequests[0].path, '/logs?pos=0');
    assert.match(page.nodes.status.textContent,
      new RegExp('Caching offline ElNino for firmware ' + fw.replace('.', '\\.')));
  }

  // 2. Unsupported firmware refuses outright and signals /exit to the server.
  //    That includes the whole Wobkot range: Relapse is not reachable from the
  //    installer any more.
  for (const deadFw of DEAD_FIRMWARES) {
    const dead = loadPage({ fw: deadFw });
    assert.match(dead.nodes.status.textContent, /Unsupported/);
    assert.equal(Object.keys(dead.listeners).length, 0, deadFw + ': unsupported firmware must not cache');
    assert(dead.requests.includes('/exit'), 'unsupported firmware must request /exit to stop the installer daemon');
  }

  // 3. Cache completion finishes the installation and requests /install.
  for (const event of ['cached', 'noupdate', 'updateready']) {
    const page = loadPage({ fw: '14.10' });
    page.listeners[event]();
    await flush();
    assert.deepEqual(page.requests, ['/app/test-version/__complete__', '/install'],
      event + ': should install once the cache completes');
    assert.match(page.nodes.status.textContent, /Installed/);
  }

  // Successful installs clear both pending and legacy exploit keys.
  const seeded = loadPage({ fw: '14.22', seed: { wkal_exploit: 'legacy', wkal_pending: 'relapse' } });
  seeded.listeners.cached();
  await flush();
  assert.equal(seeded.saved.get('wkal_pending'), undefined, 'pending must be cleared');
  assert.equal(seeded.saved.get('wkal_exploit'), undefined, 'legacy exploit key must be cleared');

  // 4. Pointer routing: ElNino firmwares get the landing page and hand off to
  //    the cached mirror via the button; everything else refuses; the desktop
  //    preview redirects only on a complete cache.
  for (const fw of ELNINO_FIRMWARES) {
    const pElnino = loadPointer({ fw });
    await flush();
    assert.equal(pElnino.target(), undefined, fw + ' pointer must wait for the button');
    assert.match(pElnino.nodes.status.textContent, /ELNINO \+ PAYLOAD MANAGER/);
    pElnino.nodes.autoButton.onclick();
    assert.equal(pElnino.target(), '/elnino/index.html?auto=pldmgr',
      fw + ' button must open the cached ElNino mirror with auto=pldmgr');
  }

  for (const badFw of DEAD_FIRMWARES) {
    const bad = loadPointer({ fw: badFw });
    await flush();
    assert.equal(bad.target(), undefined, badFw + ' must not redirect');
    assert.match(bad.nodes.status.textContent, /Unsupported/);
  }

  const pointer = loadPointer({ ua: 'Mozilla/5.0' });
  await flush();
  assert.equal(pointer.target(), '/app/test-version/index.html');

  const pDeskFw = loadPointer({ ua: 'Mozilla/5.0', search: '?fw=14.22' });
  await flush();
  assert.equal(pDeskFw.target(), undefined, '?fw=14.22 desktop shows the landing page');
  assert.match(pDeskFw.nodes.status.textContent, /ELNINO \+ PAYLOAD MANAGER/);

  const incomplete = loadPointer({ ua: 'Mozilla/5.0', incomplete: true });
  await flush();
  assert.equal(incomplete.target(), undefined, 'Incomplete cache must not redirect');
  assert.match(incomplete.nodes.status.textContent, /incomplete/);

  // 5. Automatic exploit dispatch: ElNino firmwares hand off to the mirror,
  //    everything else (desktop, Wobkot range) stays on Wobkot Relapse.
  for (const fw of ELNINO_FIRMWARES) {
    const choice = testSelectExploit('PlayStation 5/' + fw);
    assert.equal(choice.redirect, '/elnino/index.html?auto=pldmgr',
      fw + ' must hand off to the cached ElNino mirror');
    assert.match(choice.reason, /ElNino/);
    assert.equal(choice.file, undefined);
  }
  for (const ua of ['PlayStation 5/11.00', 'PlayStation 5/13.60', 'Mozilla/5.0', undefined]) {
    const choice = testSelectExploit(ua);
    assert.equal(choice.redirect, undefined, ua + ' must not redirect');
    assert.equal(choice.file, 'payloads/relapse.js');
    assert.deepEqual([...choice.args], []);
  }

  // 6. Test the orchestrator execution flow in payloads/autoloader.js
  const AsyncFunction = (async function () {}).constructor;
  const runner = new AsyncFunction('api', autoloaderSrc);

  function makeMockApi(options = {}) {
    const executed = [];
    const logs = [];
    const memory = new Map();
    let next = 0x20000000;
    function pointer(low) {
      return { low: low >>> 0, hi: 0, add32(n) { return pointer(this.low + n); } };
    }
    return {
      executed,
      logs,
      args: ['custom.elf'],
      log: async (msg, type) => { logs.push({ msg, type }); },
      p: {
        malloc: size => { const p = pointer(next); next += size; return p; },
        write1: (p, v) => { memory.set(p.low, v); },
      },
      chain: {
        syscall: async (nr, ...args) => {
          if (nr === 0x61) return pointer(10); // socket fd 10
          if (nr === 0x62) return pointer(options.elfldrRunning ? 0 : -1); // connect 9021
          if (nr === 6) return pointer(0); // close
          if (nr === 24) return pointer(options.jailbroken ? 0 : 1000); // getuid
          throw new Error('Unexpected syscall: ' + nr);
        },
      },
      executePayload: async (code, payloadArgs) => {
        executed.push({ code, payloadArgs });
        return { failed: !!options.exploitFails && executed.length === 1 };
      },
    };
  }

  // Flow A: ELF loader already running on 9021 -> skips exploit and autoload
  {
    const api = makeMockApi({ elfldrRunning: true });
    const run = await runner(api);
    if (typeof run === 'function') await run(api);
    assert.equal(api.executed.length, 0, 'Must not execute any sub-payload if elfldr is running');
    assert(api.logs.some(l => l.msg.includes('ELF loader is already active')));
    assert(api.logs.some(l => l.msg.includes('PS5 is already jailbroken')));
  }

  // Flow B: Process is already root / jailbroken -> skips exploit and autoload
  {
    const api = makeMockApi({ elfldrRunning: false, jailbroken: true });
    const run = await runner(api);
    if (typeof run === 'function') await run(api);
    assert.equal(api.executed.length, 0, 'Must not execute any sub-payload if already jailbroken');
    assert(api.logs.some(l => l.msg.includes('Process is already jailbroken')));
    assert(api.logs.some(l => l.msg.includes('PS5 is already jailbroken')));
  }

  // Flow C: Neither -> executes Relapse, then autoload.js.
  {
    const api = makeMockApi({ elfldrRunning: false, jailbroken: false });
    // Mock global fetch for embedded files
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => ({
      ok: true,
      text: async () => '// code for ' + url,
    });
    try {
      const run = await runner(api);
      if (typeof run === 'function') await run(api);
      assert.equal(api.executed.length, 2, 'Must execute exploit then autoload.js');
      assert.match(api.executed[0].code, /relapse\.js/);
      assert.deepEqual(api.executed[0].payloadArgs, []);
      assert.match(api.executed[1].code, /code for .*?autoload\.js/);
      assert.equal(api.executed[1].payloadArgs[0], 'custom.elf');
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // A failed kernel exploit must leave autoload.js last and unexecuted.
  {
    const api = makeMockApi({ elfldrRunning: false, jailbroken: false, exploitFails: true });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async url => ({ ok: true, text: async () => '// code for ' + url });
    try {
      const run = await runner(api);
      if (typeof run === 'function') await assert.rejects(run(api), /failed; refusing/);
      assert.equal(api.executed.length, 1);
      assert.match(api.executed[0].code, /relapse\.js/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  // Flow D: an ElNino firmware inside a browser-like sandbox is redirected to
  // the cached mirror and never runs Relapse here.
  {
    const result = await runOrchestratorInSandbox('PlayStation 5/14.10');
    assert.deepEqual(result.replaced, ['/elnino/index.html?auto=pldmgr'],
      'ElNino firmwares must be handed off to the cached mirror');
    assert.equal(result.executed.length, 0, 'ElNino firmwares must not run Relapse');
    assert(result.logs.some(l => l.msg.includes('/elnino/index.html?auto=pldmgr')));
  }

  // Flow E: a Wobkot-range firmware inside a browser-like sandbox keeps the
  // Relapse + autoload chain.
  {
    const result = await runOrchestratorInSandbox('PlayStation 5/11.00');
    assert.equal(result.replaced.length, 0, 'Wobkot firmwares must not redirect');
    assert.equal(result.executed.length, 2, 'Relapse then autoload.js');
    assert.match(result.executed[0].code, /relapse\.js/);
    assert.match(result.executed[1].code, /code for .*?autoload\.js/);
  }

  // 7. Modular AppCache build architecture:
  const makefile = fs.readFileSync('Makefile', 'utf8');
  assert(makefile.includes('build/autoloader'),
    'Makefile must stage the modular autoloader');
  assert(!makefile.includes('build/autoloader/$$chain.html'),
    'Makefile should not build separate chain pages');

  // The ElNino mirror only sends Payload Manager for an explicit landing-page
  // request (?auto=pldmgr); ElNino itself has no secondary PM button.
  const elninoMain = fs.readFileSync('third_party/elnino/src/main.js', 'utf8');
  assert(elninoMain.includes('/(?:\\?|&)auto=pldmgr\\b/.test(window.location.search)'),
    'the mirror must gate the PM handoff behind an explicit ?auto=pldmgr request');
  assert(elninoMain.includes("await load_script('src/post-jailbreak.js');"));
  assert(elninoMain.includes('await post_jailbreak_handoff();'));
  assert(fs.existsSync('third_party/elnino/src/firmware/offsets/14.10.js'),
    'the mirror must carry the dump-verified 14.10 offsets');

  // 8. The server holds no selection state, gates the manifest per request and
  // parses firmware versions as integers (no float equality).
  const httpServer = fs.readFileSync('src/http_server.c', 'utf8');
  for (const gone of ['selected_exploit', 'active_exploit', '# selected exploit']) {
    assert(!httpServer.includes(gone), 'src/http_server.c still references ' + gone);
  }
  assert(!/^static atomic_int .*exploit/m.test(httpServer),
    'the server must not keep a remembered choice');
  assert(!/[0-9]+\.[0-9]+f\s*[=!<>]/.test(httpServer),
    'firmware comparisons must not use float literals');
  for (const present of [
    'static int firmware_supported(struct MHD_Connection *conn) {',
    'return (fw >= 300 && fw <= 1360) || fw == 1410 || fw == 1422 || fw == 1423;',
    'int cache_allowed = firmware_supported(conn);',
    'if (entry_page && !cache_allowed) {',
  ]) {
    assert(httpServer.includes(present),
      'src/http_server.c should still gate the manifest per request: ' + present);
  }

  console.log('Selection flow passed: ElNino hand-off dispatch, orchestrator-first/autoload-last execution, and one modular index page.');
})().catch(error => { console.error(error); process.exitCode = 1; });
