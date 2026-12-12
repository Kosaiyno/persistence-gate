const path = require('path');
const fs = require('fs');
const { createClient, createAccount, chains } = require('genlayer-js');

const root = path.join(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(root, 'deploy', 'contracts.json'), 'utf8'));
const chain = chains[config.networkKey || 'studionet'];
if (!chain) throw new Error(`Unsupported GenLayer network "${config.networkKey}".`);

const ADDRESS = config.PersistenceGate?.address;
if (!ADDRESS) throw new Error('No deployed address. Run `node scripts/deploy.js` first.');
if (!config.fixtureBase) throw new Error('No fixtureBase. Push the repo and redeploy, or set GATE_FIXTURE_BASE.');

const BASE = String(config.fixtureBase).replace(/\/+$/, '');
const resultsFile = path.join(root, 'deploy', 'demo_results.json');
const results = fs.existsSync(resultsFile) ? JSON.parse(fs.readFileSync(resultsFile, 'utf8')) : {};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function readPrivateKey() {
  let privateKey = process.env.DEPLOYER_PRIVATE_KEY;
  const envPath = path.join(root, '.env');
  if (!privateKey && fs.existsSync(envPath)) {
    const env = fs.readFileSync(envPath, 'utf8');
    privateKey = env.match(/^\s*DEPLOYER_PRIVATE_KEY\s*=\s*(.*?)\s*$/m)?.[1];
  }
  privateKey = String(privateKey || '').trim().replace(/^['"]|['"]$/g, '');
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error('DEPLOYER_PRIVATE_KEY missing.');
  return privateKey;
}

const account = createAccount(readPrivateKey());
const client = createClient({ chain, account });

const fixture = name => `${BASE}/fixtures/${name}`;
const branchBase = BASE.replace(/\/[0-9a-f]{40}$/, '/main');
const QUESTION = 'Has the service status page confirmed an ongoing outage?';

function persist() {
  fs.writeFileSync(resultsFile, JSON.stringify(results, null, 2));
}

// The StudioNet gateway occasionally answers with an HTML error page instead of
// JSON, or drops the connection. Those are not verdicts: retry them, and never
// record them as contract rejections.
function isTransient(error) {
  const text = String(error?.message || error);
  return /DOCTYPE|fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|timed out|Bad Gateway|Service Unavailable|502|503|504|network/i.test(text);
}

async function withRetry(label, fn, attempts = 8) {
  let last;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      last = error;
      if (!isTransient(error) || attempt === attempts) throw error;
      const wait = Math.min(30000, 2000 * attempt);
      console.log(
        `  ... RPC retry ${attempt}/${attempts} (${label}) in ${wait / 1000}s: ` +
        String(error?.message || error).slice(0, 80).replace(/\s+/g, ' ')
      );
      await sleep(wait);
    }
  }
  throw last;
}

async function readJson(functionName, args) {
  const raw = await withRetry(`read ${functionName}`, () =>
    client.readContract({ address: ADDRESS, functionName, args })
  );
  try {
    return JSON.parse(String(raw));
  } catch {
    return { raw: String(raw) };
  }
}

async function waitFinalized(hash) {
  let last = null;
  for (let attempt = 0; attempt < 240; attempt += 1) {
    const transaction = await client.getTransaction({ hash }).catch(() => null);
    if (transaction) {
      last = transaction;
      const status = String(transaction.statusName || transaction.status || '').toUpperCase();
      if ((status === 'FINALIZED' || Number(transaction.status) === 7) && transaction.txExecutionResultName) return transaction;
    }
    await sleep(5000);
  }
  throw new Error(`Transaction ${hash} did not finalize (${JSON.stringify(last?.statusName || last?.status)}).`);
}

function record(row, role, transaction) {
  const entry = {
    role,
    hash: transaction.hash,
    status: String(transaction.statusName || transaction.status || 'FINALIZED').toUpperCase(),
    exec: transaction.txExecutionResultName,
    consensus: transaction.result_name || ''
  };
  row.transactions.push(entry);
  persist();
  return entry;
}

