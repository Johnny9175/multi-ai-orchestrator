#!/usr/bin/env node
// CLI: node src/index.js --workspace <dir> [--preset hybrid|agy|claude] [--branch] "<task>"
import path from 'node:path';
import { loadConfig } from './config.js';
import { createAgents } from './agents/index.js';
import { runPipeline } from './orchestrator.js';
import { redact } from './logger.js';
import { checkClaudeCli } from './providers/claude-cli.js';
import { checkAgyCli } from './providers/agy-cli.js';

function parseArgs(argv) {
  let workspace;
  let preset;
  let gitBranch = false;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--workspace' || argv[i] === '-w') {
      workspace = argv[++i];
    } else if (argv[i] === '--preset' || argv[i] === '-p') {
      preset = argv[++i];
    } else if (argv[i] === '--branch') {
      gitBranch = true;
    } else {
      rest.push(argv[i]);
    }
  }
  return { workspace, preset, gitBranch, task: rest.join(' ').trim() };
}

async function main() {
  const { workspace, preset, gitBranch, task } = parseArgs(process.argv.slice(2));
  if (!workspace || !task) {
    console.error('Usage: node src/index.js --workspace <dir> [--preset hybrid|agy|claude] [--branch] "<task>"');
    process.exit(2);
  }

  const config = loadConfig();
  let claudeAvailable = false;
  try {
    await checkClaudeCli(config.claude.bin);
    claudeAvailable = true;
  } catch {}
  const agyCheck = await checkAgyCli(config.agy.bin);
  if (!claudeAvailable && !agyCheck.available) {
    throw new Error('Neither Claude Code CLI nor Antigravity CLI (`agy`) is available.');
  }

  const agents = createAgents(config, {
    preset,
    claudeAvailable,
    agyAvailable: agyCheck.available,
  });
  const controller = new AbortController();
  process.on('SIGINT', () => {
    console.error('\nCancelling...');
    controller.abort();
  });

  const emit = (e) => {
    const role = e.role ? `[${e.role}] ` : '';
    const line = e.type === 'stage' ? `\n=== ${e.stage}: ${e.message}` : `  ${e.type.padEnd(5)} ${role}${e.message}`;
    console.log(redact(line));
  };

  const result = await runPipeline({
    task,
    workspaceDir: path.resolve(workspace),
    agents,
    limits: config.limits,
    options: { gitBranch },
    signal: controller.signal,
    emit,
  });

  console.log('\n=== RESULT');
  console.log(`status:   ${result.status}${result.stopReason ? ` (${result.stopReason})` : ''}`);
  if (result.branchName) console.log(`branch:   ${result.branchName}`);
  console.log(`tests:    ${result.tests.skipped ? 'skipped' : result.tests.passed ? 'passed' : 'failed'}`);
  console.log(`review:   ${result.review.summary}`);
  for (const issue of result.review.issues) {
    console.log(`  - [${issue.severity}] ${issue.file}: ${issue.description}`);
  }
  console.log('changes:');
  for (const c of result.changes) console.log(`  ${c.status.padEnd(8)} ${c.path}`);
  console.log('usage:');
  for (const [role, u] of Object.entries(result.usage)) {
    console.log(`  ${role.padEnd(12)} provider=${u.provider || '-'} calls=${u.calls} in=${u.inputTokens} out=${u.outputTokens}`);
  }
  process.exit(result.status === 'approved' ? 0 : 1);
}

main().catch((err) => {
  console.error(redact(`Error: ${err.message}`));
  process.exit(1);
});
