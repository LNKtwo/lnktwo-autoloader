// Post-jailbreak handoff (LNK Loader v1.3): fully offline.
//
// The Payload Manager ELF is pre-fetched from AppCache BEFORE the exploit
// (window.PLDMGR_PREFETCH) and sent to elfldr via native BSD socket syscalls
// as an HTTP POST to /__wkal_handoff.
//
// CONSTRAINTS after FontRanges exploit:
//   - NO fetch()        → allocates on corrupted WebKit heap → crash
//   - NO load_script()  → createElement/appendChild on corrupted heap → crash
//   - NO logger.info()  → DOM write on corrupted heap → crash
//   - Arena limit ~64KB → ELF must be sent in chunks (arena_mark/release per chunk)
//
// The ELF is streamed in 16 KB chunks so each arena allocation fits comfortably.

var ELFLDR_PORT      = 9021;
var HANDOFF_RETRIES  = 60;
var HANDOFF_DELAY_MS = 500;
var SEND_CHUNK_SIZE  = 0x4000; // 16 KB — fits in the 64 KB arena with room to spare

// ---- low-level chunked TCP send (native syscalls, no heap) ----

function _wkal_write_chunk(fd, bytes) {
  var cm = arena_mark();
  try {
    var buf = malloc(bytes.length);
    write_buffer(buf, bytes);
    var off = 0;
    while (off < bytes.length) {
      var w = native_syscall(SYSCALL.write, [fd, buf + off, bytes.length - off]);
      if (w <= 0n) throw new Error('write failed');
      off += Number(w);
    }
  } finally {
    arena_release(cm);
  }
}

function _wkal_send_post(elfBytes) {
  var header = 'POST /__wkal_handoff HTTP/1.0\r\n'
    + 'Host: 127.0.0.1:' + ELFLDR_PORT + '\r\n'
    + 'Content-Type: application/octet-stream\r\n'
    + 'Content-Length: ' + elfBytes.length + '\r\n'
    + 'Connection: close\r\n\r\n';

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

      // Send HTTP headers (small, fits in arena)
      _wkal_write_chunk(fd, new TextEncoder().encode(header));

      // Stream ELF body in 16 KB chunks
      var offset = 0;
      while (offset < elfBytes.length) {
        var len = Math.min(SEND_CHUNK_SIZE, elfBytes.length - offset);
        _wkal_write_chunk(fd, elfBytes.subarray(offset, offset + len));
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
