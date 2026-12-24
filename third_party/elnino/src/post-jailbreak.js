// Post-jailbreak handoff (LNK Loader v1.4): fully offline.
//
// The Payload Manager ELF is pre-fetched from AppCache BEFORE the exploit
// (window.PLDMGR_PREFETCH) and sent to elfldr via native BSD socket syscalls
// as an HTTP POST to /__wkal_handoff.
//
// CONSTRAINTS after FontRanges exploit:
//   - NO fetch()           → allocates on corrupted WebKit heap → crash
//   - NO load_script()     → createElement/appendChild on corrupted heap → crash
//   - NO logger.info()     → DOM write on corrupted heap → crash
//   - NO new TextEncoder() → JS object on corrupted heap → crash
//   - NO .subarray()       → creates TypedArray view on corrupted heap → crash
//   - Arena limit ~64KB    → ELF must be sent in chunks (arena_mark/release per chunk)
//
// The HTTP header is pre-encoded before the exploit (window.PLDMGR_HEADER).
// The ELF is streamed in 16 KB chunks so each arena allocation fits.
// Chunks are written byte-by-byte from the original array (no subarray).

var ELFLDR_PORT      = 9021;
var HANDOFF_RETRIES  = 60;
var HANDOFF_DELAY_MS = 500;
var SEND_CHUNK_SIZE  = 0x4000; // 16 KB — fits in the 64 KB arena with room to spare

// ---- low-level chunked TCP send (native syscalls, no heap alloc) ----

// Writes `len` bytes starting at `src[srcOff]` into the arena and sends them.
// No .subarray() — reads byte-by-byte from the original Uint8Array.
function _wkal_write_chunk(fd, src, srcOff, len) {
  var cm = arena_mark();
  try {
    var buf = malloc(len);
    for (var i = 0; i < len; i++) {
      write8(buf + i, src[srcOff + i]);
    }
    var off = 0;
    while (off < len) {
      var w = native_syscall(SYSCALL.write, [fd, buf + off, len - off]);
      if (w <= 0n) throw new Error('write failed');
      off += Number(w);
    }
  } finally {
    arena_release(cm);
  }
}

function _wkal_send_post(elfBytes) {
  var headerBytes = window.PLDMGR_HEADER;
  if (!headerBytes || headerBytes.length < 10) {
    throw new Error('PLDMGR_HEADER not set — header must be pre-encoded before exploit');
  }

  var mark = arena_mark();
  try {
    // Build sockaddr_in for 127.0.0.1:<ELFLDR_PORT>
    var sockaddr = malloc(16);
    write64(sockaddr, 0);
    write64(sockaddr + 8, 0);
    write8(sockaddr, 16);                    // sin_len
    write8(sockaddr + 1, AF_INET);           // sin_family
    write16(sockaddr + 2, ((ELFLDR_PORT & 0xff) << 8) | ((ELFLDR_PORT >> 8) & 0xff));
    write32(sockaddr + 4, (127 | (0 << 8) | (0 << 16) | (1 << 24)) >>> 0);

    var fd = native_syscall(SYSCALL.socket, [AF_INET, SOCK_STREAM, 0]);
    if (fd < 0n) throw new Error('socket failed');

    try {
      var opt = malloc(4);
      write32(opt, 1);
      native_syscall(SYSCALL.setsockopt, [fd, SOL_SOCKET, SO_NOSIGPIPE, opt, 4]);

      var r = native_syscall(SYSCALL.connect, [fd, sockaddr, 16]);
      if (r < 0n) throw new Error('connect failed');

      // Send HTTP header (pre-encoded, small, fits in one arena chunk)
      _wkal_write_chunk(fd, headerBytes, 0, headerBytes.length);

      // Stream ELF body in 16 KB chunks — no subarray, no JS heap alloc
      var offset = 0;
      while (offset < elfBytes.length) {
        var len = Math.min(SEND_CHUNK_SIZE, elfBytes.length - offset);
        _wkal_write_chunk(fd, elfBytes, offset, len);
        offset += len;
      }
    } finally {
      native_syscall(SYSCALL.close, [fd]);
    }
  } finally {
    arena_release(mark);
  }
}

// ---- public entry point ----

async function post_jailbreak_handoff() {
  var elfBytes = window.PLDMGR_PREFETCH;
  if (!elfBytes || elfBytes.length < 4) {
    throw new Error('Payload Manager ELF not pre-fetched. '
      + 'Is payloads/pldmgr-ng_v0.7.8.elf in the AppCache?');
  }

  var success = false;
  for (var attempt = 0; attempt < HANDOFF_RETRIES && !success; attempt++) {
    await new Promise(function (resolve) { setTimeout(resolve, HANDOFF_DELAY_MS); });
    try {
      _wkal_send_post(elfBytes);
      success = true;
    } catch (e) {
      // elfldr not ready yet — retry
    }
  }
  if (!success) {
    throw new Error('elfldr handoff failed: not reachable after '
      + (HANDOFF_RETRIES * HANDOFF_DELAY_MS / 1000) + 's');
  }
}
