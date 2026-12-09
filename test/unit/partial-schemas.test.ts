/**
 * Regression: partial updates must contain only the fields given. In zod 4 `.partial()` keeps
 * defaults, which made set_policy reset every other setting and update_post drop the media
 * and turn a scheduled post into a draft.
 */
import { describe, expect, it } from 'vitest';
import { PolicyPatchSchema, PolicySchema } from '../../src/policy/schema.js';
import { PostSpecSchema, UpdatePostInput } from '../../src/services/posts.js';

describe('partial update schemas', () => {
  it('a policy patch holds only the given fields; the full schema still fills defaults', () => {
    expect(PolicyPatchSchema.parse({ can_delete: true })).toEqual({ can_delete: true });
    expect(PolicyPatchSchema.parse({})).toEqual({});
    expect(() => PolicyPatchSchema.parse({ nope: 1 })).toThrow();
    expect(PolicySchema.parse({}).autonomy).toBe('approve_first');
  });

  it('an update_post input holds only the given fields; create still fills defaults', () => {
    const id = '00000000-0000-4000-8000-000000000000';
    expect(UpdatePostInput.parse({ post_id: id, caption: 'new' })).toEqual({
      post_id: id,
      caption: 'new',
    });
    expect(PostSpecSchema.parse({ targets: ['facebook'] })).toMatchObject({
      caption: '',
      media_ids: [],
      per_platform: {},
      when: { type: 'draft' },
    });
  });
});
