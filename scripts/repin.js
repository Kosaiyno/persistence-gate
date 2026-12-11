const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');

// Re-pin the fixture base to the current HEAD. Fixtures are served straight from
// the pushed commit, so any fixture change requires this before another demo run.
const root = path.join(__dirname, '..');
const configPath = path.join(root, 'deploy', 'contracts.json');
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

const head = execSync('git rev-parse HEAD', { cwd: root }).toString().trim();
const remote = execSync('git remote get-url origin', { cwd: root }).toString().trim();
const match = remote.match(/github\.com[:/]([^/]+)\/([^/.]+?)(?:\.git)?$/);
if (!match) throw new Error(`Cannot derive GitHub owner/repo from ${remote}`);

config.fixtureCommit = head;
config.fixtureBase = `https://raw.githubusercontent.com/${match[1]}/${match[2]}/${head}`;
fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

console.log(config.fixtureBase);
