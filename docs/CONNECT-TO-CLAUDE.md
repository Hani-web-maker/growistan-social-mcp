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

## Client staff / Client ke log

Client ke owner, manager ya viewer ko pehle team mein add karein: `onboard_brand` ke `owners`
mein, ya Claude se "set_team_member <email> as manager for <brand>". Phir woh apne Claude mein
oopar wala step 1–2 karte hain, apne Google account se. Unhein sirf apne brands nazar aate hain.
/ First add the client's owner, manager or viewer to the team: in `onboard_brand`'s `owners`, or
by asking Claude "set_team_member <email> as manager for <brand>". They then do steps 1–2 above
in their own Claude with their own Google account, and see only their brands.

| Role / Kirdar | Kya kar sakte hain / What they can do                                                                                                                                                                                            |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `owner`       | Sab kuch apne brand par, team samait; approval emails inhein jati hain. / Everything on their brand, including the team; approval emails go to them.                                                                             |
| `manager`     | Posts, media, replies, reports, policy (dheeli karne par approval link); approval emails bhi. Team nahin. / Posts, media, replies, reports and the policy (loosening needs an approval link), and approval emails. Not the team. |
| `viewer`      | Sirf dekhna: posts, metrics, reports. / Read only: posts, metrics and reports.                                                                                                                                                   |

Kisi ko hatana / To remove someone: "remove_team_member <email> from <brand>". Unka Claude agle
call par us brand ko nahin dekh sakta. / Their Claude loses the brand on its next call.
