import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Caller, Deps } from '../context.js';
import { asActor } from '../db/scope.js';
import { DEFAULT_CATEGORIES } from '../analytics/calendar.js';
import { RULES, RULES_VERSION } from '../rules/platforms.js';
import { TEMPLATE_HELP } from '../studio/templates.js';
import { findBrand, listBrands } from '../db/repo.js';
import { listPosts } from '../services/posts.js';

const brandArg = z.string().min(1).max(100).describe('Brand id or slug, from list_brands.');
const dateArg = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .describe('YYYY-MM-DD');

function json(uri: string, body: unknown) {
  return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(body) }] };
}

function userText(text: string) {
  return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] };
}

/**
 * Resources and prompts. Resources read through the same RLS scope as tools
 * (asActor), so a caller only ever sees brands it may see.
 */
export function registerPromptsAndResources(server: McpServer, deps: Deps, caller: Caller): void {
  const brands = () => asActor(caller.actor, () => listBrands(deps.db, caller.brandAccess));
  const brandOf = async (slug: string) => {
    const b = await asActor(caller.actor, () => findBrand(deps.db, slug));
    if (!b || (caller.brandAccess !== 'all' && !caller.brandAccess.includes(b.id)))
      throw new Error('Brand not found');
    return b;
  };
  const perBrand = (suffix: string, label: string) =>
    new ResourceTemplate(`brand://{slug}/${suffix}`, {
      list: async () => ({
        resources: (await brands()).map((b) => ({
          uri: `brand://${b.slug}/${suffix}`,
          name: `${b.name} ${label}`,
          mimeType: 'application/json',
        })),
      }),
    });

  // ---------------- resources ----------------

  server.registerResource(
    'platform-rules',
    'rules://platforms',
    {
      title: 'Platform rules',
      description: `Caption/hashtag/media limits per platform, with sources (rules version ${RULES_VERSION}).`,
      mimeType: 'application/json',
    },
    async (uri) => json(uri.href, { version: RULES_VERSION, rules: RULES }),
  );

  server.registerResource(
    'templates',
    'templates://studio',
    {
      title: 'Graphic templates and content categories',
      description:
        'Fields each render_graphic template takes, and the default content categories used by suggest_slots and content_mix_report.',
      mimeType: 'application/json',
    },
    async (uri) =>
      json(uri.href, { graphic_templates: TEMPLATE_HELP, content_categories: DEFAULT_CATEGORIES }),
  );

  server.registerResource(
    'brand-kit',
    perBrand('kit', 'brand kit'),
    {
      title: 'Brand kit',
      description: "Voice, colours, fonts, hashtags, do/don't words for a brand.",
      mimeType: 'application/json',
    },
    async (uri, vars) => {
      const b = await brandOf(String(vars.slug));
      return json(uri.href, {
        name: b.name,
        profile: b.profile,
        brand_kit: b.brand_kit,
        timezone: b.timezone,
      });
    },
  );

  server.registerResource(
    'content-calendar',
    perBrand('calendar', 'content calendar'),
    {
      title: 'Content calendar',
      description:
        'Posts for a brand from today to 30 days ahead (status, local time, platforms, category).',
      mimeType: 'application/json',
    },
    async (uri, vars) => {
      const b = await brandOf(String(vars.slug));
      const now = deps.now();
      const to = new Date(now.getTime() + 30 * 86_400_000);
      const page = await listPosts(deps, caller, {
        brand: b.id,
        from: now.toISOString(),
        to: to.toISOString(),
        limit: 50,
      });
      return json(uri.href, { brand: b.slug, timezone: b.timezone, ...page });
    },
  );

  // ---------------- prompts ----------------

  server.registerPrompt(
    'daily_posting_run',
    {
      description:
        "Daily run for one brand: check accounts, pick media, write and schedule today's posts.",
      argsSchema: { brand: brandArg },
    },
    ({ brand }) =>
      userText(`Run today's social posting for brand "${brand}":
1. get_brand and list_accounts. If an account is unhealthy or needs reconnect, report the get_connect_link link and skip that platform.
2. list_posts for today and tomorrow so nothing is posted twice. suggest_slots(brand, days:2) gives free times that respect the caps.
3. Pick unused media: list_media(unused:true), or import_media from the brand Drive folder.
4. Write captions in the brand voice, per platform; read rules://platforms for limits (Instagram: hashtags, no links; LinkedIn: professional; Facebook: conversational, link allowed; TikTok/YouTube: video only).
5. validate_post, then create_post with a category, when={type:"at", local:<slot>} or {type:"next_slot"}, and an idempotency_key like "${brand}-<date>-<n>".
6. Report what was scheduled (scheduled_local) and any approval_url a human must open. Approvers also get the link by email.`),
  );

  server.registerPrompt(
    'plan_week',
    {
      description: 'Plan a week of posts for a brand and create them as scheduled posts.',
      argsSchema: { brand: brandArg, week_start: dateArg },
    },
    ({ brand, week_start }) =>
      userText(`Plan a week of social posts for "${brand}" starting ${week_start}.
1. get_brand (voice, services, content_mix, policy caps) and list_posts for that week.
2. content_mix_report(brand) shows which categories are under target; best_times(brand) shows when the audience engages.
3. suggest_slots(brand, from:"${week_start}", days:7) gives free, cap-respecting slots with a suggested_category each.
4. For each slot write a post for that category, using media from list_media(unused:true) or render_graphic/make_video.
5. validate_post → create_post with when={type:"at", local:<slot.when>}, category, and a unique idempotency_key ("${brand}-${week_start}-<n>").
6. Summarise the week as a table: day, time, platforms, category, caption opening, approval needed.`),
  );

  server.registerPrompt(
    'reply_to_new_comments',
    {
      description:
        'Work through the comment and review inbox for a brand: answer what can be answered, flag the rest.',
      argsSchema: { brand: brandArg },
    },
    ({ brand }) =>
      userText(`Handle new comments and reviews for "${brand}":
1. get_brand for the voice. list_comments(brand, status:"needs_reply", refresh:true) and list_reviews(brand, status:"needs_reply").
2. Skip spam (hide_comment if the policy allows it). Never argue; never promise refunds, prices or legal outcomes.
3. For questions and positive comments write a short, specific reply in the brand voice and call reply_to_comment / reply_to_review with an idempotency_key ("${brand}-reply-<item_id>").
4. Negative, legal and sensitive items are always drafted for a human: the server returns an approval_url instead of sending. Write a calm reply that offers to continue in private.
5. Report: replies sent, replies waiting for approval (with approval_url), items hidden, and anything a human must handle personally.`),
  );

  server.registerPrompt(
    'weekly_client_report',
    {
      description: 'Write the weekly client report from weekly_report_data.',
      argsSchema: { brand: brandArg, week_start: dateArg.optional() },
    },
    ({ brand, week_start }) =>
      userText(`Write the weekly social media report for "${brand}"${week_start ? ` for the week starting ${week_start}` : ' for last week'}.
1. weekly_report_data(brand${week_start ? `, week_start:"${week_start}"` : ''}) gives totals, week-over-week deltas, per-platform numbers and top posts.
2. top_posts(brand, days:7) and best_times(brand) add detail; list_comments(brand, status:"open") shows what is still waiting.
3. Write for a busy business owner: 3 headline numbers with the change versus last week, what worked (top 3 posts and why), what to change, and next week's plan.
4. Say plainly when a number is missing (metrics not yet collected or a platform not connected). Never invent figures.`),
  );

  server.registerPrompt(
    'monthly_client_report',
    {
      description: 'Make the monthly client report: the PDF link plus a short cover message.',
      argsSchema: {
        brand: brandArg,
        month: z
          .string()
          .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
          .optional()
          .describe('YYYY-MM; default last month'),
      },
    },
    ({ brand, month }) =>
      userText(`Prepare the monthly social media report for "${brand}"${month ? ` for ${month}` : ' for last month'}.
1. monthly_report_data(brand${month ? `, month:"${month}"` : ''}) gives totals with month-over-month change, per-platform numbers, top posts, posts that did not publish and next month's plan.
2. make_monthly_report with the same arguments renders the PDF (cover, KPIs, top posts with thumbnails, platform breakdown, next month) and returns a link valid 30 days that opens without sign-in.
3. Write a short message for the client to go with the link: 3 headline numbers with the change versus the previous month, what worked, and next month's focus. Say plainly when a number is missing. Never invent figures.
4. The link is private to the client: give it to the human to send, never post it publicly.`),
  );

  server.registerPrompt(
    'onboard_brand',
    {
      description:
        'Set up a new client brand: profile, voice, policy, posting slots and account connections.',
      argsSchema: {
        name: z.string().min(1).max(100).describe('Business name'),
        website: z.string().max(300).optional().describe('Website, if any'),
      },
    },
    ({ name, website }) =>
      userText(`Onboard the new brand "${name}"${website ? ` (${website})` : ''}.
1. Ask the human for anything missing: country and time zone, services, target customers, tone of voice, words to avoid, required disclaimers, posting days and times, which platforms, who approves posts.
2. onboard_brand with slug, name, timezone, profile (services, audience, voice, content_mix), brand_kit (colours, fonts, default hashtags, banned words), posting_slots, platforms, and the client's owners and managers (their Google emails). Try it with dry_run:true first and show the human what will be created.
3. It returns a connect link per platform: give them to the client (each works once, for 24 hours). Platforms still awaiting API approval say so; connect those later.
4. Keep the safe default policy (approve_first). Only loosen it with set_policy if the human asks; that itself needs approval.
5. upload_brand_asset for the logo and any licensed music.
6. Call onboard_brand again with the same slug as things get done: it skips what is connected and returns the updated checklist (ready:true when every item is done). Then run plan_week for the first week.`),
  );
}
