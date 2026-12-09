import { VERSION } from '../version.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Caller, Deps } from '../context.js';
import { scrubSecrets } from '../lib/secrets.js';
import { registerPromptsAndResources } from './prompts.js';
import { OnboardInput, onboardBrand } from '../services/onboard.js';
import { makeMonthlyReport, MonthlyReportInput, monthlyReportData } from '../services/reports.js';
import {
  ListTeamInput,
  listTeam,
  RemoveMemberInput,
  removeMember,
  SetMemberInput,
  setMember,
} from '../services/team.js';
import {
  audit,
  getGlobalKill,
  IdempotencyConflict,
  listAudit,
  setGlobalKill,
  withIdempotency,
} from '../db/repo.js';
import { asActor } from '../db/scope.js';
import { sha256Hex, stableStringify } from '../lib/crypto.js';
import { hasNul } from '../lib/cursor.js';
import { ToolError } from '../lib/errors.js';
import { deletePublishedPost } from '../services/delete.js';
import { getPostMetrics } from '../services/metrics.js';
import {
  HideInput,
  hideComment,
  ListInboxInput,
  listComments,
  listReviews,
  ReplyInput,
  replyToComment,
  replyToReview,
} from '../services/engagement.js';
import {
  BestTimesInput,
  bestTimesFor,
  TopPostsInput,
  topPosts,
  WeeklyReportInput,
  weeklyReportData,
} from '../services/analytics.js';
import {
  ContentMixInput,
  contentMixReport,
  SuggestSlotsInput,
  suggestSlotsFor,
} from '../services/calendar.js';
import { formatLocal } from '../lib/time.js';
import { PolicyPatchSchema } from '../policy/schema.js';
import { platformAccess } from '../rules/access.js';
import { CONNECT_PLATFORMS, PUBLISH_PLATFORMS } from '../domain.js';
import { compactRules, RULES, RULES_VERSION } from '../rules/platforms.js';
import { TEMPLATE_HELP } from '../studio/templates.js';
import { createConnectLink, listAccountsView } from '../services/accounts.js';
import {
  brandView,
  listBrandsView,
  policyOf,
  requireBrand,
  setPaused,
  setPolicy,
  upsertBrand,
  UpsertBrandInput,
} from '../services/brands.js';
import { importMedia, listMedia, MediaSourceSchema, prepareMedia } from '../services/media.js';
import {
  getStudioJob,
  ImportDriveFolderInput,
  importDriveFolder,
  listBrandAssets,
  MakeVideoInput,
  makeVideo,
  RenderGraphicInput,
  renderGraphic,
  retireBrandAsset,
  UploadBrandAssetInput,
  uploadBrandAsset,
} from '../services/studio.js';
import {
  cancelPost,
  CreatePostInput,
  createPost,
  getPost,
  ListPostsInput,
  listPosts,
  retryTarget,
  UpdatePostInput,
  updatePost,
  validatePost,
} from '../services/posts.js';

export const SERVER_INSTRUCTIONS = `Growistan Social: agency social media manager for many brands. Platforms: Facebook Pages, Instagram, Threads, LinkedIn (profile and company page), Google Business Profile, YouTube, TikTok and Pinterest (X only when the operator enables it). get_platform_rules shows which are live and which await platform approval.

How to work:
1. list_brands → pick the brand (id or slug). get_brand shows its voice, hashtags, time zone, content mix and policy.
2. list_accounts(brand) shows connected accounts and health. If one is missing or needs reconnect, get_connect_link and give the link to the human.
3. Media: import_media (Drive path like "Social/Photos", Drive file, public URL or base64) → media_id. render_graphic and make_video build branded graphics and videos; prepare_media previews platform crops.
4. Plan: suggest_slots gives free times that respect caps and spacing; content_mix_report and best_times show what to post and when. Give each post a category.
5. validate_post first, then create_post with an idempotency_key. Times are brand-local unless you pass a timezone: when={type:"at", local:"2026-12-08T10:00"}.
6. The server enforces each brand's policy (autonomy, caps, duplicate captions and look-alike photos, banned words, disclaimers, kill switch). If something needs approval the result has an approval_url; approvers are also emailed. Never try to work around a block: follow the "fix" in the error.
7. Engagement: list_comments and list_reviews are a unified inbox (newest first, needs_reply by default). reply_to_comment / reply_to_review send or, for negative, legal or sensitive items, draft for approval.
8. Results: get_post, get_metrics, top_posts, weekly_report_data and monthly_report_data; make_monthly_report turns the month into a PDF for the client with a 30-day link. Scheduled posts publish from the server even when no chat is open.
9. New client: onboard_brand creates the brand, adds the client's owners and managers and returns connect links and a checklist; call it again as things get done. Team: list_team, set_team_member, remove_team_member (owners). Each person sees only their brands; a tool their role does not allow returns forbidden.
Write tools accept dry_run:true (preview, no changes) and idempotency_key (the same call twice never posts twice). Prompts: daily_posting_run, plan_week, reply_to_new_comments, weekly_client_report, monthly_client_report, onboard_brand. Resources: rules://platforms, templates://studio, brand://{slug}/kit, brand://{slug}/calendar.`;

