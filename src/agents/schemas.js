import { z } from 'zod';

const str = z.string().min(1);

// ---- Orchestrator: task decomposition ----
export const TaskSpecSchema = z.object({
  goal: str,
  requirements: z.array(str),
  constraints: z.array(z.string()),
  acceptanceCriteria: z.array(str).min(1),
});

export const TASK_SPEC_SHAPE = `{
  "goal": string,                 // one-sentence goal
  "requirements": string[],       // concrete functional requirements
  "constraints": string[],        // stack, existing conventions, things that must not change, "Assumption: ..."
  "acceptanceCriteria": string[]  // checkable conditions that define done (at least one)
}`;

// ---- Orchestrator: decision after a rejected review ----
export const DecisionSchema = z.object({
  action: z.enum(['fix', 'stop']),
  reason: str,
  instructions: z.string(),
});

export const DECISION_SHAPE = `{
  "action": "fix" | "stop",
  "reason": string,       // why this action
  "instructions": string  // for "fix": precise instructions for the coder; for "stop": ""
}`;

// ---- Gemini: plan ----
export const PlanSchema = z.object({
  summary: str,
  steps: z
    .array(
      z.object({
        id: str,
        description: str,
        files: z.array(z.string()),
      }),
    )
    .min(1),
  verifyCommands: z.array(z.string()),
  acceptanceCriteria: z.array(str).min(1),
  risks: z.array(z.string()),
});

export const PLAN_SHAPE = `{
  "summary": string,
  "steps": [{ "id": string, "description": string, "files": string[] }],
  "verifyCommands": string[],
  "acceptanceCriteria": string[],
  "risks": string[]
}`;

// ---- Gemini: review ----
export const ReviewSchema = z.object({
  approved: z.boolean(),
  summary: str,
  issues: z.array(
    z.object({
      severity: z.enum(['critical', 'major', 'minor']),
      file: z.string(),
      description: str,
      suggestion: z.string(),
    }),
  ),
});

export const REVIEW_SHAPE = `{
  "approved": boolean,
  "summary": string,
  "issues": [{ "severity": "critical" | "major" | "minor", "file": string, "description": string, "suggestion": string }]
}`;

// ---- Orchestrator: Goal / Epic DAG decomposition (/goal) ----
export const GoalPlanSchema = z.object({
  epicSummary: str,
  subtasks: z
    .array(
      z.object({
        title: str,
        prompt: str,
      }),
    )
    .min(1)
    .max(6),
});

export const GOAL_PLAN_SHAPE = `{
  "epicSummary": string,
  "subtasks": [
    {
      "title": string,  // short title (3-10 words)
      "prompt": string  // self-contained implementation & verification task prompt
    }
  ]
}`;
