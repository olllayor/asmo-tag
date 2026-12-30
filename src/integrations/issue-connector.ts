import type { Effect, IssueConnector } from '../core.js';
import { effectSchema, githubReadTools } from '../core.js';
import { createGitHubConnector } from '../connectors/github.js';
import type { IntegrationService } from './index.js';

export function createIntegrationIssueConnector(service: IntegrationService, options: { fetch?: typeof globalThis.fetch } = {}): IssueConnector {
  const fetcher = options.fetch ?? globalThis.fetch;
  async function run<T>(effect: Effect, operation: (connector: IssueConnector) => Promise<T>) {
    return service.withGitHubForEffect(effect, async (credential, gate) => {
      const guardedFetch: typeof globalThis.fetch = async (input, init) => { await gate(); return fetcher(input, init); };
      return operation(createGitHubConnector({ token: credential.accessToken, allowedRepositories: credential.repositories, fetch: guardedFetch }));
    });
  }
  return {
    simulated: false,
    invoke: (effect, signal) => run(effect, connector => connector.invoke(effect, signal)),
    reconcile: async (rawEffect, signal) => {
      const effect = effectSchema.parse(rawEffect);
      if (githubReadTools.includes(effect.call.name)) return { kind: 'absent', proof: 'GitHub issue listing, search and lookup are explicit read-only endpoints. It cannot create a durable mutation. A fresh authorized read is safe.' };
      return run(effect, connector => connector.reconcile(effect, signal));
    },
  };
}
