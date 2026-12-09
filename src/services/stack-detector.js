// Workspace Tech-Stack Auto-Detector: inspects root manifest files to automatically unlock
// standard build/test/typecheck commands without pausing at Smart Gate.
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { CODING_TOOLS } from '../agents/coder.js';

async function readJsonIfExists(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function detectWorkspaceStack(workspaceDir) {
  const stacks = [];
  const unlockedSpecs = new Map(); // normalized display -> { program, args, display }
  const claudeTools = new Set(CODING_TOOLS);
  let smokeConfig = null;

  const addSpec = (display, program, args, claudeBashRule = null) => {
    const norm = display.trim().replace(/\s+/g, ' ');
    unlockedSpecs.set(norm, { program, args, display: norm });
    if (claudeBashRule) claudeTools.add(claudeBashRule);
  };

  let entries = [];
  try {
    entries = await fs.readdir(workspaceDir);
  } catch {
    return {
      stacks: [],
      unlockedSpecs,
      autoAllowedCommands: [],
      claudeAllowedTools: [...claudeTools],
      smokeConfig: null,
    };
  }
  const entrySet = new Set(entries);

  // 1. Node.js / TypeScript
  if (entrySet.has('package.json')) {
    stacks.push('node');
    const pkg = await readJsonIfExists(path.join(workspaceDir, 'package.json'));
    const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};

    for (const s of ['test', 'build', 'lint', 'typecheck', 'check', 'test:unit']) {
      if (scripts[s]) {
        const display = s === 'test' ? 'npm test' : `npm run ${s}`;
        const args = s === 'test' ? ['test'] : ['run', s];
        addSpec(display, 'npm', args, `Bash(${display})`);
      }
    }

    if (pkg?.aiControlPlane && typeof pkg.aiControlPlane === 'object') {
      const cfg = pkg.aiControlPlane;
      if (typeof cfg.smokeUrl === 'string' && cfg.smokeUrl.trim()) {
        smokeConfig = {
          command: typeof cfg.smokeCommand === 'string' ? cfg.smokeCommand.trim() : '',
          url: cfg.smokeUrl.trim(),
          timeoutMs: Number(cfg.smokeTimeoutMs) || 15000,
        };
      }
    }
  }

  if (entrySet.has('tsconfig.json')) {
    stacks.push('typescript');
    const localTsc = path.join(workspaceDir, 'node_modules', 'typescript', 'bin', 'tsc');
    if (fsSync.existsSync(localTsc)) {
      addSpec('npx tsc --noEmit', process.execPath, [localTsc, '--noEmit'], 'Bash(npx tsc --noEmit)');
    } else {
      addSpec('npx tsc --noEmit', 'npx', ['tsc', '--noEmit'], 'Bash(npx tsc --noEmit)');
    }
  }

  // 2. Python (pyproject.toml / pytest.ini / requirements.txt)
  if (entrySet.has('pyproject.toml') || entrySet.has('pytest.ini') || entrySet.has('requirements.txt')) {
    stacks.push('python');
    addSpec('pytest', 'pytest', [], 'Bash(pytest:*)');
    addSpec('pytest -q', 'pytest', ['-q'], 'Bash(pytest:*)');
    addSpec('python -m pytest', 'python', ['-m', 'pytest'], 'Bash(python -m pytest:*)');
    addSpec('python -m unittest', 'python', ['-m', 'unittest'], 'Bash(python -m unittest:*)');
  }

  // 3. Embedded / ESP32 PlatformIO
  if (entrySet.has('platformio.ini')) {
    stacks.push('platformio');
    addSpec('pio run', 'pio', ['run'], 'Bash(pio run)');
    addSpec('pio check', 'pio', ['check'], 'Bash(pio check)');
    addSpec('pio test', 'pio', ['test'], 'Bash(pio test)');
  }

  // 4. .NET / C#
  if (entries.some((e) => e.endsWith('.csproj') || e.endsWith('.sln'))) {
    stacks.push('dotnet');
    addSpec('dotnet build', 'dotnet', ['build'], 'Bash(dotnet build)');
    addSpec('dotnet test', 'dotnet', ['test'], 'Bash(dotnet test)');
  }

  // 5. Rust
  if (entrySet.has('Cargo.toml')) {
    stacks.push('rust');
    addSpec('cargo check', 'cargo', ['check'], 'Bash(cargo check)');
    addSpec('cargo test', 'cargo', ['test'], 'Bash(cargo test)');
  }

  // 6. Go
  if (entrySet.has('go.mod')) {
    stacks.push('go');
    addSpec('go build ./...', 'go', ['build', './...'], 'Bash(go build ./...)');
    addSpec('go test ./...', 'go', ['test', './...'], 'Bash(go test ./...)');
  }

  return {
    stacks,
    unlockedSpecs,
    autoAllowedCommands: [...unlockedSpecs.keys()],
    claudeAllowedTools: [...claudeTools],
    smokeConfig,
  };
}
