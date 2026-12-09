import type { Config } from '../config.js';
import { pinterestBase } from '../connect/providers.js';
import { GbpAdapter } from './gbp.js';
import { LinkedInOrgAdapter } from './linkedin-org.js';
import { LinkedInAdapter } from './linkedin.js';
import { PinterestAdapter } from './pinterest.js';
import { ThreadsAdapter } from './threads.js';
import { TikTokAdapter } from './tiktok.js';
import { XAdapter } from './x.js';
import { YouTubeAdapter } from './youtube.js';
import { FacebookAdapter } from './meta/facebook.js';
import { Graph } from './meta/graph.js';
import { InstagramAdapter } from './meta/instagram.js';
import { MockAdapter } from './mock.js';
import type { FetchFn, PlatformAdapter } from './types.js';

export class AdapterRegistry {
  private readonly map = new Map<string, PlatformAdapter>();

  register(a: PlatformAdapter): this {
    this.map.set(a.platform, a);
    return this;
  }

  get(platform: string): PlatformAdapter | undefined {
    return this.map.get(platform);
  }

  platforms(): string[] {
    return [...this.map.keys()];
  }
}

export function buildRegistry(cfg: Config, fetchFn: FetchFn): AdapterRegistry {
  const reg = new AdapterRegistry();
  const graph = new Graph(cfg.META_GRAPH_VERSION, fetchFn);
  reg.register(new FacebookAdapter(graph)).register(new InstagramAdapter(graph));
  reg.register(new LinkedInAdapter(cfg.LINKEDIN_API_VERSION, fetchFn));
  reg.register(new LinkedInOrgAdapter(cfg.LINKEDIN_API_VERSION, fetchFn));
  reg.register(new GbpAdapter(fetchFn));
  reg.register(new YouTubeAdapter(fetchFn));
  reg.register(new TikTokAdapter(fetchFn, () => cfg.TIKTOK_AUDIT === 'approved'));
  reg.register(new PinterestAdapter(fetchFn, () => pinterestBase(cfg)));
  reg.register(new ThreadsAdapter(fetchFn));
  // X is registered even when off: the access gate (rules/access.ts) refuses it with a clear reason.
  reg.register(new XAdapter(fetchFn));
  if (cfg.ENABLE_MOCK_PLATFORM) reg.register(new MockAdapter(cfg.PUBLIC_BASE_URL));
  return reg;
}
