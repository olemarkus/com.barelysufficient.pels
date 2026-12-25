# Standalone web app

*(shipped: client, launcher, `ui_version`, publishing at `/app/`, notifications)*

The web app runs the settings UI outside Homey: from a browser or an installed
PWA, against one or more Homeys. It is the same settings bundle as the Homey
settings page, in a second host. Code: `packages/settings-ui/src/remote/`,
built by `npm --workspace @pels/settings-ui run build:remote` into
`packages/settings-ui/dist-remote/`, which never ships inside the Homey app.

## Access

Each Homey is reached with an API key the owner creates in the Homey web app
(Settings, API Keys) with permission to control apps (`homey.app.control`),
sent as `Authorization: Bearer` to one of the Homey's addresses (see
Addresses).

- PELS's non-public routes require exactly `homey.app.control`; Homey's
  app-settings endpoints accept it too, so `Homey.get`/`set`/`api` map one to
  one onto REST.
- The scope is not per app: the key can read and change every app's settings.
  The add form says so.
- Only the owner can create API keys; users and guests hold
  `homey.app.readonly`, which cannot call PELS routes.
- Self-registered OAuth clients only get read-only app scopes, so a "log in
  with Homey" flow cannot replace the key.
- Every address answers CORS preflights for `authorization` and
  `content-type` with `access-control-allow-origin: *`.

Realtime uses Homey's socket.io v2 protocol (`handshakeClient` with the key,
then `subscribe` to `homey:app:<id>` on the returned namespace). It carries the
same events the WebView delivers, `settings.set`/`settings.unset` included. It
works on the home-network address and on the Homey's own cloud host; the relay
socket works on a Homey Pro and answers `homey_offline` for a Homey the relay
cannot reach.

Homey only sends settings events while the socket is up, and the settings UI
caches settings until one arrives. After a reconnect the build compares all
PELS settings with the copy taken while live and announces each difference as
the event Homey would have sent; a key announced while live is announced again,
so a value changed and changed back across the drop is not missed. Runtime read
models catch up on their own refresh timers or with the next event.

## Addresses

A Homey has three addresses the web app can use, in this order of preference:

1. **Home network**, `https://<a-b-c-d>.homey.homeylocal.com` (`:4860` on a
   Self-Hosted Server). Quickest, and no cloud limit applies. `ui_version`
   reports Homey's own `ip:port` (`ManagerCloud.getLocalAddress`, which gives
   the HTTP port); the web app keeps it as the HTTPS address the Athom account
   lists for the same Homey (HTTP 80 → HTTPS 443, Self-Hosted Server 4859 →
   4860, both verified against the account's `localUrlSecure`).
2. **The Homey's own cloud host**, `<homeyId>.homey.<cluster>.homeypro.net`
   (`.homeyshs.net` for a Self-Hosted Server). Homey's web app serves the
   settings page and all its calls from it. The cluster cannot be derived from
   the id, the Athom account API that lists it needs an Athom login, and
   Homey reports it nowhere (not in `manager/system`, not in
   `manager/cloud/state`, not on the relay; checked 2026-10-23). So PELS learns
   it (below) and `ui_version` hands it out as `cloudHost`; the launcher and
   each build switch a listed Homey to it once it answers a ping, so a phone
   that opens PELS at home once keeps the cloud host for when it leaves. A
   pasted cloud address works too.
3. **The relay**, `<homeyId>.connect.athom.com`, the only address a bare id
   gives. Its per-Homey rate limit can produce HTTP 429 responses during request
   bursts, including for unauthenticated pings.

An API key goes wherever its address leads, so the web app accepts, keeps and
uses only these forms (`remote/homeyAddress.ts`): an HTTPS Athom cloud host
named for that Homey, or `https://<private IPv4>.homey.homeylocal.com` on port
443 or 4860. Anything else pasted is refused, and anything else found in
storage is dropped.

Each start pings the home-network address (`/api/manager/system/ping`, 1.5 s)
and uses it only when it answers with this Homey's id (Homey exposes
`X-Homey-ID` there; the cloud does not); otherwise calls go to the cloud
address. The launcher hands the address it checked to the build it opens
through this tab's session storage, taken once and only while the stored
record still holds that address, so opening a Homey probes once and a link
cannot skip the check.

