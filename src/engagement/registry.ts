import { Graph } from '../adapters/meta/graph.js';
import type { FetchFn, Support } from '../adapters/types.js';
import type { Config } from '../config.js';
import {
  FacebookEngagement,
  GbpEngagement,
  InstagramEngagement,
  LinkedInOrgEngagement,
  NOT_SUPPORTED,
  ThreadsEngagement,
  YouTubeEngagement,
  type EngagementClient,
} from './clients.js';
import { MockEngagement } from './mock.js';

export type EngagementRegistry = Map<string, EngagementClient>;

export function buildEngagement(cfg: Config, fetchFn: FetchFn): EngagementRegistry {
  const graph = new Graph(cfg.META_GRAPH_VERSION, fetchFn);
  const clients: EngagementClient[] = [
    new FacebookEngagement(graph),
    new InstagramEngagement(graph),
    new ThreadsEngagement(fetchFn),
    new YouTubeEngagement(fetchFn),
    new GbpEngagement(fetchFn),
    new LinkedInOrgEngagement(cfg.LINKEDIN_API_VERSION, fetchFn),
  ];
  if (cfg.ENABLE_MOCK_PLATFORM) clients.push(new MockEngagement());
  return new Map(clients.map((c) => [c.platform, c]));
}

/** What a platform offers for engagement, for list_accounts / errors. */
export function engagementSupport(
  reg: EngagementRegistry,
  platform: string,
): { comments: Support; hide: Support; reviews: Support } {
  const c = reg.get(platform);
  if (c) return { comments: c.comments, hide: c.hide, reviews: c.reviews };
  const n = NOT_SUPPORTED[platform] ?? {
    reason: `${platform} has no engagement integration.`,
    docUrl: '',
  };
  const s: Support = { supported: false, reason: n.reason, docUrl: n.docUrl };
  return { comments: s, hide: s, reviews: s };
}
