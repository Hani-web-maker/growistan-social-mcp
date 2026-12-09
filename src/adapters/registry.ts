import type { Config } from '../config.js';
import { LinkedInAdapter } from './linkedin.js';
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
  if (cfg.ENABLE_MOCK_PLATFORM) reg.register(new MockAdapter(cfg.PUBLIC_BASE_URL));
  return reg;
}
