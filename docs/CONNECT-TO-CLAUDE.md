# Connect Claude / Claude ko connect karein

1. Claude → **Settings → Connectors → Add custom connector**.
   URL: `https://social.growistan.com/mcp` (client ID/secret khaali chhorein / leave empty).
2. **Connect** → server ka consent page khulega → Google se `growistanventure@gmail.com` sign-in →
   **Allow**. Aap wapas Claude mein aa jayenge. / Sign in with the allow-listed Google account
   and click Allow.
3. Claude mein brand aur accounts set karein / In Claude, set up the brand and accounts:

   > Create the brand "Growistan Ventures" (slug growistan-ventures, timezone Asia/Karachi),
   > then give me connect links for facebook, linkedin and google_drive.

   Har link khol kar account connect karein (Facebook link Instagram bhi jorta hai).
   Open each link and connect (the Facebook link also connects the linked Instagram account).

4. Pehla test (approve_first) / First test:

   > Take the latest photo from my Drive folder Social/Photos, write captions, and post it to
   > Facebook, Instagram and LinkedIn tomorrow at 10:00 Karachi time.

   Claude approval link dega → kholen → **Approve**. Time par post khud chali jayegi, laptop
   band ho tab bhi. Phir: "get_post" → live URLs. / Claude gives an approval link; approve it.
   The worker publishes on time with your laptop off; `get_post` shows the live URLs.

5. Full auto: "Set the policy for growistan-ventures to full_auto": ye loosening hai, is liye
   approval link aayega; approve karein. / Loosening needs your approval link too.

Emergency: Claude se "engage the kill switch", ya server par
`docker compose exec app node dist/admin-cli.js kill-switch on "reason"`. Sirf server se off hota
hai / only the server can turn it off: `... kill-switch off`.
