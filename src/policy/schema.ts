import { z } from 'zod';

export const AutonomySchema = z.enum(['full_auto', 'approve_first', 'drafts_only']);
export type Autonomy = z.infer<typeof AutonomySchema>;

export const ReviewReplySchema = z.enum(['off', 'positive_only', 'all']);

/** The policy fields without defaults: the shape of a partial update (set_policy). */
const fields = {
  autonomy: AutonomySchema,
  /** Per platform cap of posts per brand-local calendar day. `default` applies to the rest. */
  max_posts_per_day: z.record(z.string(), z.number().int().min(0).max(100)),
  min_minutes_between_posts: z
    .number()
    .int()
    .min(0)
    .max(24 * 60),
  duplicate_window_days: z.number().int().min(0).max(365),
  banned_words: z.array(z.string().min(1).max(100)).max(500),
  required_disclaimers: z.array(z.string().min(1).max(500)).max(20),
  regulated: z.boolean(),
  can_delete: z.boolean(),
  can_reply_reviews: ReviewReplySchema,
  /** Which comment replies Claude may send without a human: off, positive_only or all. */
  can_reply_comments: ReviewReplySchema,
};

export const PolicySchema = z
  .object({
    autonomy: fields.autonomy.default('approve_first'),
    max_posts_per_day: fields.max_posts_per_day.default({ default: 3 }),
    min_minutes_between_posts: fields.min_minutes_between_posts.default(60),
    duplicate_window_days: fields.duplicate_window_days.default(30),
    banned_words: fields.banned_words.default([]),
    required_disclaimers: fields.required_disclaimers.default([]),
    regulated: fields.regulated.default(false),
    can_delete: fields.can_delete.default(false),
    can_reply_reviews: fields.can_reply_reviews.default('off'),
    can_reply_comments: fields.can_reply_comments.default('off'),
  })
  .strict();

/**
 * A partial policy: only the fields given. (Not `PolicySchema.partial()`: in zod 4 a default
 * still fills an omitted optional field, which would silently reset every other setting.)
 */
export const PolicyPatchSchema = z.object(fields).partial().strict();
export type PolicyPatch = z.infer<typeof PolicyPatchSchema>;

export type Policy = z.infer<typeof PolicySchema>;

export const DEFAULT_POLICY: Policy = PolicySchema.parse({});