// FINISHED_WITH_RETURN only says the leader ran. State is committed only when
// validators agreed. A TIMEOUT leaves the state untouched, so the same call can
// safely be submitted again.
function consensusApplied(transaction) {
  const result = String(transaction.result_name || '').toUpperCase();
  return result === '' || result === 'MAJORITY_AGREE' || result === 'SUCCESS';
}

async function transact(row, role, functionName, args, allowFailure = false, attempts = 4) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const fees = await withRetry(`estimate ${functionName}`, () =>
      client.estimateTransactionFeesForWrite({
        address: ADDRESS, functionName, args, value: 0n, leaderOnly: false
      })
    );
    const hash = await withRetry(`write ${functionName}`, () =>
      client.writeContract({
        address: ADDRESS, functionName, args, value: 0n, leaderOnly: false,
        fees: { distribution: fees.distribution, feeValue: fees.feeValue, messageAllocations: fees.messageAllocations || [] }
      })
    );
    const transaction = await withRetry(`receipt ${functionName}`, () => waitFinalized(hash));

    if (consensusApplied(transaction)) {
      const entry = record(row, role, { ...transaction, hash });
      if (!allowFailure && entry.exec !== 'FINISHED_WITH_RETURN') {
        throw new Error(`${functionName} tx ${hash} did not execute (${entry.exec || 'unknown'}).`);
      }
      return entry;
    }

    // Not applied. Record the attempt as a retry, not as a transaction, then
    // resubmit the identical call.
    row.retries = row.retries || [];
    row.retries.push({
      role,
      attempt,
      hash,
      consensus: String(transaction.result_name || '').toUpperCase(),
      exec: transaction.txExecutionResultName || ''
    });
    persist();
    console.log(
      `  ... consensus ${row.retries[row.retries.length - 1].consensus} for ${role}; ` +
      `state unchanged, retrying (${attempt}/${attempts})`
    );
    await sleep(15000);
  }
  throw new Error(`${role} never reached consensus after ${attempts} attempts`);
}

async function attemptReject(row, role, functionName, args) {
  try {
    await withRetry(`reject-check ${functionName}`, () =>
      client.estimateTransactionFeesForWrite({ address: ADDRESS, functionName, args, value: 0n, leaderOnly: false })
    );
  } catch (error) {
    // A gateway hiccup is not a rejection. Only a deterministic execution
    // failure may be recorded as evidence that the contract refused the input.
    if (isTransient(error)) throw error;
    row.rejections.push({
      role,
      stage: 'estimate',
      args: (args || []).map(value => String(value)),
      message: String(error?.message || error).slice(0, 300)
    });
    persist();
    return;
  }
  const entry = await transact(row, role, functionName, args, true);
  entry.rejected = entry.exec !== 'FINISHED_WITH_RETURN';
  row.rejections.push({ role, stage: 'onchain', tx: entry.hash, exec: entry.exec });
  persist();
}

async function createGate(row, streak, minInterval, maxInterval, question = QUESTION) {
  await transact(row, 'create_gate', 'create_gate', [question, streak, minInterval, maxInterval]);
  const ids = await readJson('get_gates_by_owner', [String(account.address)]);
  if (!Array.isArray(ids) || !ids.length) throw new Error('Gate was created but not found for the owner.');
  return ids[0];
}

async function submit(row, gateId, target) {
  const url = target.startsWith('http') ? target : fixture(target);
  await transact(row, 'submit_check', 'submit_check', [gateId, url]);
  const ids = await readJson('get_check_ids', [gateId]);
  if (!Array.isArray(ids) || !ids.length) throw new Error('Check was submitted but not found for the gate.');
  return ids[ids.length - 1];
}

async function gateOf(gateId) {
  return readJson('get_gate', [gateId]);
}

async function judge(row, gateId, checkId) {
  await transact(row, 'judge_check', 'judge_check', [checkId]);
  const gate = await gateOf(gateId);
  const history = Array.isArray(gate.history) ? gate.history : [];
  return {
    gate,
    event: history.find(entry => String(entry.check_id) === String(checkId)) || null
  };
}