const brandArg = z.string().min(1).max(100).describe('Brand id (uuid) or slug, from list_brands.');
const idem = z
  .string()
  .min(8)
  .max(200)
  .optional()
  .describe(
    'Unique key for this action; repeating the call with the same key returns the first result.',
  );

type Handler<S extends z.ZodTypeAny> = (args: z.infer<S>, caller: Caller) => Promise<unknown>;

function ok(result: unknown): CallToolResult {
  return { content: [{ type: 'text', text: scrubSecrets(JSON.stringify(result)) }] };
}

function fail(err: ToolError): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: scrubSecrets(JSON.stringify(err.toJSON())) }],
  };
}

export function buildMcpServer(deps: Deps, caller: Caller): McpServer {
  const server = new McpServer(
    { name: 'growistan-social', version: VERSION },
    { instructions: SERVER_INSTRUCTIONS, capabilities: { logging: {} } },
  );

  function tool<S extends z.ZodObject>(
    name: string,
    description: string,
    schema: S,
    hints: {
      readOnly?: boolean;
      destructive?: boolean;
      idempotent?: boolean;
      /** Role needed on the brand; default viewer for read-only tools, manager otherwise. */
      role?: 'viewer' | 'manager' | 'owner';
    },
    handler: Handler<S>,
  ): void {
    const need = hints.role ?? (hints.readOnly ? 'viewer' : 'manager');
    const scoped: Caller = { ...caller, need };
    server.registerTool(
      name,
      {
        description,
        // Every write tool takes an idempotency_key (the server dedupes; see withIdempotency).
        inputSchema:
          hints.readOnly || 'idempotency_key' in schema.shape
            ? schema
            : schema.extend({ idempotency_key: idem }),
        annotations: {
          readOnlyHint: hints.readOnly ?? false,
          destructiveHint: hints.destructive ?? false,
          idempotentHint: hints.idempotent ?? false,
          openWorldHint: !hints.readOnly,
        },
      },
      (async (args: z.infer<S>) =>
        // Every tool call runs in its own RLS scope as the signed-in person.
        asActor(caller.actor, async () => {
          const log = deps.log.child({
            tool: name,
            req: caller.actor.requestId,
            client: caller.actor.id,
          });
          try {
            const a = args as Record<string, unknown>;
            // Postgres text cannot hold NUL; refuse it here rather than fail in a query.
            if (hasNul(a))
              throw new ToolError(
                'invalid_text',
                'The input contains a NUL character (\\u0000), which is not allowed in text.',
                'Remove control characters from the text and call again.',
              );
            const key =
              typeof a.idempotency_key === 'string' && name !== 'create_post' && !a.dry_run
                ? a.idempotency_key
                : undefined;
            if (key) {
              const { result, replayed } = await withIdempotency(
                deps.db,
                `${name}:${caller.actor.id}`,
                key,
                sha256Hex(stableStringify(a)),
                () => handler(args, scoped),
              );
              return ok(replayed ? { ...(result as object), idempotent_replay: true } : result);
            }
            return ok(await handler(args, scoped));
          } catch (err) {
            if (err instanceof ToolError) return fail(err);
            if (err instanceof IdempotencyConflict)
              return fail(
                new ToolError(
                  'idempotency_conflict',
                  err.message,
                  'Use a new idempotency_key for a different action.',
                ),
              );
            log.error({ err }, 'tool failed');
            return fail(
              new ToolError(
                'internal_error',
                `Something went wrong on the server (request ${caller.actor.requestId ?? 'n/a'}).`,
                'Try again in a minute; if it repeats, tell a Growistan admin and quote the request id.',
              ),
            );
          }
        })) as never,
    );
  }

  // ---------------- brands ----------------

  tool(
    'list_brands',
    'List the brands (clients) you can manage, with time zone, autonomy and pause state. Start here.',
    z.object({}),
    { readOnly: true },
    (_a, caller) => listBrandsView(deps, caller),
  );

  tool(
    'get_brand',
    "Full brand details: profile (industry, location, services, website, phone), brand kit (colours, fonts, voice, do/don't words, default hashtags, CTA), posting slots and policy. Read this before writing captions.",
    z.object({ brand: brandArg }),
    { readOnly: true },
    async (a, caller) => brandView(await requireBrand(deps, caller, a.brand), true),
  );

  tool(
    'upsert_brand',
    'Create a brand (omit `brand`; needs slug, name, timezone) or update one (pass `brand`). Merges profile and brand_kit fields. New brands start with a safe policy (approve_first); loosening it needs human approval via set_policy.',
    UpsertBrandInput,
    {},
    (a, caller) => upsertBrand(deps, caller, a),
  );

  tool(
    'list_accounts',
    'Connected social accounts for a brand with health: token validity, days to expiry, last post, last error. Use account_id values as create_post targets when a brand has several accounts on one platform.',
    z.object({ brand: brandArg }),
    { readOnly: true },
    (a, caller) => listAccountsView(deps, caller, a.brand),
  );

  tool(
    'get_connect_link',
    'One-time URL (valid 24 h) for a human to connect an account: platform "facebook" (Pages + their linked Instagram), "instagram" (same as facebook), "linkedin" (personal profile), "linkedin_org" (LinkedIn company pages), "gbp" (Google Business Profile locations), "youtube", "tiktok", "pinterest" (boards), "threads", "x", or "google_drive" (read-only Drive for media import). When the sign-in finds several pages, locations or boards, the owner ticks which ones. Give the link to the account owner; you cannot open it yourself.',
    z.object({
      brand: brandArg,
      platform: z.enum(['instagram', ...CONNECT_PLATFORMS]),
    }),
    {},
    (a, caller) => createConnectLink(deps, caller, a.brand, a.platform),
  );

  // ---------------- media ----------------

  tool(
    'import_media',
    'Import images/videos into the brand library. source: {type:"drive_folder", path:"Social/Photos", pick:"latest", limit:1} | {type:"drive_folder", folder_id} | {type:"drive_file", file_id} | {type:"url", url:"https://..."} | {type:"base64", data, filename}. Returns media_id, width, height, duration. Duplicates are detected and return the existing media_id.',
    z.object({
      brand: brandArg,
      source: MediaSourceSchema,
      tags: z.array(z.string().max(50)).max(20).optional(),
      alt_text: z.string().max(1000).optional(),
      idempotency_key: idem,
    }),
    { idempotent: true },
    (a, caller) => importMedia(deps, caller, a),
  );

  tool(
    'list_media',
    'Search the brand media library. Filters: tag, kind, unused (never used in a post). order "least_used" puts never-used media first, then the least and longest-ago used: use it to pick photos so posts do not repeat. Each item shows times_used and last_used_at. Paginate with cursor.',
    z.object({
      brand: brandArg,
      tag: z.string().optional(),
      kind: z.enum(['image', 'video']).optional(),
      unused: z.boolean().optional(),
      order: z.enum(['newest', 'least_used']).optional(),
      cursor: z.string().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    { readOnly: true },
    (a, caller) => listMedia(deps, caller, a),
  );

  tool(
    'prepare_media',
    'Create the platform-ready version of a media item and return a preview URL per platform, plus anything that cannot be fixed. Images: crop to an allowed aspect ratio, resize, JPEG, compress (instant). Videos: H.264/AAC MP4 re-encode, crop, scale, frame rate, loudness normalised to -14 LUFS, cover frame; this runs in the background, so the first call returns status "processing": call again after a minute. Publishing does this automatically.',
    z.object({
      brand: brandArg,
      media_id: z.string().uuid(),
      platforms: z.array(z.enum(PUBLISH_PLATFORMS)).min(1).max(PUBLISH_PLATFORMS.length),
      format: z
        .enum(['feed', 'reel'])
        .optional()
        .describe(
          'Videos only: "reel" or "feed" (default: each platform\'s default, see get_platform_rules).',
        ),
    }),
    { idempotent: true },
    (a, caller) => prepareMedia(deps, caller, a),
  );

  tool(
    'get_platform_rules',
    'Posting rules per platform (caption and hashtag limits, image and carousel limits, video formats with duration, ratio and size) and where the platform stands with its API approval: access is live, development (works with the platform limits named in access_notice), awaiting_api_approval (nothing can be sent yet; drafts only; issue_url has the checklist) or disabled. The full rules with sources are the rules://platforms resource.',
    z.object({
      platforms: z
        .array(z.string().min(1).max(40))
        .max(20)
        .optional()
        .describe('Default: every platform this server knows.'),
    }),
    { readOnly: true },
    async (a) => ({
      rules_version: RULES_VERSION,
      platforms: (a.platforms ?? Object.keys(RULES).filter((p) => p !== 'mock')).map((p) => {
        if (!Object.hasOwn(RULES, p))
          throw new ToolError(
            'platform_unsupported',
            `Unknown platform "${p}".`,
            `Use one of: ${Object.keys(RULES).join(', ')}.`,
          );
        return { ...compactRules(p), ...platformAccess(deps.cfg, p) };
      }),
    }),
  );

  // ---------------- studio ----------------

  tool(
    'upload_brand_asset',
    'Add a brand asset that is not post media. kind "music": background music for make_video; a licence is required (licence.note says where it comes from and why the brand may use it; add expires_on if it expires) and make_video refuses music without one. kind "logo": the brand logo (PNG with transparency is best), used as the video watermark and on title cards. source: {type:"url"|"base64"|"drive_file", ...} as in import_media.',
    UploadBrandAssetInput.extend({ brand: brandArg, idempotency_key: idem }),
    { idempotent: true },
    (a, caller) => uploadBrandAsset(deps, caller, a),
  );

  tool(
    'list_brand_assets',
    "The brand's music (with licences) and logos. Retired assets are hidden unless include_retired.",
    z.object({
      brand: brandArg,
      kind: z.enum(['music', 'logo']).optional(),
      include_retired: z.boolean().optional(),
    }),
    { readOnly: true },
    (a, caller) => listBrandAssets(deps, caller, a),
  );

  tool(
    'retire_brand_asset',
    'Stop using a brand asset (for example music whose licence ended). Videos already made keep their sound; new ones cannot use it.',
    z.object({ brand: brandArg, asset_id: z.string().uuid() }),
    { idempotent: true },
    (a, caller) => retireBrandAsset(deps, caller, a),
  );

  tool(
    'make_video',
    'Make a branded video from library photos and clips: Ken Burns moves on photos, transitions, burnt-in captions (any script, Urdu included), a title card and a closing card in brand colours, the logo as watermark, and licensed music that dips while clips have sound. preset 15s/30s/60s is the exact length; aspect 9:16 (Reels, TikTok, Shorts), 4:5, 1:1 or 16:9. Renders in the background: returns a job; get_studio_job shows when the video is in the library (as a media_id for create_post). The same request returns the same job and the same file. dry_run:true shows the timeline without rendering; draft:true renders a fast half-size preview.',
    MakeVideoInput.extend({ brand: brandArg, idempotency_key: idem }),
    {},
    (a, caller) => makeVideo(deps, caller, a),
  );

  tool(
    'render_graphic',
    `Draw a branded graphic (PNG, in brand colours with the logo, text auto-fitted, unreadable colour pairs replaced) and add it to the library. size 1:1, 4:5 (default), 9:16 or 16:9. Templates and their fields: ${Object.entries(
      TEMPLATE_HELP,
    )
      .map(([k, v]) => `${k}: ${v}`)
      .join(
        ' | ',
      )}. A carousel returns one image per slide, in order. Returns media_id(s) for create_post.`,
    RenderGraphicInput.extend({ brand: brandArg, idempotency_key: idem }),
    { idempotent: true },
    (a, caller) => renderGraphic(deps, caller, a),
  );

  tool(
    'import_drive_folder',
    'Import a whole Drive folder (and its subfolders) into the library in the background, up to max_files (default 500). Files already imported are skipped without downloading, identical files are stored once, and each file is tagged by its folder names, file-name words, kind (photo/video) and shape (portrait/landscape/square). Returns a job; get_studio_job shows progress and totals. For one or a few files use import_media.',
    ImportDriveFolderInput.extend({ brand: brandArg, idempotency_key: idem }),
    {},
    (a, caller) => importDriveFolder(deps, caller, a),
  );

  tool(
    'get_studio_job',
    'Status of a make_video or import_drive_folder job: queued, working (with progress), ready (with the video media or the import totals) or failed (with the reason and fix).',
    z.object({ brand: brandArg, job_id: z.string().uuid() }),
    { readOnly: true },
    (a, caller) => getStudioJob(deps, caller, a),
  );

  // ---------------- posting ----------------

  const postDescription = `targets: platform names or account_ids. per_platform: {instagram: {caption, hashtags, first_comment, alt_text}, facebook: {...}, linkedin: {...}}. when: {type:"now"} | {type:"at", local:"YYYY-MM-DDTHH:mm", timezone?} (brand zone by default) | {type:"next_slot"} | {type:"draft"}.`;

  tool(
    'validate_post',
    `Check a post against each platform's rules and the brand policy without saving anything. Returns errors with exact fixes, auto-fixable media issues, and the outcome (publish / pending_approval / draft / blocked). ${postDescription}`,
    CreatePostInput.omit({ idempotency_key: true, dry_run: true }),
    { readOnly: true },
    (a, caller) =>
      validatePost(deps, caller, { ...a, idempotency_key: undefined, dry_run: undefined }),
  );

  tool(
    'create_post',
    `Create, schedule or publish a post to one or more platforms. Always pass an idempotency_key. Outcome depends on the brand policy: full_auto → scheduled; approve_first/regulated → pending_approval with approval_url for a human; drafts_only → draft. ${postDescription}`,
    CreatePostInput,
    { idempotent: true },
    (a, caller) => createPost(deps, caller, a),
  );

  tool(
    'update_post',
    'Change a post that has not started publishing: caption, per_platform, media_ids, targets or when. Re-runs validation and policy; may require approval again.',
    UpdatePostInput,
    {},
    (a, caller) => updatePost(deps, caller, a),
  );

  tool(
    'cancel_post',
    'Cancel every not-yet-published target of a post. Already published targets are not deleted.',
    z.object({
      post_id: z.string().uuid(),
      reason: z.string().max(500).optional(),
      idempotency_key: idem,
    }),
    { destructive: true, idempotent: true },
    (a, caller) => cancelPost(deps, caller, a.post_id, a.reason),
  );

  tool(
    'delete_published_post',
    'Remove a published post from the platforms (all, or the listed ones). Gated: the brand policy must allow it (can_delete, off by default), and you must pass confirm exactly as "DELETE <post_id>" after the user has agreed. Platforms that cannot delete through their API return not_supported_by_platform with a doc link. dry_run shows what would happen.',
    z.object({
      brand: brandArg,
      post_id: z.string().uuid(),
      platforms: z.array(z.string().min(1).max(40)).max(20).optional(),
      confirm: z
        .string()
        .max(60)
        .optional()
        .describe('Exactly "DELETE <post_id>", typed after the user confirmed.'),
      reason: z.string().max(500).optional(),
      dry_run: z.boolean().optional(),
    }),
    { destructive: true, idempotent: true },
    (a, caller) => deletePublishedPost(deps, caller, a),
  );

  tool(
    'get_metrics',
    'Performance of a published post per platform: readings taken 1 hour, 24 hours and 7 days after it went live (views, reach, reactions, comments, shares, saves, clicks where the platform reports them, plus the raw platform metrics). live:true also reads the current numbers now. Platforms without an analytics API say not_supported_by_platform with a doc link.',
    z.object({ post_id: z.string().uuid(), live: z.boolean().optional() }),
    { readOnly: true },
    (a, caller) => getPostMetrics(deps, caller, a),
  );

  tool(
    'onboard_brand',
    'Set up a new client brand in one call, or complete one: creates it (admins only) with profile, brand kit and posting times, adds the client owners and managers, makes a connect link for each platform (skipping ones already connected; platforms awaiting approval say so), and returns a checklist plus account health. New brands start with the safe approve_first policy. Safe to call again as things get done.',
    OnboardInput,
    {},
    (a, caller) => onboardBrand(deps, caller, a),
  );

  // ---------------- team ----------------

  tool(
    'list_team',
    'People with access to a brand and their role: owner (everything, including the team and approvals), manager (create, schedule, reply, approve), viewer (read only). Agency admins are not listed; they manage every brand.',
    ListTeamInput,
    { readOnly: true },
    (a, caller) => listTeam(deps, caller, a),
  );

  tool(
    'set_team_member',
    "Add a person to a brand's team, or change their role. Owners only. They sign in with that Google account (approval pages, and Claude through the Growistan connector) and see only their brands. A brand always keeps at least one owner.",
    SetMemberInput,
    { idempotent: true, role: 'owner' },
    (a, caller) => setMember(deps, caller, a),
  );

  tool(
    'remove_team_member',
    "Remove a person from a brand's team. Owners only. Takes effect on their next request. The last owner cannot be removed.",
    RemoveMemberInput,
    { destructive: true, idempotent: true, role: 'owner' },
    (a, caller) => removeMember(deps, caller, a),
  );

  // ---------------- engagement ----------------

  tool(
    'list_comments',
    "Unified inbox of comments on the brand's published posts across platforms, newest first. Default status needs_reply: questions, complaints, legal and sensitive comments nobody answered yet. Each item has a classification (question, negative, legal, sensitive, positive, neutral, spam) and the post it is on. refresh:true reads the platforms now (otherwise up to 15 minutes old). Platforms without comment access are listed under not_covered.",
    ListInboxInput,
    { readOnly: true },
    (a, caller) => listComments(deps, caller, a),
  );

  tool(
    'reply_to_comment',
    'Answer a comment from list_comments. The server decides by the brand policy: a reply goes out at once only for full_auto brands whose can_reply_comments allows it; negative, legal and sensitive comments are ALWAYS drafted for a human, as is everything for approve_first and drafts_only brands. A drafted reply returns status awaiting_approval and an approval_url for a human (also emailed); it is sent after approval.',
    ReplyInput,
    {},
    (a, caller) => replyToComment(deps, caller, a),
  );

  tool(
    'hide_comment',
    'Hide (or with hidden:false, show again) a comment, e.g. spam or abuse. Reversible; the person who wrote it is not told. Facebook, Instagram, Threads and YouTube only. Not allowed for drafts_only brands. The reason is kept in the audit log.',
    HideInput,
    { idempotent: true },
    (a, caller) => hideComment(deps, caller, a),
  );

  tool(
    'list_reviews',
    'Google Business Profile reviews (and any other platform with reviews), newest first, with star rating, classification and whether they were answered. Default status needs_reply: every review without an answer. refresh:true reads them now.',
    ListInboxInput,
    { readOnly: true },
    (a, caller) => listReviews(deps, caller, a),
  );

  tool(
    'reply_to_review',
    "Answer a review from list_reviews, under the brand's can_reply_reviews policy: reviews of 1–2 stars, negative, legal or sensitive ones are ALWAYS drafted for a human approval link; positive ones may go out directly when the policy allows. Replies are public under the business name.",
    ReplyInput,
    {},
    (a, caller) => replyToReview(deps, caller, a),
  );

  // ---------------- analytics and calendar ----------------

  tool(
    'top_posts',
    "A brand's best published posts over the last `days` (default 30), ranked by engagement (reactions + comments + shares + saves + clicks), engagement_rate (per person reached), reach, views or comments. Uses the latest stored reading (7-day when available). Optional platform filter.",
    TopPostsInput,
    { readOnly: true },
    (a, caller) => topPosts(deps, caller, a),
  );

  tool(
    'best_times',
    "Best brand-local hours to post, per platform, from this brand's own published posts and their metrics over the last `days` (default 90). Each platform has a confidence level (high/medium/low from sample size); with too little history it says confidence 'none' and returns the brand's posting slots (or general defaults) as the fallback, with the reason.",
    BestTimesInput,
    { readOnly: true },
    (a, caller) => bestTimesFor(deps, caller, a),
  );

  tool(
    'weekly_report_data',
    'Numbers for a weekly client report (Monday–Sunday, brand-local; default the last full week): totals and per-platform figures with week-over-week change, top 3 posts, posts that did not publish, and the content mix. Pair with the weekly_client_report prompt.',
    WeeklyReportInput,
    { readOnly: true },
    (a, caller) => weeklyReportData(deps, caller, a),
  );

  tool(
    'monthly_report_data',
    'Numbers for a monthly client report (brand-local calendar month; default the last full month): totals and per-platform figures with month-over-month change, top 5 posts, posts that did not publish, content mix, and next month: posts already scheduled, categories to focus on and best times.',
    MonthlyReportInput,
    { readOnly: true },
    (a, caller) => monthlyReportData(deps, caller, a),
  );

  tool(
    'make_monthly_report',
    'Make the monthly client report as a PDF (cover, KPIs with change on last month, top posts with thumbnails, platform breakdown, next month plan) and return a signed link valid 30 days that opens without sign-in: share it only with the client.',
    MonthlyReportInput,
    { idempotent: true },
    (a, caller) => makeMonthlyReport(deps, caller, a),
  );

  tool(
    'suggest_slots',
    "Free posting times for upcoming posts: each slot respects the brand's daily caps and minimum spacing on every platform given (counting posts already planned), prefers hours that performed best in the brand's history, spreads across days, and comes with a suggested content category to keep the mix balanced. Pass a slot's `when` straight to create_post.",
    SuggestSlotsInput,
    { readOnly: true },
    (a, caller) => suggestSlotsFor(deps, caller, a),
  );

  tool(
    'content_mix_report',
    "Balance of content categories (educational, project_showcase, offer…) over the last `days` (default 30) plus posts scheduled in the next 14 days, per category and per platform, compared with the brand's target mix (profile.content_mix) when set; says what to post next. Posts are categorised with create_post's `category`.",
    ContentMixInput,
    { readOnly: true },
    (a, caller) => contentMixReport(deps, caller, a),
  );

  tool(
    'retry_post',
    'Retry one failed, missed or needs_review target (target_id from get_post) now. For needs_review you must first check the platform and pass confirm_not_published: true.',
    z.object({
      target_id: z.string().uuid(),
      confirm_not_published: z.boolean().optional(),
      idempotency_key: idem,
    }),
    {},
    (a, caller) => retryTarget(deps, caller, a.target_id, a.confirm_not_published),
  );

  tool(
    'list_posts',
    'Content calendar for a brand: posts in a time range (default: last 7 days to next 30), with status per platform. Paginate with cursor.',
    ListPostsInput,
    { readOnly: true },
    (a, caller) => listPosts(deps, caller, a),
  );

  tool(
    'get_post',
    'One post: status per platform, live URLs, errors with fixes, approval_url if waiting.',
    z.object({ post_id: z.string().uuid() }),
    { readOnly: true },
    (a, caller) => getPost(deps, caller, a.post_id),
  );

  // ---------------- control ----------------

  tool(
    'get_policy',
    'The brand policy the server enforces: autonomy, caps, spacing, duplicate window, banned words, disclaimers, regulated, can_delete, review replies.',
    z.object({ brand: brandArg }),
    { readOnly: true },
    async (a, caller) => {
      const b = await requireBrand(deps, caller, a.brand);
      return { brand_id: b.id, policy: policyOf(b) };
    },
  );

  tool(
    'set_policy',
    'Change brand policy fields. Tightening (fewer posts, more banned words, less autonomy) applies at once. Loosening (more autonomy, higher caps, can_delete…) is NOT applied: it returns an approval_url for a human.',
    z.object({
      brand: brandArg,
      policy: PolicyPatchSchema,
      dry_run: z.boolean().optional(),
      idempotency_key: idem,
    }),
    {},
    (a, caller) => setPolicy(deps, caller, a.brand, a.policy, a.dry_run),
  );

  tool(
    'pause_brand',
    'Stop all publishing for a brand immediately (scheduled posts wait). Use when something looks wrong.',
    z.object({ brand: brandArg, reason: z.string().max(500) }),
    { idempotent: true },
    (a, caller) => setPaused(deps, caller, a.brand, true, a.reason),
  );

  tool(
    'resume_brand',
    'Resume publishing for a brand you paused. A brand paused by a human can only be resumed by a human.',
    z.object({ brand: brandArg }),
    { idempotent: true },
    (a, caller) => setPaused(deps, caller, a.brand, false),
  );

  tool(
    'engage_kill_switch',
    'Emergency stop for ALL brands: nothing publishes until a Growistan admin turns it off on the server. You can turn it on but never off.',
    z.object({ reason: z.string().min(5).max(500) }),
    { destructive: true, idempotent: true },
    async (a, caller) => {
      if (caller.brandAccess !== 'all')
        throw new ToolError(
          'forbidden',
          'Only Growistan admins can stop publishing for every brand.',
          'Use pause_brand to stop one brand, or ask an admin.',
        );
      await setGlobalKill(
        deps.db,
        true,
        `claude:${caller.actor.email ?? caller.actor.id}`,
        a.reason,
      );
      await audit(deps.db, {
        actor: caller.actor,
        action: 'kill_switch.on',
        result: 'ok',
        detail: { reason: a.reason },
      });
      return {
        global_kill_switch: true,
        message:
          'All publishing is stopped. An admin must run `pnpm admin kill-switch off` on the server to resume.',
      };
    },
  );

  tool(
    'get_activity_log',
    'Audit trail for a brand (or all brands): who did what, when, and the result, including blocked actions and publish failures. Newest first; paginate with cursor.',
    z.object({
      brand: brandArg.optional(),
      since: z.string().optional().describe('ISO time; default 24 h ago.'),
      until: z.string().optional(),
      cursor: z
        .string()
        .regex(/^\d{1,18}$/, 'Use the next_cursor of the previous page.')
        .optional(),
      limit: z.number().int().min(1).max(100).default(30),
    }),
    { readOnly: true },
    async (a, caller) => {
      const brand = a.brand ? await requireBrand(deps, caller, a.brand) : null;
      if (!brand && caller.brandAccess !== 'all')
        throw new ToolError('brand_required', 'Pass a brand.', 'Call list_brands.');
      const now = deps.now();
      const since = a.since ? new Date(a.since) : new Date(now.getTime() - 86_400_000);
      const until = a.until ? new Date(a.until) : new Date(now.getTime() + 60_000);
      if (Number.isNaN(since.getTime()) || Number.isNaN(until.getTime()))
        throw new ToolError(
          'invalid_time',
          'since/until must be ISO times.',
          'e.g. 2026-12-01T00:00:00Z',
        );
      const rows = await listAudit(
        deps.db,
        brand?.id ?? null,
        since,
        until,
        a.cursor ? Number(a.cursor) : null,
        a.limit + 1,
      );
      const page = rows.slice(0, a.limit);
      const tz = brand?.timezone ?? 'UTC';
      const kill = await getGlobalKill(deps.db, deps.cfg.GLOBAL_KILL_SWITCH);
      return {
        global_kill_switch: kill.on,
        entries: page.map((r) => ({
          at: formatLocal(r.at, tz),
          actor: r.actor,
          action: r.action,
          target: r.target,
          result: r.result,
          detail: r.detail,
        })),
        summary: page.reduce<Record<string, number>>(
          (acc, r) => ({ ...acc, [r.result]: (acc[r.result] ?? 0) + 1 }),
          {},
        ),
        next_cursor: rows.length > a.limit ? String(page[page.length - 1]!.id) : null,
      };
    },
  );

  registerPromptsAndResources(server, deps, caller);
  return server;
}
