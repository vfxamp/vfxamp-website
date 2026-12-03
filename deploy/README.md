# Going live: vfxamp.com

Nothing here has been run against Cloudflare yet. Each step needs Ian's OK.

## What ships where
- **Static assets (public):** only the files in `deploy/manifest.txt`. `python3 deploy/build.py`
  builds `dist/`. It refuses to finish if a client email, media file, demo zone or notes file is in there.
- **Private, behind Cloudflare Access + Worker check:** `/clients/*` and `/api/*`.
- **Client footage:** private R2 bucket `vfxamp-client-media`, at keys `<zone>/<file>`. The Worker serves it only after the identity check.
- **Notes/approvals:** D1 `vfxamp-zones`, table `events` (`deploy/worker/schema.sql`).
  This is the same shape as the local preview store `data/events/<zone>.jsonl`.
- **Blackjack:** nothing exposed. No tunnel, no open port.

## One-time setup (in order)
1. **DNS.** Add vfxamp.com to Cloudflare, then point the registrar's nameservers at Cloudflare.
   Add a Redirect Rule from www to the apex with a 301.
2. **Repo.** Push the history-scrubbed copy (see below) to a private GitHub repo.
3. **Wrangler.** Run `npm i -D wrangler` in `deploy/worker/`, then `npx wrangler login`.
4. **D1.** Run `npx wrangler d1 create vfxamp-zones` and put the returned id into `wrangler.toml`. Then run
   `npx wrangler d1 execute vfxamp-zones --remote --file schema.sql`.
5. **R2.** Run `npx wrangler r2 bucket create vfxamp-client-media`. Leave public access OFF.
   Upload the files:
   - `npx wrangler r2 object put vfxamp-client-media/ed/vfx02_final.mp4 --file ../../clients/ed/media/vfx02_final.mp4 --remote`
   - Do the same for `vfx02_plate.mp4` and `vfx02_poster.jpg`.
   - The ProRes file is 844 MB, which is over wrangler's 300 MB upload limit. Upload it with rclone using an R2 API token:
     `rclone copyto ~/Documents/ED/renders/VI_VFX02_BG_Figure_Removal_v001.mov r2:vfxamp-client-media/ed/VI_VFX02_BG_Figure_Removal_v001.mov`
6. **Access** (Zero Trust dashboard):
   - Login method: **One-time PIN**.
   - Self-hosted application "VFXAmp client zones", with destinations `vfxamp.com/clients` and `vfxamp.com/api`.
     Session duration 24h.
   - Policy: Allow, Emails = every client email plus Ian's.
   - Copy the application's **AUD tag**. That gives the Worker its `ACCESS_AUD` secret.
   - Set `ACCESS_TEAM_DOMAIN` in `wrangler.toml` to the team's `*.cloudflareaccess.com` domain.
7. **Email to Ian.** Turn on Email Routing for vfxamp.com and verify Ian's address as a destination.
   Fill in `destination_address`. The emails never include the note text or the client's email.
8. **Secrets.**
   - `npx wrangler secret put ACCESS_AUD`
   - `npx wrangler secret put ZONE_ACCESS`, with value `{"ed":["<ed>","<ian>"]}` (the emails come from `clients/access.json`)
   - `npx wrangler secret put NOTIFY_TO`
9. **Deploy.** From the repo root, run `python3 deploy/build.py`. Then, from `deploy/worker`, run `npx wrangler deploy`.

## Test before telling Ed
Do these tests in a private browser window:
- [ ] `/` loads without any sign-in.
- [ ] `/clients/ed/` asks for an email. Ian's email gets a code, then lands on Ed's zone. The video plays and seeks, and the ProRes download works.
- [ ] Approve, Undo, and Note each survive a refresh. Ian gets one email for each approve or note.
- [ ] An email that isn't on the list gets no zone. With a second test address that's on the Access policy but not in `ZONE_ACCESS` for `ed`, `/clients/ed/` gives 404.
- [ ] Each of `/clients/script/`, `/clients/shots/`, `/clients/ed/media/x`, `/HANDOFF.md`, `/clients/access.json` gives 404.
- [ ] `curl -s https://vfxamp.com/api/zones/ed/events` with no cookie is stopped by Access.
- [ ] Change the zone page's Sign out link to `/cdn-cgi/access/logout`. Locally it points to `../`.

## Adding a client zone
1. Add the zone to `deploy/zones.json` with its shot codes.
2. Add the page to `deploy/manifest.txt`.
3. Upload its media to `r2:vfxamp-client-media/<zone>/`.
4. Add the client's email to the Access policy, and add the zone to `ZONE_ACCESS`.

## Wiping a zone (e.g. on request under an NDA)
1. Run `npx wrangler d1 execute vfxamp-zones --remote --command "DELETE FROM events WHERE zone='<zone>'"`.
2. Run `rclone purge r2:vfxamp-client-media/<zone>`.
3. Remove the zone from `zones.json`, `manifest.txt`, `ZONE_ACCESS` and the Access policy, then redeploy.
4. Locally, delete `data/events/<zone>.jsonl` and `clients/<zone>/media/`.
5. Workers keeps earlier deployment versions, and they can still hold the page HTML. To clear those, delete them in the dashboard.

## Local preview (now)
`python3 server/serve.py --bind 100.103.247.63 --port 8421`
This is the same events API, with notes saved to `data/events/`. It blocks `.git`, `data/`, `server/`, `deploy/`,
`HANDOFF.md` and `access.json`.
