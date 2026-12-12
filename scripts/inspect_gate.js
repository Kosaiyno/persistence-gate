const path = require('path');
const fs = require('fs');
const { createClient, chains } = require('genlayer-js');

// Read-only. Prints the stored state of one gate so a revert can be explained
// from what is actually on chain instead of from a guess.
const root = path.join(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(root, 'deploy', 'contracts.json'), 'utf8'));
const results = JSON.parse(fs.readFileSync(path.join(root, 'deploy', 'demo_results.json'), 'utf8'));
const chain = chains[config.networkKey || 'studionet'];
const client = createClient({ chain });

const name = process.argv[2] || 'max_interval_resets';
const row = results[name];
if (!row) throw new Error(`No case named ${name} in demo_results.json`);

(async () => {
  const raw = await client.readContract({
    address: config.PersistenceGate.address,
    functionName: 'get_gate',
    args: [row.gateId]
  });
  const gate = JSON.parse(String(raw));
  const now = Math.floor(Date.now() / 1000);
  const last = Number(gate.last_check_at || 0);
  console.log(JSON.stringify({
    case: name,
    gateId: row.gateId,
    status: gate.status,
    streak: gate.streak,
    last_verdict: gate.last_verdict,
    pending_check_id: gate.pending_check_id,
    last_evidence_url: gate.last_evidence_url,
    min_interval: gate.min_interval,
    max_interval: gate.max_interval,
    last_check_at: last,
    last_check_at_iso: last ? new Date(last * 1000).toISOString() : null,
    local_now: now,
    local_now_iso: new Date(now * 1000).toISOString(),
    seconds_since_last_check_by_local_clock: last ? now - last : null,
    history_tail: (gate.history || []).slice(-3)
  }, null, 2));
})().catch(error => {
  console.error('FAILED', error?.message || error);
  process.exit(1);
});
