/**
 * Public legal pages the platforms ask for during app review (docs/ACTIONS-FOR-HANZALA.md):
 * privacy policy, terms, and data-deletion instructions. Served by this server so the URLs
 * work without the marketing site. The owner reviews the wording before filing (ACTIONS §4).
 *
 * The text describes what this code actually does; keep it in step when that changes.
 */
import { Router } from 'express';
import type { Deps } from '../context.js';
import { esc, page } from './web.js';

const UPDATED = '2026-12-08';

function contact(deps: Deps): string {
  const email = deps.cfg.LEGAL_CONTACT_EMAIL;
  return email
    ? `<a href="mailto:${esc(email)}">${esc(email)}</a>`
    : `the contact details on <a href="https://growistan.com">growistan.com</a>`;
}

export function legalRoutes(deps: Deps): Router {
  const r = Router();
  const who = esc(deps.cfg.LEGAL_ENTITY_NAME);

  r.get('/legal/privacy', (_req, res) =>
    page(
      res,
      200,
      'Privacy policy',
      `<h1>Privacy policy</h1>
<p class="muted">Growistan Social, operated by ${who}. Last updated ${UPDATED}.</p>
<p>Growistan Social is a tool our agency uses to publish and manage social media posts for the
businesses we work for. It is not a consumer app; members of the public do not sign up to it.</p>
<h2>What we process</h2>
<ul>
<li><b>Agency staff sign-in:</b> the Google account email of the people allowed to approve posts.</li>
<li><b>Connected business accounts:</b> when a business owner connects a Facebook Page, Instagram
professional account, LinkedIn profile or Google Drive folder, we store the access token the
platform gives us (encrypted with AES-256-GCM), the account's ID, name and username, and the
permissions granted.</li>
<li><b>Content:</b> the posts, captions, images and videos we publish for that business, the
public URLs of published posts, and their performance figures (views, reach, reactions,
comments, shares, saves, clicks) as reported by the platform.</li>
<li><b>Logs:</b> an audit log of every action and technical logs, which never contain tokens.</li>
</ul>
<h2>How we use it</h2>
<p>Only to publish and manage the connected business's own posts and to report on them to that
business. We do not sell data, use it for advertising, build profiles of individuals, or share
it with anyone except the platform the post is going to.</p>
<h2>Where it is kept</h2>
<p>On our own server, rented from Hetzner Online, and in encrypted off-site backups. Backup files are
encrypted before they leave the server.</p>
<h2>How long</h2>
<ul>
<li>Access tokens: until the account is disconnected or access is withdrawn, then deleted.</li>
<li>Posts, media and figures: for as long as we work for the business, then deleted on request.</li>
<li>Encrypted backups: daily copies for 30 days, monthly copies for 12 months.</li>
</ul>
<h2>Your choices</h2>
<p>You can withdraw our access at any time in the platform's own settings (for Facebook:
Settings → Business integrations; for LinkedIn: Settings → Data privacy → Permitted services;
for Google: myaccount.google.com/permissions). To have your data deleted, see
<a href="/legal/data-deletion">data deletion</a>. Questions: ${contact(deps)}.</p>`,
    ),
  );

  r.get('/legal/terms', (_req, res) =>
    page(
      res,
      200,
      'Terms of service',
      `<h1>Terms of service</h1>
<p class="muted">Growistan Social, operated by ${who}. Last updated ${UPDATED}.</p>
<p>Growistan Social is used by ${who} to manage social media for businesses that have engaged
us. By connecting an account you allow us to publish, schedule, read the performance of, and
where you agree remove posts on it, within the permissions you grant and the platform's own
terms. You can disconnect at any time in the platform's settings. Posts are published only
under the publishing policy agreed with your business (by default every post is approved by
a person first). The service is provided as part of our agency agreement with you; that
agreement governs fees and liability. Contact: ${contact(deps)}.</p>`,
    ),
  );

  r.get('/legal/data-deletion', (_req, res) =>
    page(
      res,
      200,
      'Data deletion',
      `<h1>Deleting your data</h1>
<p class="muted">Growistan Social, operated by ${who}. Last updated ${UPDATED}.</p>
<h2>1. Withdraw access (immediate)</h2>
<p>Remove the app in the platform's settings. Facebook and Instagram: Facebook → Settings &amp;
privacy → Settings → Business integrations → remove the app. LinkedIn: Settings → Data privacy →
Permitted services. Google Drive: myaccount.google.com/permissions. From that moment we can no
longer read or post anything.</p>
<h2>2. Ask us to delete what we hold</h2>
<p>Write to ${contact(deps)} with the name of the Page or account. Within 30 days we delete its
access tokens, account details, posts, media and figures, and confirm by email. Encrypted
backups that still contain them expire on their normal schedule (30 days for daily copies,
12 months for monthly copies) and are never restored except to recover from a failure.</p>
<p>Posts already published on a platform belong to your account there; delete them on the
platform or ask us to remove them before you disconnect.</p>`,
    ),
  );

  return r;
}
