// Per-Workspace Persistent Memory: formats saved workspace lessons for agent prompts
// and extracts deterministic lessons after successful Debug / Review fix cycles.
import { redact } from '../logger.js';

export function formatWorkspaceMemoryPrompt(memories = []) {
  if (!Array.isArray(memories) || memories.length === 0) return '';
  const items = memories
    .map((m) => String(m?.lesson ?? m ?? '').trim())
    .filter(Boolean)
    .slice(0, 12);
  if (items.length === 0) return '';
  return [
    '## Workspace Memory (Past Lessons & Project Rules — MUST Follow)',
    ...items.map((x) => `- ${x}`),
  ].join('\n');
}

export function extractLessonsFromRun({ resolvedIssues = [], failedCommandsFixed = [] } = {}) {
  const lessons = [];

  for (const issue of resolvedIssues) {
    if (!issue || (issue.severity !== 'critical' && issue.severity !== 'major')) continue;
    const desc = redact(String(issue.description ?? '').trim().replace(/\s+/g, ' '));
    const sug = redact(String(issue.suggestion ?? '').trim().replace(/\s+/g, ' '));
    if (!desc) continue;
    const prefix = issue.file ? `[${issue.file}] ` : '';
    const line = sug ? `${prefix}Tránh lỗi: ${desc} -> ${sug}` : `${prefix}Tránh lỗi: ${desc}`;
    lessons.push(line.slice(0, 240));
    if (lessons.length >= 3) break;
  }

  for (const cmd of failedCommandsFixed) {
    if (lessons.length >= 4) break;
    const cleanCmd = redact(String(cmd ?? '').trim());
    if (cleanCmd) {
      lessons.push(`Luôn kiểm tra kỹ lệnh "${cleanCmd}" trước khi kết thúc (từng gây lỗi test/build).`.slice(0, 240));
    }
  }

  return [...new Set(lessons)];
}
