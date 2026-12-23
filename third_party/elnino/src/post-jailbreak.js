// Post-jailbreak handoff (LNKtwo autoloader): wait for the patched elfldr on
// 127.0.0.1:9021, then POST the cached pldmgr ELF to its browser handoff
// endpoint. Restores the auto=pldmgr flow that the current public ElNino main
// no longer ships.
const PLDMGR_ELF = 'payloads/pldmgr_v0.6.6.elf';

async function post_jailbreak_handoff() {
  logger.info('Waiting for elfldr, then loading the cached Payload Manager...');
  const response = await fetch(PLDMGR_ELF);
  if (!response.ok) throw new Error('pldmgr ELF fetch failed: HTTP ' + response.status);
  const bytes = new Uint8Array(await response.arrayBuffer());
  let handoff = null;
  for (let attempt = 0; attempt < 30 && !handoff; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      handoff = await fetch('http://127.0.0.1:9021/__wkal_handoff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: bytes,
      });
    } catch (error) {
      logger.info('elfldr not up yet (' + (attempt + 1) + '/30)...');
    }
  }
  if (!handoff) throw new Error('elfldr handoff failed: not reachable after 30s');
  if (!handoff.ok) throw new Error('elfldr returned HTTP ' + handoff.status);
  logger.info('Payload Manager sent to elfldr (' + bytes.length + ' bytes).');
}

post_jailbreak_handoff();