A call on the home network that gets no answer within 10 s, or cannot reach
Homey at all, as when a phone leaves home with the page open, moves the page
to the cloud address and the socket follows. Reads under way are sent again
from the cloud; a write is not, since it may have reached Homey, and fails as
it would in the WebView. A 429 is waited out and the call sent again (about 2,
5, 10, 20 and 30 s, spread so a page's calls do not return together), while
the page says Homey's cloud connection is busy.

## Adding Homeys to a phone

API keys are made in the Homey web app, whose API Keys page cannot be used at
phone width (the settings menu covers it; Chrome's Desktop site option works).
So the owner adds Homeys on a computer, and the launcher there shows a code
for the phone's camera (Show code for a phone). The code is a link to the launcher
with every listed Homey after `#pair=`: name, key, and cloud address, or just
the id when that is the relay (`remote/phonePairing.ts`). The fragment never
reaches the web server; the code is drawn in the page (`uqr`) and removed
when the owner is done. The phone learns each home-network address on first
open, as any browser does.

Three Homeys make a code of about 800 characters (QR version 23), which an
independent decoder read from the 320 px rendering; past about eight Homeys
one code cannot hold them all, and the launcher draws a code per Homey. On the
phone the launcher removes the fragment from the address bar first, then asks
before adding, and saves everything in one write.

A code could be made by anyone. It may only carry Athom cloud addresses for
the Homeys it names, as a pasted address may, and a code with anything else is
refused whole. A key in a code replaces a key the phone already has for that
Homey only once Homey accepts it, so a crafted code cannot knock out a working
key; a Homey already listed keeps the addresses learned for it.

## Several Homeys, one version each

The settings UI and its routes change together in every release, and one
browser can face several Homeys on different PELS versions. So each release
publishes its own build at `v<version>/`, and a version-independent launcher at
the root:

- keeps the owner's Homeys (localStorage `pels.webapp.homeys.v1`, shared by the
  launcher and every build because they share an origin; the record may only
  gain optional fields, so `baseUrl` stays the cloud address every build can
  use and the home-network address is the optional `localUrl`),
- reads each Homey's version from `GET /ui_version` and opens the build for it
  (the route also returns the Homey's timezone, which the key cannot read from
  Homey itself),
- tells the owner to update PELS when the route is missing (404), to wait when
  the version is newer than every published build, and says when PELS is
  installed but not running (Homey answers 503).

Homey answers an unknown app route with 404 before it checks the key, so on a
PELS that predates `ui_version` the version read cannot vouch for a key. The
add form checks the key with an app-settings read, which always checks it.

A build compares the running version with its own on load and returns to the
launcher, naming its Homey (`?open=<id>`), when PELS has updated, stopped or
gone since. The settings UI navigates with query-string routes that drop the
`#homey=` fragment, so a tab keeps its Homey in session storage across those
navigations and reloads; a link opened in a new tab falls back to the Homey
opened last.

## Publishing

The web app lives at `https://pels.barelysufficient.org/app/`, next to the docs.

- Every release tag runs `.github/workflows/webapp-build.yml`: it builds that
  tag's web app and stores its `v<version>/` in the `webapp-builds` branch, one
  squashed commit holding the newest 40 versions
  (`scripts/webapp-site.mjs store`), then redeploys the docs. A release from
  before the web app has no such workflow, so nothing runs for it.
- The docs deploy (`.github/workflows/docs.yml`) builds the launcher, manifest
  and icons from main, copies every stored build next to them and writes
  `versions.json` (`scripts/webapp-site.mjs assemble`). Launcher changes go live
  with the next main push, without a release.
- Test-channel versions are tags too, so they get builds before Live does.
- From the published site, the home-network address
  (`*.homey.homeylocal.com`, which resolves to a private IP) is a request from
  a public site into the local network, which Chrome may put behind a
  permission prompt. When it is refused, or a router blocks private answers
  for public names (DNS rebinding protection), the ping fails and the cloud
  address serves.
- GitHub Pages caches files for up to 10 minutes, so a new build can take that
  long to appear; the launcher says to try again in a few minutes meanwhile.
- `manifest.webmanifest` (start URL and scope `/app/`, standalone) and the icons
  make it installable from Chrome over HTTPS. The icons match the
  PELS app icon in Homey: `assets/icon.svg` in white on the brand green
  (`#22c55e`, the app's `brandColor`); the maskable one keeps the glyph inside
  the 60 % safe zone. `badge-96.png` is the glyph alone on a transparent
  ground: a notification's status bar icon on Android, which is drawn from
  the shape only.
  `apple-touch-icon.png` (180 px) is the maskable icon scaled down, full
  bleed, since iOS rounds the corners itself; the launcher and every build
  name it, so Add to Home Screen on an iPhone or iPad shows the PELS icon.
- `sw.js`, the service worker (`remote/serviceWorkerEntry.ts`), sits at the root
  with the launcher, scope `/app/`, so it is built from main and serves every
  version's build. It only shows notifications (below): no fetch handler, no
  cache, so pages load from the network as before and are never controlled
  by it.

## Notifications

The web app can show two kinds of notification from PELS, each with its own
switch on each Homey's Notifications page: your home is on pace to exceed its
peak demand target and PELS has nothing left it can turn down, and PELS has
stopped getting power readings (and has them again). Web Push, sent by the
PELS app on each Homey, with no server in between.

- **When (peak demand).** The `capacity_shortfall` alert's own decision: the immediate lane
  of `lib/power/capacityShortfallAlertDispatch.ts` tells its
  `CapacityShortfallAlertListener` once per incident, at the moment it fires
  the Flow card (after the authority fence, whatever became of the card, and
  not again when a rejected card is retried). The sustained lane tells it
  nothing. The listener is `lib/webPush/capacityShortfallPush.ts`, built with
  each home's guard in `createHomeCapacityGuard`; it returns at once, and a
  push failure never reaches the lane or the guard.
- **What (peak demand).** Title `Manual action needed`; body `Peak demand target
  breach imminent. PELS has no managed devices left to limit.`, with `… breach
  imminent in <home>.` when the Homey has meter areas (the Flow card's `Home`
  value). The title is the short half and stays whole, because a collapsed
  phone notification cuts it early. English, like the
  timeline notices. Tag and Topic per home, TTL one hour, `Urgency: high`.
  Tapping it brings forward a window already showing that Homey, and
  otherwise opens `/app/?open=<homeyId>`: the standard notification click. A
  window on another Homey is left alone. Whether the tap lands in an
  installed web app or a browser tab is the browser's doing.
- **When (power readings).** The timeline notice's own two decisions
  (`lib/power/meterSilenceNotice.ts`): when Main's fail-closed pass has run
  for a silent meter or a frozen reading, and when readings for that pass
  return. The notice tells its `MeterSilenceAnnouncementListener` once per
  announcement, at the decision, before the timeline write; a write Homey
  refuses is retried on the next check without telling it again. The
  listener is `lib/webPush/meterSilencePush.ts`, built with the notice in
  `setup/appMainFreshnessEscalation.ts`; it returns at once, and a push
  failure never reaches the notice or the silence policy. So it is sent when
  the notice speaks and not otherwise: never in Simulation mode (the pass
  never latches), never in price-only control or without a household meter
  (the notice's check does not run), never for a gap that ends before the
  pass, and again after a restart once the restarted app's pass runs, as the
  timeline notice is. A hold (no limit on) is announced as well as a shed;
  a shed that follows a hold on the same silence is a second announcement.
  The notice is Main's alone, so a meter area's silent meter sends nothing.
- **What (power readings).** Title `No new power readings` when readings
  stop, `Power readings back` when they return. Bodies cut the timeline
  notice to its meaning: `No new power reading for 10 min. PELS has limited your
  managed devices until one arrives.`; for a frozen reading `Your power
  reading has not changed for 25 min while your devices' readings did. PELS has
  limited your managed devices until it changes.`; in a hold the second
  sentence is `No limit is on, so PELS leaves your managed devices as they
  are, apart from solar-surplus loads.`; on the return `PELS is resuming your
  managed devices.` or, after a hold, `PELS is planning your managed devices
  as usual.` No remedy: the tap opens PELS, where the no-readings banner
  names it. One Topic (`meter-silence`), so the push service keeps only the
  latest undelivered message; a tag per silence, so its return replaces it on
  the phone, while a later outage shows as a notification of its own (one
  that replaced an earlier return under the same tag would show without an
  alert). TTL 12 hours: a stopped message stays true until its return
  replaces it, and that carries either across a phone off overnight.
- **Which alerts.** Each entry in `web_push_subscriptions` lists the alerts
  its installation wants from that Homey (`alerts`: `capacity_shortfall`,
  `meter_silence`).
  An entry without it was written before alerts could be chosen and wants the
  peak demand alert only; an unknown name is skipped, not a reason to drop
  the entry. `WebPushSender` sends a message only to the entries that want
  its alert (`WebPushDelivery.alert`).
- **Keys.** A browser holds one subscription per installed web app, tied to
  one sender (VAPID) key, while the web app talks to several Homeys. So the
  browser makes the P-256 key pair (WebCrypto) and hands it, with the
  subscription, to every Homey whose alerts are turned on, in the `web_push_subscriptions`
  setting: one entry per installation, under a random id, holding the
  endpoint, `p256dh`, `auth`, the key pair and the alerts chosen for that
  Homey. No new route: the web app writes the setting with the app-settings
  call the launcher's add form already uses, reading it first and changing
  only its own entry. The browser keeps its side in localStorage
  `pels.webapp.push.v1`, apart from the Homey list, because that list goes
  into phone codes; fields an earlier web app wrote there (`offerShown`,
  alerts in the entry) are not read.
- **Sending.** `lib/webPush/` encrypts per RFC 8291 (`aes128gcm`) and signs
  per RFC 8292 (ES256, `aud` the push service origin, `sub`
  `https://pels.barelysufficient.org/app/`) with `node:crypto` alone, and
  POSTs through `lib/utils/httpRequest.ts` with a 10 s timeout and no
  redirects. It sends only to an `https:` endpoint on a known push service
  (`fcm.googleapis.com`, `*.push.services.mozilla.com`, `*.push.apple.com`,
  `*.notify.windows.com`), so the setting cannot point a Homey anywhere else.
  A 404 or 410 removes that entry; anything else is logged with the push
  service's host and status, never an endpoint or key.
- **The page.** Settings → Notifications (`settings/notifications`), in the
  web app only: `src/remote/webAppNotifications.ts` renders
  `ui/views/WebAppNotificationsView.tsx` into the page and un-hides its hub
  row. The markup ships in `index.html` with the row `hidden`; the settings
  page inside Homey runs `script.ts`, which never installs the controller,
  so the row stays hidden there. The page is one switch per alert, for the
  Homey the build shows: they write that Homey's entry and no other. A build
  is the settings UI of one PELS version and opens only on a Homey running
  it, so every alert the page offers is one that PELS sends; `ui_version`'s
  `webPush: true` is no longer read by the web app.
- **Hand-over.** The browser side is shared. The first switch turned on, on
  any Homey, asks for permission from the tap, registers the service worker
  (`../sw.js`, scope `/app/`), makes the key pair and subscribes; later
  switches, there or on another Homey, reuse that subscription. Each change
  reads this Homey's setting and writes only this browser's entry, only when
  it differs; the last switch off on a Homey takes the entry off it. The
  browser keeps `syncedHomeyIds` in `pels.webapp.push.v1`: the Homeys that
  hold an entry for it, as far as it knows. A write adds the Homey, a removal
  takes it out, and opening the page corrects it from what the Homey holds.
  Once a removal leaves it empty, the browser drops its subscription and the
  record. Opening the page also follows the browser: a subscription it no
  longer holds (permission revoked, site data cleared) clears the record,
  and a renewed one is written to this Homey again with the alerts it held;
  another Homey gets it when its own page opens. Removing a Homey from the
  launcher's list removes this browser's entry from it first, waiting at most
  5 s, and drops the subscription when no Homey is left holding one. A Homey
  that is never reached gets 410 from the push service once the browser has
  unsubscribed and drops the entry itself.
- **Where.** The page and its hub row are there wherever the browser supports
  push (service worker, `PushManager`, `Notification`), in a tab or
  installed. Safari on an iPhone or iPad offers push only to a web app added
  to the Home Screen and exposes none of it in a tab, so there
  (`decideWebPushOffer`, `remote/webPushSync.ts`) the page says how to add it
  instead. A Home Screen web app on iOS keeps its own storage, apart from
  Safari's, so the Homeys listed in Safari are not there and the hint says to
  add them there. A phone code opens in Safari, so on an iPhone the Home
  Screen app's Homeys come from its own add form. Where push cannot work at
  all, there is no Notifications hub row and no link to it from Alerts.
- **Finding it.** The hub row under Settings, and `Notification settings`
  at the top of the Alerts page wherever this page exists
  (`offerAlertsNotificationSettings`). Builds published before the page link
  the bell to `../?choose#webapp-notifications-panel`, a card the launcher no
  longer has; that link now shows the list.

## Alerts bell

The Homey bar always has a bell icon button named `Alerts` beside `Your
Homeys`, in every browser and on every page; it opens the Alerts page
(`showTab`), the same page as the Settings hub row in both hosts (see
`notes/ui-terminology.md` § "Alerts page"). Its back arrow returns to the page
the bell was tapped on.

A dot on the bell (accessible name `Alerts, new alert`) means the newest row
in `alerts_timeline` is later than the newest row this browser saw on that
Homey's Alerts page. The browser keeps that time per Homey id in
`pels.webapp.alertsSeen.v1` (`remote/webAppAlertsBell.ts`), written when the
page is shown and whenever the list is read while it is shown, so a row that
arrives while the page is open is seen at once. Both times are the Homey's own
row times; the browser's clock never enters the comparison. The bell has no
count and says nothing about whether a situation is still going on. The rows
arrive with the bootstrap and with `settings.set` events, so the dot follows
the runtime without a poll.

## From the Homey settings page

Settings → Open in a browser walks through adding the Homey on a computer and
then the phone, shows this Homey's address to copy and links to
`/app/?open=<homeyId>`, which opens that Homey once the
owner has added it. Homey's web app serves the page from the Homey's own
cloud host when it reaches the Homey through the cloud, and from the
home-network address when the browser can reach the Homey directly (the usual
case at home). Every boot from the cloud host saves it in the
`web_app_cloud_host` setting when it changed
(`shared-domain/src/settings/webAppCloudHost.ts`); the bootstrap carries the
setting, so an unchanged host costs no call. A setting rather than the
userdata store because it then needs no API route of its own: a change to the
app's routes holds up certification, and every extra call counts against the
cloud's limit (owner, 2026-10-23). `ui_version` hands the host out only when it
is an Athom host named for this Homey (`shared-domain/src/homeyCloudHost.ts`). The
address shown is the page's own cloud host, else the one PELS learned, else
the bare id, and the link carries a known host (`&via=<host>`). The
web app takes `via` only for a Homey it already lists, only an Athom host
named for that Homey, and only once that host answers a ping. It never fills in the add form from a link: where an API
key is sent must come from the owner, or a crafted link naming someone else's
Homey could collect keys. The web app removes this entry from its own settings
hub.

## Load time

Through the cloud a small request takes 0.1 to 0.4 s and `ui_bootstrap` 0.4
to 1.4 s, so a boot that waits on one call after another costs seconds; on the
home network the waves cost little. Fewer waves is the lever for time:
`ui_bootstrap` carries every setting the boot reads, and a value it served is
final, so an absent key gets no cold-start re-reads either.

Requests also count against the cloud's per-Homey rate limit, so boot sends
each read once. A boot of the browser stub now sends about 15 calls. Readers
of one read model that miss the cache together share a single request
(`getApiReadModel`). The share is keyed by the cache's invalidation
generation, so a read that starts after an invalidation never joins an older
request, and the "newer refresh wins" guards still hold. A panel activation
whose roster refresh published a scope change leaves the refresh to the
panel's scope subscription instead of running it twice. Pages load their own
lists when opened, such as the Homey device lists for Advanced and the weather
pickers. An open page follows pushes and settings events: the plan carries the
rescue chip's gate, and the 30 s status poll re-reads the plan and the
smart-task history only every fourth time, as a safety net for a push the
WebView missed.
