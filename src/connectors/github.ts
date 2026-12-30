import { z } from 'zod';
import type { Effect, IssueConnector } from '../core.js';
import { bound } from '../limits.js';
import { correlationMarker, parseEffect, receiptSchema, reconciliationSchema } from './boundary.js';

const issueSchema = z.object({
  id: z.number().int().positive(),
  number: z.number().int().positive(),
  html_url: z.string().url(),
  title: z.string(),
  body: z.string().nullable(),
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])).default([]),
  pull_request: z.unknown().optional(),
});
type Issue = z.infer<typeof issueSchema>;
// Reads need more than writes and reconciliation do.
const readIssueSchema = issueSchema.extend({ state: z.string(), updated_at: z.string() });
type ReadIssue = z.infer<typeof readIssueSchema>;
const userSchema = z.object({ login: z.string() }).nullable();
const detailSchema = readIssueSchema.extend({ user: userSchema, comments: z.number().int().nonnegative() });
const commentSchema = z.object({ user: userSchema, body: z.string().nullish(), created_at: z.string() });
const searchSchema = z.object({
  total_count: z.number().int().nonnegative(),
  incomplete_results: z.boolean(),
  items: z.array(readIssueSchema.extend({ repository_url: z.string() })).max(100),
});
const resultBytes = 25_000;
const searchPageSize = 30;

class GitHubStatusError extends Error {
  constructor(readonly status: number) {
    super(`GitHub request failed (status ${status}); write outcome may be unknown`);
  }
}

// Only plain words reach GitHub. Without ':', quotes, parentheses, a leading '-' or
// AND/OR/NOT, a query cannot add a qualifier or escape the repository restriction.
function searchTerms(query: string) {
  return query
    .split(/[^\p{L}\p{M}\p{N}_.-]+/u)
    .map((word) => word.replace(/^-+/, ''))
    .filter((word) => /[\p{L}\p{N}]/u.test(word) && !/^(and|or|not)$/i.test(word))
    .join(' ');
}

function isIssueUrl(issue: Issue, repository: string) {
  const expected = `https://github.com/${repository}/issues/${issue.number}`;
  return issue.html_url.toLowerCase() === expected.toLowerCase();
}

function labelNames(issue: Issue) {
  return issue.labels.map((label) => (typeof label === 'string' ? label : label.name));
}

function summary(issue: ReadIssue, repository: string) {
  if (!isIssueUrl(issue, repository)) throw new Error('GitHub returned an unexpected issue URL');
  const labels = labelNames(issue);
  return {
    number: issue.number,
    title: bound(issue.title, 1_000, '…'),
    state: issue.state,
    labels: labels.slice(0, 10).map((label) => bound(label, 100, '…')),
    ...(labels.length > 10 ? { omittedLabels: labels.length - 10 } : {}),
    updated: issue.updated_at,
    url: issue.html_url,
  };
}

function row(issue: ReadIssue, repository: string) {
  const text = (issue.body ?? '').replace(/<!--[\s\S]*?(-->|$)/g, '').replace(/\s+/g, ' ').trim();
  return { ...summary(issue, repository), excerpt: bound(text, 160, '…') };
}

// Drops trailing rows until the result fits. Every row is bounded, so this always ends.
function listResult(repository: string, rows: ReturnType<typeof row>[], coverage: string, extra = {}) {
  for (let count = rows.length; ; count--) {
    const content = JSON.stringify({
      simulated: false,
      repository,
      ...extra,
      issues: rows.slice(0, count),
      coverage:
        count < rows.length ? `${coverage} ${rows.length - count} rows omitted to fit the result budget.` : coverage,
    });
    if (Buffer.byteLength(content) <= resultBytes || count === 0) return content;
  }
}

function detailResult(
  repository: string,
  issue: z.infer<typeof detailSchema>,
  comments: z.infer<typeof commentSchema>[],
) {
  const body = issue.body ?? '';
  let bodyBytes = 16_000;
  let shown = comments.length;
  while (true) {
    const kept = comments.slice(0, shown);
    const truncation = [
      ...(Buffer.byteLength(body) > bodyBytes ? ['The issue body is shortened.'] : []),
      ...(kept.some((comment) => Buffer.byteLength(comment.body ?? '') > 2_000) ? ['Long comments are shortened.'] : []),
      ...(issue.comments > shown ? [`Only the first ${shown} of ${issue.comments} comments are included.`] : []),
    ];
    const content = JSON.stringify({
      simulated: false,
      repository,
      issue: {
        ...summary(issue, repository),
        author: issue.user?.login ?? null,
        body: bound(body, bodyBytes, '\n[Truncated]'),
        comments: kept.map((comment) => ({
          author: comment.user?.login ?? null,
          created: comment.created_at,
          body: bound(comment.body ?? '', 2_000, '\n[Truncated]'),
        })),
      },
      truncation,
    });
    if (Buffer.byteLength(content) <= resultBytes) return content;
    // Give up later comments first, then body text.
    if (shown) shown--;
    else bodyBytes = Math.floor(bodyBytes / 2);
  }
}
type Options = { token: string; allowedRepositories: string[]; fetch?: typeof globalThis.fetch };