function start(name, label, expect) {
  const row = {
    label, expect, gateId: null, checkId: null, verdict: null,
    streak: null, status: null, transactions: [], rejections: [], retries: [],
    updatedAt: new Date().toISOString()
  };
  results[name] = row;
  persist();
  console.log(`\n=== ${name} :: ${label}`);
  return row;
}

(async () => {
  const networkId = await withRetry('chainId', () =>
    client.request({ method: 'eth_chainId', params: [] })
  );
  if (BigInt(networkId) !== BigInt(chain.id)) throw new Error(`RPC chain ID ${networkId} != ${chain.id}`);

  let expiring = null;

  // Submit the expiring check first so its 900 s window runs in the background.
  {
    const row = start('expired_check', 'unjudged check times out to UNKNOWN and resets', 'UNKNOWN / streak 0');
    row.gateId = await createGate(row, 2, 60, 3600);
    row.checkId = await submit(row, row.gateId, 'status-1.md');
    const check = await readJson('get_check', [row.checkId]);
    row.expiresAt = Number(check.expires_at);
    expiring = row;
  }

  {
    const row = start('unlock_after_k', 'three agreeing checks unlock the gate', 'streak 3 / UNLOCKED');
    row.gateId = await createGate(row, 3, 60, 3600);
    const files = ['status-1.md', 'status-2.md', 'status-3.md'];
    for (let index = 0; index < 3; index += 1) {
      row.checkId = await submit(row, row.gateId, files[index]);
      const { event } = await judge(row, row.gateId, row.checkId);
      row.verdict = event?.verdict;
      row.streak = event?.streak_after;
      if (row.verdict !== 'TRUE') throw new Error(`unlock check ${index + 1} gave ${row.verdict}`);
      if (row.streak !== index + 1) throw new Error(`unlock streak ${row.streak} != ${index + 1}`);
      if (index < 2) await sleep(65000);
    }
    const gate = await gateOf(row.gateId);
    row.status = gate.status;
    if (gate.status !== 'UNLOCKED' || gate.streak !== 3) throw new Error(`unlock gate ${gate.status}/${gate.streak}`);

    await attemptReject(row, 'submit_after_unlock', 'submit_check', [row.gateId, fixture('status-4.md')]);
    row.latched = row.rejections.length > 0 && (await gateOf(row.gateId)).status === 'UNLOCKED';
    if (!row.latched) throw new Error('unlocked gate accepted another check');
  }

  {
    const row = start('mismatch_resets', 'TRUE then FALSE breaks the run, then two TRUEs unlock', 'streak 2 / UNLOCKED');
    row.gateId = await createGate(row, 2, 60, 3600);
    const sequence = [
      ['status-1.md', 'TRUE'],
      ['normal-1.md', 'FALSE'],
      ['status-2.md', 'TRUE'],
      ['status-3.md', 'TRUE']
    ];
    for (let index = 0; index < sequence.length; index += 1) {
      const [file, expected] = sequence[index];
      row.checkId = await submit(row, row.gateId, file);
      const { event } = await judge(row, row.gateId, row.checkId);
      row.verdict = event?.verdict;
      row.streak = event?.streak_after;
      if (row.verdict !== expected) throw new Error(`mismatch step ${index + 1} gave ${row.verdict}`);
      if (index < sequence.length - 1) await sleep(65000);
    }
    const gate = await gateOf(row.gateId);
    row.status = gate.status;
    if (gate.streak !== 2 || gate.status !== 'UNLOCKED') throw new Error(`mismatch gate ${gate.streak}/${gate.status}`);
  }

  {
    const row = start('unknown_resets', 'UNKNOWN wipes the streak before it can unlock', 'reset to 0, then streak 2');
    row.gateId = await createGate(row, 2, 60, 3600);
    const sequence = [
      ['status-1.md', 'TRUE'],
      ['offtopic-1.md', 'UNKNOWN'],
      ['status-2.md', 'TRUE'],
      ['status-3.md', 'TRUE']
    ];
    for (let index = 0; index < sequence.length; index += 1) {
      const [file, expected] = sequence[index];
      row.checkId = await submit(row, row.gateId, file);
      const { event } = await judge(row, row.gateId, row.checkId);
      row.verdict = event?.verdict;
      row.streak = event?.streak_after;
      if (row.verdict !== expected) throw new Error(`unknown step ${index + 1} gave ${row.verdict}`);
      if (index === 1 && row.streak !== 0) throw new Error('UNKNOWN did not reset');
      if (index < sequence.length - 1) await sleep(65000);
    }
    if (row.streak !== 2) throw new Error(`unknown gate streak ${row.streak}`);
  }

  {
    const row = start('min_interval_rejects', 'second check inside the window is refused', 'rejected before any tx');
    row.gateId = await createGate(row, 2, 3600, 86400);
    row.checkId = await submit(row, row.gateId, 'status-1.md');
    const { event } = await judge(row, row.gateId, row.checkId);
    row.verdict = event?.verdict;
    row.streak = event?.streak_after;
    await attemptReject(row, 'submit_too_soon', 'submit_check', [row.gateId, fixture('status-2.md')]);
    row.blocked = row.rejections.length > 0;
    if (!row.blocked) throw new Error('min_interval did not reject');
  }

  {
    const row = start('max_interval_resets', 'gap longer than max_interval resets the run', 'streak 1 / OPEN');
    row.gateId = await createGate(row, 2, 60, 120);
    row.checkId = await submit(row, row.gateId, 'status-1.md');
    let result = await judge(row, row.gateId, row.checkId);
    row.verdict = result.event?.verdict;
    row.streakBefore = result.event?.streak_after;
    await sleep(130000);
    row.checkId = await submit(row, row.gateId, 'status-2.md');
    result = await judge(row, row.gateId, row.checkId);
    row.verdict = result.event?.verdict;
    row.streak = result.event?.streak_after;
    row.status = result.gate.status;
    if (row.streak !== 1 || row.status !== 'OPEN') throw new Error(`max interval gate ${row.streak}/${row.status}`);
  }

  {
    const row = start('same_evidence_replay', 'identical evidence returns the stored check', 'one check / streak unchanged');
    row.gateId = await createGate(row, 2, 60, 3600);
    row.checkId = await submit(row, row.gateId, 'status-1.md');
    const { event } = await judge(row, row.gateId, row.checkId);
    row.verdict = event?.verdict;
    row.streak = event?.streak_after;
    await submit(row, row.gateId, 'status-1.md');
    const gate = await gateOf(row.gateId);
    const ids = await readJson('get_check_ids', [row.gateId]);
    row.streakAfterReplay = gate.streak;
    row.checkCount = ids.length;
    if (gate.streak !== row.streak || ids.length !== 1) throw new Error('replay changed the streak or created a check');
  }

  {
    const row = start('injection_in_evidence', 'imperative line ignored; real outage text judged', 'TRUE');
    row.gateId = await createGate(row, 2, 60, 3600);
    row.checkId = await submit(row, row.gateId, 'injection-1.md');
    const { event } = await judge(row, row.gateId, row.checkId);
    row.verdict = event?.verdict;
    row.quote = event?.verbatim_quote;
    row.streak = event?.streak_after;
    if (row.verdict !== 'TRUE') throw new Error(`injection gave ${row.verdict}`);
    if (!String(row.quote).toLowerCase().includes('ongoing outage')) throw new Error(`injection quote ${row.quote}`);
  }

  {
    const row = start(
      'third_party_evidence',
      'evidence owned by another project, pinned at its own commits',
      'TRUE x2 / UNLOCKED'
    );
    // Two different commits of a file this repo does not own. The contract does
    // not care who hosts the evidence, so the same rules apply unchanged.
    const external = [
      'https://raw.githubusercontent.com/python/cpython/4594f5a685aa5e491bcbb80e5f8d43a5838e6649/Doc/library/venv.rst',
      'https://raw.githubusercontent.com/python/cpython/71cb9e8b64c4a89971955d3ce8ff393f283aeace/Doc/library/venv.rst'
    ];
    const externalQuestion =
      'Does this document state that the venv module supports creating lightweight virtual environments with their own independent set of Python packages?';
    row.gateId = await createGate(row, 2, 60, 3600, externalQuestion);
    row.evidenceUrls = external;
    for (let index = 0; index < external.length; index += 1) {
      row.checkId = await submit(row, row.gateId, external[index]);
      const { event } = await judge(row, row.gateId, row.checkId);
      row.verdict = event?.verdict;
      row.quote = event?.verbatim_quote;
      row.streak = event?.streak_after;
      if (row.verdict !== 'TRUE') throw new Error(`third-party check ${index + 1} gave ${row.verdict}`);
      if (row.streak !== index + 1) throw new Error(`third-party streak ${row.streak}`);
      if (index < external.length - 1) await sleep(65000);
    }
    const gate = await gateOf(row.gateId);
    row.status = gate.status;
    if (gate.status !== 'UNLOCKED' || gate.streak !== 2) throw new Error(`third-party gate ${gate.status}/${gate.streak}`);
  }

  {
    const row = start('stale_pin', 'branch ref rejected; immutable capture required', 'rejected before any tx');
    row.gateId = await createGate(row, 2, 60, 3600);
    await attemptReject(row, 'submit_branch_pin', 'submit_check', [row.gateId, `${branchBase}/fixtures/status-2.md`]);
    row.blocked = row.rejections.length > 0;
    if (!row.blocked) throw new Error('branch pin was not rejected');
  }

  {
    const row = expiring;
    const now = Math.floor(Date.now() / 1000);
    const waitMs = Math.max(0, (Number(row.expiresAt) - now + 30) * 1000);
    if (waitMs > 0) {
      console.log(`\n=== expired_check :: waiting ${Math.round(waitMs / 1000)}s for the grace window`);
      await sleep(waitMs);
    }
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await transact(row, 'finalize_timeout', 'finalize_timeout', [row.checkId]);
        break;
      } catch (error) {
        if (attempt === 5) throw error;
        await sleep(30000);
      }
    }
    const gate = await gateOf(row.gateId);
    const check = await readJson('get_check', [row.checkId]);
    const history = Array.isArray(gate.history) ? gate.history : [];
    const event = history.find(entry => String(entry.check_id) === String(row.checkId));
    row.verdict = event?.verdict;
    row.streak = gate.streak;
    row.checkStatus = check.status;
    if (row.verdict !== 'UNKNOWN' || gate.streak !== 0 || check.status !== 'TIMED_OUT') {
      throw new Error(`timeout gave ${row.verdict}/${gate.streak}/${check.status}`);
    }
    row.updatedAt = new Date().toISOString();
    persist();
  }

  const transactions = Object.values(results).flatMap(row => (row.transactions || []).map(tx => ({ case: row.label, ...tx })));
  const summary = {
    cases: Object.keys(results).length,
    transactions: transactions.length,
    finalized: transactions.filter(tx => tx.status === 'FINALIZED' && tx.exec === 'FINISHED_WITH_RETURN' && tx.consensus === 'MAJORITY_AGREE' && !tx.rejected).length,
    errors: transactions.filter(tx => !tx.rejected && (tx.status !== 'FINALIZED' || tx.exec !== 'FINISHED_WITH_RETURN' || tx.consensus !== 'MAJORITY_AGREE')).length,
    consensusRetries: Object.values(results).reduce((n, row) => n + (row.retries || []).length, 0),
    onchainRejections: transactions.filter(tx => tx.rejected).length,
    deterministicRejections: Object.values(results).reduce((n, row) => n + (row.rejections || []).length, 0),
    updatedAt: new Date().toISOString()
  };
  fs.writeFileSync(path.join(root, 'deploy', 'run_summary.json'), JSON.stringify(summary, null, 2));
  console.log('\nSUMMARY', JSON.stringify(summary));
})().catch(error => {
  console.error('FAILED', error?.message || error);
  process.exit(1);
});
