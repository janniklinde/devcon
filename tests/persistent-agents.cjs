const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devcon-agent-test-'));
const home = path.join(root, 'home');
const fakeBin = path.join(root, 'bin');
const log = path.join(root, 'docker-log.jsonl');
fs.mkdirSync(home);
fs.mkdirSync(fakeBin);

const fakeDocker = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'run' && args.includes('--entrypoint') && args[args.indexOf('--entrypoint') + 1] === 'npm') {
  const mount = args.find((arg) => arg.startsWith('type=bind,source=') && arg.endsWith(',target=/opt/devcon/agents'));
  const source = mount.slice('type=bind,source='.length, -',target=/opt/devcon/agents'.length);
  const packageName = args.at(-1);
  const binary = packageName.startsWith('@openai/') ? 'codex'
    : packageName.startsWith('@anthropic-ai/') ? 'claude'
    : packageName.startsWith('opencode-ai') ? 'opencode' : 'pi';
  const bin = path.join(source, 'npm', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, binary), '#!/bin/sh\\n', { mode: 0o755 });
}
if (args[0] === 'run' && args.includes('--entrypoint') && args[args.indexOf('--entrypoint') + 1] === '/bin/bash') {
  const mount = args.find((arg) => arg.startsWith('type=bind,source=') && arg.endsWith(',target=/opt/devcon/agents'));
  const bin = path.join(mount.slice('type=bind,source='.length, -',target=/opt/devcon/agents'.length), 'npm', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'agy'), '#!/bin/sh\\n', { mode: 0o755 });
}
// Single-file rule sources are removed after the run, so record their content.
const rule = args.find((arg) => arg.endsWith('/.gemini/config/rules/devcon.md,readonly'));
if (rule) {
  fs.copyFileSync(rule.slice('type=bind,source='.length, rule.indexOf(',target=')), process.env.FAKE_DOCKER_LOG + '.rule');
}
`;
fs.writeFileSync(path.join(fakeBin, 'docker'), fakeDocker, { mode: 0o755 });

const env = {
  ...process.env,
  HOME: home,
  PATH: `${fakeBin}:${process.env.PATH}`,
  FAKE_DOCKER_LOG: log,
  DEVCON_BUILD_NETWORK: 'host',
  TERM: 'xterm-256color',
  COLORTERM: 'truecolor',
  NO_COLOR: '1',
  TERM_PROGRAM: 'TestTerminal',
};
delete env.DEVCON_TOOLS_FILE;

function devcon(args) {
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'dist', 'index.js'), ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `${args.join(' ')} failed:\n${result.stdout}\n${result.stderr}`);
  return result;
}

function loggedRuns() {
  return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter((args) => args[0] === 'run');
}

try {
  devcon(['update', 'codex']);
  let runs = loggedRuns();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].at(-1), '@openai/codex@latest');
  assert.ok(!runs[0].includes('build'));

  devcon(['--no-env', 'codex', '--', '--version']);
  runs = loggedRuns();
  assert.equal(runs.length, 2, 'a second install should be skipped');
  const launch = runs[1];
  assert.ok(launch.includes(`type=bind,source=${path.join(home, '.local/share/devcon/agents')},target=/opt/devcon/agents`));
  assert.ok(launch.includes('NPM_CONFIG_PREFIX=/opt/devcon/agents/npm'));
  assert.ok(launch.includes('PATH=/opt/devcon/agents/npm/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'));
  assert.ok(launch.includes('TERM=xterm-256color'));
  assert.ok(launch.includes('COLORTERM=truecolor'));
  assert.ok(launch.includes('NO_COLOR=1'));
  assert.ok(launch.includes('TERM_PROGRAM=TestTerminal'));

  devcon(['update', 'claude']);
  runs = loggedRuns();
  assert.equal(runs.length, 3);
  assert.equal(runs[2].at(-1), '@anthropic-ai/claude-code@latest');
  assert.ok(fs.existsSync(path.join(home, '.local/share/devcon/agents/npm/bin/claude')));

  devcon(['--no-env', 'opencode', '--', '--version']);
  runs = loggedRuns();
  assert.equal(runs.length, 5, 'first launch should install only the selected agent');
  assert.equal(runs[3].at(-1), 'opencode-ai@latest');
  assert.ok(runs[4].includes('opencode'));

  env.TERM = 'xterm-kitty';
  devcon(['--no-env', 'codex', '--', '--version']);
  runs = loggedRuns();
  assert.ok(runs[5].includes('TERM=xterm-256color'), 'an image without host-specific terminfo should use a portable TERM');

  // A configured untagged image name is the same Docker image as :latest.
  fs.unlinkSync(path.join(home, '.local/share/devcon/agents/npm/bin/codex'));
  const toolsFile = path.join(root, 'tools.json');
  fs.writeFileSync(toolsFile, JSON.stringify({ codex: { image: 'devcon' } }));
  env.DEVCON_TOOLS_FILE = toolsFile;
  devcon(['--no-env', 'codex', '--', '--version']);
  runs = loggedRuns();
  assert.equal(runs.length, 8, 'an untagged default image should install and launch Codex');
  assert.equal(runs[6].at(-1), '@openai/codex@latest');
  assert.ok(runs[7].includes('devcon'));
  assert.ok(runs[7].includes(`type=bind,source=${path.join(home, '.local/share/devcon/agents')},target=/opt/devcon/agents`));
  assert.ok(runs[7].includes('PATH=/opt/devcon/agents/npm/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'));

  // Antigravity is installed by script rather than npm and keeps a file-based login.
  devcon(['--no-env', 'agy', '--', '--version']);
  runs = loggedRuns();
  assert.equal(runs.length, 10, 'first launch should install and launch Antigravity');
  assert.match(runs[8].at(-1), /antigravity\.google\/cli\/install\.sh/);
  const agy = runs[9];
  assert.ok(agy.includes('AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1'));
  assert.ok(agy.includes('--dangerously-skip-permissions'));
  for (const relative of ['.gemini/antigravity-cli', '.gemini/config', '.config/antigravity', '.cache/antigravity']) {
    const target = path.join(home, relative);
    assert.ok(agy.includes(`type=bind,source=${target},target=${target}`));
  }
  assert.ok(!agy.some((arg) => arg.endsWith(`,target=${path.join(home, '.gemini')}`)), 'Gemini CLI credentials should stay unmounted');
  const skills = path.join(home, '.gemini/config/skills');
  assert.ok(agy.includes(`type=bind,source=${path.join(home, '.agents/skills')},target=${skills}`));
  assert.ok(fs.statSync(skills).isDirectory());
  assert.ok(fs.statSync(path.join(home, '.gemini/config/rules/devcon.md')).isFile());
  assert.match(fs.readFileSync(`${log}.rule`, 'utf8'), /^---\ntrigger: always_on\n---\n\nDevcon centralizes/);

  devcon(['--no-env', 'agy', '--', '--version']);
  assert.equal(loggedRuns().length, 11, 'a second Antigravity install should be skipped');
  devcon(['update', 'agy']);
  runs = loggedRuns();
  assert.equal(runs.length, 12);
  assert.match(runs[11].at(-1), /antigravity\.google\/cli\/install\.sh/);
  // A bare update refreshes installed agents and skips ones never installed.
  const before = loggedRuns().length;
  const bare = devcon(['update']);
  const updated = loggedRuns().slice(before).map((args) => args.at(-1));
  assert.ok(updated.includes('@openai/codex@latest'));
  assert.ok(updated.includes('@anthropic-ai/claude-code@latest'));
  assert.ok(updated.includes('opencode-ai@latest'));
  assert.ok(!updated.some((target) => target.includes('pi-coding-agent') || target === 'pi'), 'pi was never installed');
  assert.match(bare.stdout, /Skipping pi: not installed/);

  console.log('persistent agents: targeted update, first-use install, shared mount, and launch reuse passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