export function createGitHubConnector(options: Options): IssueConnector {
  const token = z.string().min(1).parse(options.token);
  const allowedRepositories = new Set(
    z
      .array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/))
      .min(1)
      .parse(options.allowedRepositories)
      .map((repository) => repository.toLowerCase()),
  );
  const fetcher = options.fetch ?? globalThis.fetch;
  function authorized(rawEffect: Effect) {
    const effect = parseEffect(rawEffect);
    if (!allowedRepositories.has(effect.call.input.repository.toLowerCase()))
      throw new Error('GitHub repository is not allowlisted');
    return effect;
  }
  function receipt(issue: Issue, repository: string) {
    if (!isIssueUrl(issue, repository)) throw new Error('GitHub returned an unexpected issue URL');
    return receiptSchema.parse({
      providerId: String(issue.id),
      url: issue.html_url,
      content: JSON.stringify({
        simulated: false,
        repository,
        number: issue.number,
        title: issue.title,
        body: issue.body ? (issue.body.length > 2000 ? `${issue.body.slice(0, 2000)}\n[Issue body truncated]` : issue.body) : null,
        labels: labelNames(issue),
        url: issue.html_url,
      }),
    });
  }
  function repositoryUrl(repository: string) {
    const [owner, repo] = repository.split('/');
    return `https://api.github.com/repos/${encodeURIComponent(owner ?? '')}/${encodeURIComponent(repo ?? '')}`;
  }
  // A body makes the request a POST. Everything else is a GET.
  async function request(url: string, signal: AbortSignal, body?: unknown): Promise<unknown> {
    signal.throwIfAborted();
    const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    let response;
    try {
      response = await fetcher(url, {
        method: body ? 'POST' : 'GET',
        signal: boundedSignal,
        redirect: 'error',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'user-agent': 'asmo-tag',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new Error(
        signal.aborted
          ? 'GitHub request canceled; write outcome may be unknown'
          : 'GitHub request failed (status unavailable); write outcome may be unknown',
      );
    }
    if (!response.ok) throw new GitHubStatusError(response.status);
    try {
      const reader = response.body?.getReader();
      if (!reader) throw new Error('empty response');
      const decoder = new TextDecoder();
      const chunks: string[] = [];
      let bytes = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > 2_000_000) {
            await reader.cancel();
            throw new Error('response limit');
          }
          chunks.push(decoder.decode(chunk.value, { stream: true }));
        }
      } finally {
        reader.releaseLock();
      }
      chunks.push(decoder.decode());
      return JSON.parse(chunks.join(''));
    } catch {
      throw new Error('GitHub returned an invalid or oversized response; write outcome may be unknown');
    }
  }
  // A definite answer the model can act on is a result. Any other failure throws, and the read is retried.
  function answer(providerId: string, url: string | null, content: string) {
    return receiptSchema.parse({ providerId, url, content });
  }
  function problem(providerId: string, repository: string, error: string) {
    return answer(providerId, null, JSON.stringify({ simulated: false, repository, error }));
  }
  async function listIssues(repository: string, signal: AbortSignal) {
    const issues = z
      .array(readIssueSchema)
      .max(100)
      .parse(await request(`${repositoryUrl(repository)}/issues?state=all&per_page=100&page=1`, signal));
    const rows = issues.filter((issue) => issue.pull_request === undefined).map((issue) => row(issue, repository));
    const coverage =
      'Newest issues from the first page of at most 100 issues and pull requests. Older ones were not retrieved. Excerpts are shortened.';
    return answer(`github-read:${repository}`, null, listResult(repository, rows, coverage));
  }
  async function searchIssues(repository: string, query: string, signal: AbortSignal) {
    const providerId = `github-search:${repository}`;
    const searched = searchTerms(query);
    if (!searched)
      return problem(providerId, repository, 'The query has no searchable words. Use plain keywords.');
    const params = new URLSearchParams({
      q: `repo:${repository} is:issue ${searched}`,
      per_page: String(searchPageSize),
    });
    let found;
    try {
      found = searchSchema.parse(await request(`https://api.github.com/search/issues?${params}`, signal));
    } catch (error) {
      if (error instanceof GitHubStatusError && error.status === 422)
        return problem(providerId, repository, 'GitHub rejected this search. Try simpler keywords. The connection may also be unable to search this repository.');
      throw error;
    }
    // Never trust the qualifier alone: check where every item came from.
    const expected = repositoryUrl(repository).toLowerCase();
    const items = found.items.filter(
      (item) =>
        item.pull_request === undefined &&
        item.repository_url.toLowerCase() === expected &&
        isIssueUrl(item, repository),
    );
    const excluded = found.items.length - items.length;
    const coverage = [
      excluded
        ? `${excluded} results outside this repository's issues were excluded.`
        : `${found.total_count} issues matched; at most ${searchPageSize} best matches were retrieved.`,
      ...(found.incomplete_results ? ['GitHub timed out, so matches may be missing.'] : []),
      'Excerpts are shortened.',
    ].join(' ');
    const rows = items.map((item) => row(item, repository));
    return answer(providerId, null, listResult(repository, rows, coverage, { searched }));
  }
  async function getIssue(repository: string, number: number, signal: AbortSignal) {
    const providerId = `github-issue:${repository}#${number}`;
    const url = `${repositoryUrl(repository)}/issues/${number}`;
    try {
      const raw = await request(url, signal);
      if (issueSchema.parse(raw).pull_request !== undefined)
        return problem(providerId, repository, `#${number} is a pull request, not an issue. Pull requests are not supported.`);
      const issue = detailSchema.parse(raw);
      if (issue.number !== number) throw new Error('GitHub returned a different issue');
      const comments = z
        .array(commentSchema)
        .max(100)
        .parse(await request(`${url}/comments?per_page=30`, signal));
      const content = detailResult(repository, issue, comments);
      return answer(providerId, issue.html_url, content);
    } catch (error) {
      if (error instanceof GitHubStatusError && (error.status === 404 || error.status === 410))
        return problem(providerId, repository, `Issue #${number} was not found. It may not exist, was deleted or moved, or the connection cannot see it.`);
      throw error;
    }
  }
  return {
    simulated: false,
    async invoke(rawEffect, signal) {
      const effect = authorized(rawEffect);
      const repository = effect.call.input.repository;
      if (effect.call.name === 'github_read_issues') return listIssues(repository, signal);
      if (effect.call.name === 'github_search_issues') return searchIssues(repository, effect.call.input.query, signal);
      if (effect.call.name === 'github_get_issue') return getIssue(repository, effect.call.input.number, signal);
      const { title, body, labels } = effect.call.input;
      const issue = issueSchema.parse(
        await request(`${repositoryUrl(repository)}/issues`, signal, {
          title,
          body: `${body}\n\n${correlationMarker(effect)}`,
          labels,
        }),
      );
      return receipt(issue, repository);
    },
    async reconcile(rawEffect, signal) {
      const effect = authorized(rawEffect);
      if (effect.call.name !== 'github_create_issue')
        return { kind: 'absent', proof: `${effect.call.name} is a read-only operation. It cannot create an external mutation; a fresh read is safe after current authorization is checked.` };
      const repository = effect.call.input.repository;
      const marker = correlationMarker(effect);
      try {
        for (let page = 1; page <= 10; page++) {
          const issues = z
            .array(issueSchema)
            .max(100)
            .parse(await request(`${repositoryUrl(repository)}/issues?state=all&per_page=100&page=${page}`, signal));
          const matches = issues.filter((issue) => issue.pull_request === undefined && issue.body?.includes(marker));
          if (matches.length > 1)
            return {
              kind: 'unknown',
              reason: 'Multiple GitHub issues contain this effect marker; manual reconciliation required.',
            };
          const match = matches[0];
          if (match) return reconciliationSchema.parse({ kind: 'found', receipt: receipt(match, repository) });
          if (issues.length < 100) break;
        }
        return {
          kind: 'unknown',
          reason:
            'No positive GitHub effect marker was found in the bounded issue scan. Absence is not proven; do not retry the write blindly.',
        };
      } catch {
        return {
          kind: 'unknown',
          reason:
            'GitHub reconciliation could not establish a positive effect marker match; do not retry the write blindly.',
        };
      }
    },
  };
}
