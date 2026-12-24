// Post-jailbreak handoff (LNK Loader v0.7): after the ElNino chain, ask the
// bundled stock elfldr on 127.0.0.1:9021 to download and run the Payload
// Manager NG from the LAN server (same mechanism as ElNino PR #17: GET ?uri=).
const PLDMGR_URI = 'http://192.168.178.59:8000/pldmgr-ng_v0.7.8.elf';

async function post_jailbreak_handoff() {
  logger.info('Waiting for elfldr, then requesting Payload Manager via URI handoff...');
  const handoffUrl = 'http://127.0.0.1:9021/?uri=' + encodeURIComponent(PLDMGR_URI) + '&t=' + Date.now();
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
