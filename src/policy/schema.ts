import { z } from 'zod';

export const AutonomySchema = z.enum(['full_auto', 'approve_first', 'drafts_only']);
export type Autonomy = z.infer<typeof AutonomySchema>;

export const ReviewReplySchema = z.enum(['off', 'positive_only', 'all']);

export const PolicySchema = z
  .object({
    autonomy: AutonomySchema.default('approve_first'),
    /** Per platform cap of posts per brand-local calendar day. `default` applies to the rest. */
    max_posts_per_day: z
      .record(z.string(), z.number().int().min(0).max(100))
      .default({ default: 3 }),
    min_minutes_between_posts: z
      .number()
      .int()
      .min(0)
      .max(24 * 60)
      .default(60),
    duplicate_window_days: z.number().int().min(0).max(365).default(30),
    banned_words: z.array(z.string().min(1).max(100)).max(500).default([]),
    required_disclaimers: z.array(z.string().min(1).max(500)).max(20).default([]),
    regulated: z.boolean().default(false),
    can_delete: z.boolean().default(false),
    can_reply_reviews: ReviewReplySchema.default('off'),
  })
  .strict();

export type Policy = z.infer<typeof PolicySchema>;

export const DEFAULT_POLICY: Policy = PolicySchema.parse({});
