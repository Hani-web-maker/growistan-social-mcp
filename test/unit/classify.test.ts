import { describe, expect, it } from 'vitest';
import { classify, needsReply } from '../../src/engagement/classify.js';

const c = (text: string, rating?: number) => classify(text, rating).classification;

describe('comment triage', () => {
  it('legal wins over everything, in English and Roman Urdu', () => {
    expect(c('Great work but my lawyer will be in touch')).toBe('legal');
    expect(c('We are taking this to consumer court')).toBe('legal');
    expect(c('Main aap par case karunga')).toBe('legal');
    expect(classify('I will SUE you!', 5).signals).toEqual(['sue']);
  });
  it('sensitive topics (safety, harm, discrimination) are flagged', () => {
    expect(c('The ceiling collapsed last night, someone could have been injured')).toBe(
      'sensitive',
    );
    expect(c('Your staff were racist to my mother')).toBe('sensitive');
    expect(c('I felt harassed by the installer')).toBe('sensitive');
    expect(c('Gas leak after your plumber left')).toBe('sensitive');
  });
  it('complaints and negated praise are negative', () => {
    expect(c('Worst service ever, still waiting for my refund')).toBe('negative');
    expect(c('Bilkul bekaar kaam, dhoka hai')).toBe('negative');
    expect(c('Honestly the finish is not good')).toBe('negative');
    expect(classify('not happy with the tiles').signals).toEqual(['not happy']);
  });
  it('questions', () => {
    expect(c('How much for a 10 marla house?')).toBe('question');
    expect(c('kitna kharcha aye ga')).toBe('question');
    expect(c('Do you work in Lahore')).toBe('question');
  });
  it('praise is positive; plain remarks are neutral', () => {
    expect(c('Beautiful kitchen, MashaAllah!')).toBe('positive');
    expect(c('Thanks for the quick job')).toBe('positive');
    expect(c('Zabardast kaam')).toBe('positive');
    expect(c('Seen this yesterday')).toBe('neutral');
    expect(classify('🔥🔥').signals).toEqual([]);
  });
  it('spam: promotion phrases or bare links (not for reviews)', () => {
    expect(c('DM me for cheap followers')).toBe('spam');
    expect(c('see www.example.biz now')).toBe('spam');
    expect(c('Visit https://example.com for crypto')).toBe('spam');
  });
  it('reviews: stars decide unless the text is legal or sensitive', () => {
    expect(c('Fine', 1)).toBe('negative');
    expect(c('Okay I guess', 2)).toBe('negative');
    expect(c('Average job', 3)).toBe('neutral');
    expect(c('Average job but late every day', 3)).toBe('negative');
    expect(c('Great!', 5)).toBe('positive');
    expect(c('Solid', 4)).toBe('positive');
    expect(c('Five stars, but the worker was injured on site', 5)).toBe('sensitive');
    expect(c('Read more at https://example.com', 5)).toBe('positive');
    expect(classify('', 4).signals).toEqual(['4 stars']);
  });
});

describe('needs reply', () => {
  const open = { mine: false, hidden: false, replied: false };
  it('questions, complaints, legal and sensitive comments need a reply; praise and spam do not', () => {
    for (const k of ['question', 'negative', 'legal', 'sensitive'] as const)
      expect(needsReply(k, 'comment', open)).toBe(true);
    for (const k of ['positive', 'neutral', 'spam'] as const)
      expect(needsReply(k, 'comment', open)).toBe(false);
  });
  it('every unanswered review needs a reply (except spam)', () => {
    expect(needsReply('positive', 'review', open)).toBe(true);
    expect(needsReply('spam', 'review', open)).toBe(false);
  });
  it('never our own, hidden or answered items', () => {
    expect(needsReply('question', 'comment', { ...open, mine: true })).toBe(false);
    expect(needsReply('question', 'comment', { ...open, hidden: true })).toBe(false);
    expect(needsReply('negative', 'review', { ...open, replied: true })).toBe(false);
  });
});
