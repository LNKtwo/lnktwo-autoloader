//#region Errors
window.onerror = function (message, source, line, column, error) {
  let msg = message;

  if (error && error.stack) {
    msg += `\n${error.stack}`;
  } else {
    msg += `\n@${source}:${line}:${column}`;
  }

  logger.error(msg);
  return true;
};

window.onunhandledrejection = function (event) {
  const err = event.reason;

  let msg = err && err.message ? err.message : String(err);

  if (err && err.stack) {
    msg += `\n${err.stack}`;
  }

  logger.error(msg);
};
//#endregion

//#region Loader
const LOAD_TIMEOUT_MS = 15000;
const CACHE_TAG = String(Date.now());

// Base URL for the rest of the src/ chain. Derived from where main.js itself
// was loaded from, so if index.html fell back to the GitHub Pages copy of
// main.js, its dependencies are pulled from the same origin rather than from
// the (possibly broken) host the page is served on.
const CHAIN_BASE = (function () {
  const self = document.currentScript && document.currentScript.src;
  // Strip the trailing "src/main.js" (and any query string) to get the root
  // that contains the src/ directory.
  const m = self && self.match(/^(.*\/)src\/main\.js(?:\?.*)?$/);
  return m ? m[1] : '';
})();

function load_script(src) {
  if (CHAIN_BASE && src.indexOf('://') === -1) {
    src = CHAIN_BASE + src;
  }
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timeout loading script: ${src}`));
    }, LOAD_TIMEOUT_MS);

    function cleanup() {
      clearTimeout(timer);
      script.onload = null;
      script.onerror = null;
      script.remove();
    }

    // Offline-safe: no cache-busting — the autoloader AppCache matches plain
    // paths only, and cache-busted URLs bypass it when the origin is dead.
    script.src = src;
    script.onload = () => {
      cleanup();
      resolve();
    };
    script.onerror = () => {
      cleanup();
      reject(new Error(`Failed to load script: ${src}`));
    };

    document.head.appendChild(script);
  });
}
//#endregion

//#region Bootstrap
async function main() {
  await load_script('src/core.js');
  logger.init();

  version.init();

  await load_script('src/firmware/supported.js');

  if (version.console !== 5) throw new Error(`Unsupported console ${version.console}`);

  // Autodetect firmware, show it under the brand, and gate on the supported list.
  const fw_supported =
    typeof SUPPORTED_FIRMWARES !== 'undefined' && SUPPORTED_FIRMWARES.indexOf(FW_VERSION) !== -1;
  show_firmware(FW_VERSION, fw_supported);

  if (!fw_supported) {
    const list =
      typeof SUPPORTED_FIRMWARES !== 'undefined' ? SUPPORTED_FIRMWARES.join(', ') : '(none)';
    logger.info(`Firmware ${FW_VERSION} is not supported by ElNino.`);
    logger.info(`Supported firmwares: ${list}.`);
    set_status('Unsupported firmware');
    return;
  }

  logger.info(`Detected PS5 firmware ${FW_VERSION} — supported.`);

  // Offline AppCache: sync XHR in boot.js is not served from the AppCache by
  // this WebKit, so pre-fetch the elfldr bytes asynchronously (async fetches
  // ARE served) and hand them to boot.js via a global.
  try {
    const elfResp = await fetch('elfldr.elf');
    if (elfResp.ok) {
      const elfBytes = new Uint8Array(await elfResp.arrayBuffer());
      if (elfBytes.length > 0x1000 && elfBytes[0] === 0x7f && elfBytes[1] === 0x45 && elfBytes[2] === 0x4c && elfBytes[3] === 0x46) {
        window.P12_ELFDR_PREFETCH = elfBytes;
        logger.info('elfldr.elf pre-fetched (' + elfBytes.length + ' bytes) for offline boot.');
      }
    }
  } catch (ignore) {}

  // Offline mode: pre-fetch Payload Manager ELF from AppCache before the
  // exploit corrupts the heap.  Stored in a global for post-jailbreak.js.
  if (/(?:\?|&)auto=pldmgr\b/.test(window.location.search)) {
    try {
      const pldResp = await fetch('payloads/pldmgr-ng_v0.7.8.elf');
      if (pldResp.ok) {
        const pldBytes = new Uint8Array(await pldResp.arrayBuffer());
        if (pldBytes.length > 4 && pldBytes[0] === 0x7f && pldBytes[1] === 0x45
            && pldBytes[2] === 0x4c && pldBytes[3] === 0x46) {
          window.PLDMGR_PREFETCH = pldBytes;

          // Pre-encode the HTTP header while the heap is still intact.
          var hdr = 'POST /__wkal_handoff HTTP/1.0\r\n'
            + 'Host: 127.0.0.1:9021\r\n'
            + 'Content-Type: application/octet-stream\r\n'
            + 'Content-Length: ' + pldBytes.length + '\r\n'
            + 'Connection: close\r\n\r\n';
          window.PLDMGR_HEADER = new TextEncoder().encode(hdr);

          logger.info('Payload Manager pre-fetched (' + pldBytes.length + ' bytes).');
        }
      }
    } catch (ignore) {}
  }

  await load_script(`src/firmware/offsets/${FW_VERSION}.js`);
  if (typeof OFFSETS === 'undefined' || OFFSETS.firmware !== FW_VERSION) {
    throw new Error(`Offsets do not match firmware ${FW_VERSION}`);
  }
  if (OFFSETS.calibrated === false) {
    logger.info(`offsets: placeholder values for ${FW_VERSION}`);
  }
  await load_script(`src/firmware/calibration/${FW_VERSION}.js`);
  if (typeof GEOMETRY === 'undefined' || GEOMETRY.firmware !== FW_VERSION) {
    throw new Error(`Calibration does not match firmware ${FW_VERSION}`);
  }
  if (!GEOMETRY.calibrated) {
    logger.info(`geometry: placeholder values for ${FW_VERSION}`);
  }
  await load_script('src/firmware/impl.js');
  await load_script('src/webkit/arw.js');
  const bootScript = /(?:\?|&)(?:full|debug|slow)=1\b/.test(window.location.search)
 ? 'src/native/boot.original.js'
 : 'src/native/boot.fast.js';
 await load_script(bootScript);
  await load_script('src/native/rop.js');
  await load_script('src/native/call.js');
  await load_script('src/native/arena.js');
  await load_script('src/userland.js');
  await load_script('src/post-jailbreak.js');
  await load_script('src/webkit/fontranges-entry.js');

  const result = await fontranges_main();

  // Heap is now corrupted. Disable global error handlers that would call
  // logger.error() → createElement/appendChild on the corrupted heap.
  window.onerror = function () { return true; };
  window.onunhandledrejection = function (e) { e.preventDefault(); };

  if (!result.ok) {
    // Exploit failed — heap may or may not be corrupted. No DOM write here;
    // the error is already reported via beacon() inside settle().
    return;
  }

  show_success();

  // LNKtwo autoloader: hand the cached Payload Manager ELF to the patched
  // elfldr on 9021 when the landing button requested it (?auto=pldmgr).
  if (/(?:\?|&)auto=pldmgr\b/.test(window.location.search)) {
    await post_jailbreak_handoff().catch(function () {});
  }
  // logger.info removed: DOM write after FontRanges exploit crashes the heap.
}
//#endregion

//#region Firmware UI
// Shows the autodetected firmware under the brand line and colours it by support.
function show_firmware(fw, supported) {
  try {
    const el = document.getElementById('fw-detect');
    if (!el) return;
    el.textContent = `PS5 firmware ${fw} — ${supported ? 'supported' : 'not supported'}`;
    el.classList.remove('fw-ok', 'fw-bad');
    el.classList.add(supported ? 'fw-ok' : 'fw-bad');
    el.hidden = false;
  } catch (ignore) {}
}

// Updates the console status pill (e.g. "Ready" -> "Unsupported firmware").
function set_status(text) {
  try {
    const t = document.getElementById('status-text');
    if (t) t.textContent = text;
  } catch (ignore) {}
}

// Shown once when the chain succeeds: a success banner at the bottom (the green
// twin of the red restart banner) telling the user the jailbreak is done.
function show_success() {
  try {
    const el = document.getElementById('success-banner');
    if (el) {
      // textContent: kein HTML-Parsing, kein neuer DOM-Node
      // auf dem korrumpierten WebKit-Heap.
      el.textContent = '\uD83C\uDFC4 Jailbreak complete! ElNino rode the wave all the way in \u2014 your PS5 is yours now. Go have some fun. \uD83E\uDD19';
      el.hidden = false;
    }
    set_status('Jailbroken');
  } catch (ignore) {}
}
//#endregion

// Errors are reported by the global handlers (disabled after the exploit);
// swallow rejections here so no logger.error DOM write can happen post-exploit.
main().catch(function () {});
