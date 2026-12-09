const SECRET_ENV_PATTERN = /(KEY|TOKEN|SECRET|PASSWORD)/i;
const SECRET_VALUE_PATTERNS = [
  /sk-ant-[A-Za-z0-9_-]{10,}/g, // Anthropic keys
  /AIza[0-9A-Za-z_-]{20,}/g, // Google API keys
  /ya29\.[0-9A-Za-z_-]{10,}/g, // Google OAuth access tokens
  /\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi, // Bearer credentials
  /\b(x-goog-api-key|x-api-key|authorization|api[_-]?key|access[_-]?token|refresh[_-]?token)["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic)\s+)?[^\s,;"']+/gi, // credential headers/fields
  /\bkey=[^&\s]+/gi, // key= query parameters
];

function collectSecretValues() {
  const values = [];
  for (const [name, value] of Object.entries(process.env)) {
    if (SECRET_ENV_PATTERN.test(name) && typeof value === 'string' && value.length >= 8) {
      values.push(value);
    }
  }
  return values;
}

export function redact(input) {
  let text = typeof input === 'string' ? input : JSON.stringify(input);
  if (text === undefined) return '';
  for (const value of collectSecretValues()) {
    text = text.split(value).join('[REDACTED]');
  }
  for (const pattern of SECRET_VALUE_PATTERNS) {
    text = text.replace(pattern, '[REDACTED]');
  }
  return text;
}

export function log(level, message, data) {
  const line = {
    ts: new Date().toISOString(),
    level,
    message: redact(message),
  };
  if (data !== undefined) line.data = redact(JSON.stringify(data));
  const out = JSON.stringify(line);
  if (level === 'error' || level === 'warn') console.error(out);
  else console.log(out);
}
