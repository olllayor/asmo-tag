// The automatic check that reviews each write before it runs. A separate model call gives the
// verdict. It is a model and can be wrong: grants, membership and budget are the hard limits.
import { z } from 'zod';
import { usageSchema } from './core.js';

export const maxConsecutiveBlocks = 3;

export type CheckInput = {
  // The stored action. Written by the assistant, so it is data and never evidence of permission.
  action: { tool: string; input: unknown; hash: string };
  // Trusted: what the requester and the people who steered the task said, oldest first.
  // `scheduled` marks a routine's stored instruction, which runs unattended.
  // `answering` is what the assistant had posted when the person replied. It is untrusted and only
  // gives a short reply such as "yes" its meaning.
  requests: { authorId: string; at: string; text: string; scheduled?: boolean; answering?: string }[];
  allowRules: string[];
  repositories: string[];
  // Untrusted. These can only make the verdict stricter.
  chatMessages: { authorId?: string; at: string; text: string }[];
  // Untrusted. The message the request replied to, so "this" has a meaning.
  repliedTo?: string;
  maxOutputTokens: number;
};

export const checkResultSchema = z.object({
  // Null when the model refused, was cut off or answered in the wrong shape.
  verdict: z.enum(['allow', 'block']).nullable(),
  reason: z.string(),
  model: z.string(),
  usage: usageSchema,
});
export type CheckResult = z.infer<typeof checkResultSchema>;

export interface WriteChecker {
  readonly simulated: boolean;
  readonly model: string;
  check(input: CheckInput, signal: AbortSignal): Promise<CheckResult>;
}

// Token shapes that no request or allow rule can clear. The checker covers what these miss.
const credential = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|ntn_|secret_|sk-)[A-Za-z0-9_-]{20,}|\bAKIA[0-9A-Z]{16}\b|\bxox[abprs]-[A-Za-z0-9-]{10,}|\b\d{8,10}:[A-Za-z0-9_-]{35}|\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
export const hasCredential = (text: string) => text.search(credential) >= 0;
export const redactCredentials = (text: string) => text.replace(credential, '[redacted]');
