// Safe, atomic .env updater. Preserves every other line (comments, EOL style) and never logs values.
import fs from 'node:fs/promises';

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
let chain = Promise.resolve();

function assertSafeValue(key, value) {
  if (typeof value !== 'string' || /[\r\n\0]/.test(value)) {
    throw new Error(`Invalid value for ${key}`);
  }
}

async function renameWithRetry(from, to) {
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      lastErr = err;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw lastErr;
}

async function applyUpdates(envPath, updates) {
  for (const [key, value] of Object.entries(updates)) {
    if (!KEY_RE.test(key)) throw new Error('Invalid env key');
    if (value !== null) assertSafeValue(key, value);
  }

  let original = '';
  try {
    original = await fs.readFile(envPath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingEol = original === '' || /\r?\n$/.test(original);
  const lines = original === '' ? [] : original.replace(/\r?\n$/, '').split(/\r?\n/);
  const changed = [];

  for (const [key, rawValue] of Object.entries(updates)) {
    const value = rawValue === null ? '' : rawValue;
    const prefix = new RegExp(`^\\s*${key}=`);
    const idx = lines.findIndex((l) => prefix.test(l));
    const next = `${key}=${value}`;
    if (idx >= 0) {
      if (lines[idx] !== next) {
        lines[idx] = next;
        changed.push(key);
      }
    } else {
      lines.push(next);
      changed.push(key);
    }
  }

  if (changed.length === 0) return { changed };

  const output = lines.join(eol) + (hadTrailingEol ? eol : '');
  const tmpPath = `${envPath}.tmp-${process.pid}`;
  try {
    await fs.writeFile(tmpPath, output, { encoding: 'utf8', mode: 0o600 });
    await renameWithRetry(tmpPath, envPath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw new Error(`Cannot update env file (${err.code ?? 'error'})`);
  }
  return { changed };
}

/**
 * updateEnvFile(envPath, { KEY: 'value' | null }) -> { changed: [keys] } (values are never returned).
 * `null` writes an empty `KEY=` line. Writes are serialized across callers.
 */
export function updateEnvFile(envPath, updates) {
  const run = chain.then(() => applyUpdates(envPath, updates));
  chain = run.catch(() => {});
  return run;
}
