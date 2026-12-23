// Post-jailbreak handoff (LNKtwo autoloader): wait for the patched elfldr on
// 127.0.0.1:9021, then ask it to load the Payload Manager from the LAN server.
//
// The bundled elfldr is the stock ElNino one: it accepts raw ELF streams, http
// URIs or a plain HTTP GET with ?uri=<url> on 9021 (socksrv.c payload_readhttp).
// It has NO /__wkal_handoff endpoint, so the browser POST handoff cannot work
// against it. Instead we send a GET with ?uri= pointing at the .59 payload
// server; the elfldr pulls the ELF itself (sceHttp) and spawns it.
const PLDMGR_URI = 'http://192.168.178.59:8000/pldmgr-ng_v0.7.8.elf';

async function post_jailbreak_handoff() {
  logger.info('Waiting for elfldr, then requesting Payload Manager via URI handoff...');
  const handoffUrl = 'http://127.0.0.1:9021/?uri=' + encodeURIComponent(PLDMGR_URI);
  let handoff = null;
  for (let attempt = 0; attempt < 120 && !handoff; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      handoff = await fetch(handoffUrl);
    } catch (error) {
      logger.info('elfldr not up yet (' + (attempt + 1) + '/120)...');
    }
  }
  if (!handoff) throw new Error('elfldr handoff failed: not reachable after 120s');
  if (!handoff.ok) throw new Error('elfldr returned HTTP ' + handoff.status);
  logger.info('Payload Manager requested via elfldr URI handoff: ' + PLDMGR_URI);
}

post_jailbreak_handoff();
