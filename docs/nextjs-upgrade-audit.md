# Next.js upgrade audit

Written 2026-12-28. Read-only: no code, test, setting or package was changed, and nothing
was installed. This file is the only thing created.

The question: Rehearse is on Next.js 13.5.11 (commit 11027ed). `npm audit` still lists 5
packages. The plan is to do the major upgrade after the first class. Is that plan safe?

---

## 1. The answer in short

- **34 Next.js advisories** are listed against our version. **25 do not reach us, 6 reach
  us, 3 are unsure.**
- Of the 6 that reach us, **5 are the same kind of problem**: a crafted request can make
  the server spend its time decoding it, so pages get slow or stop answering (denial of
  service). The sixth only concerns a developer's own machine while `npm run dev` is
  running.
- **Nothing I found lets an outsider read data, change data or run code on our site.**
  The four "critical" items all need something Rehearse does not have (a Windows server,
  or an image an attacker can put in front of the image optimizer).
- **The 4 postcss advisories do not reach us.** The three test tools are never part of the
  deployed site.
- **The 5 that reach the live site, and 2 of the unsure ones, can be closed today without
  an upgrade**, with firewall rules in the Vercel dashboard (section 7). No deploy needed.
- **The upgrade is medium-sized** (section 8): about 40 files, most of it mechanical, with
  the real risk in things the tests cannot see (sign-in cookies, live calls, the build).
- **Recommendation: keep the plan and upgrade after the first class, on three conditions**
  (section 9): put the firewall rules in now, re-check after every monthly Next.js security
  release, and prepare the upgrade on a branch in January so it can ship in days if it has
  to.

Three facts that change the picture you gave me:

1. **Next.js 13 is no longer supported.** The Next.js support policy lists 13.x and 14.x
   as unsupported. No fix will ever be released for 13.5. Every new advisory that reaches
   us stays open until we upgrade.
2. **The fixes are not only in Next.js 16.** Every advisory in this list is also fixed in
   15.5.31. But security releases for Next.js 15 end on **31 January 2027**, so 16 is the
   right target anyway. Next.js 16 is promised security fixes until late 2028.
3. **The list will grow.** Next.js has published a security release every month since July
   2026. The release of 15 December 2026 names 8 more advisories; four of the ones I looked
   up are not in the advisory database yet, so `npm audit` does not show them (section 6).

---

## 2. What `npm audit` reports today

Both commands ran on 2026-12-28 and reached the npm registry.

| Command | Packages listed | Critical | High | Moderate |
| --- | --- | --- | --- | --- |
| `npm audit --json` | 5 | 3 | 1 | 1 |
| `npm audit --omit=dev --json` | 2 | 1 | 1 | 0 |

| Package | Installed | Worst severity | Advisories | Part of the deployed site |
| --- | --- | --- | --- | --- |
| `next` | 13.5.11 | critical | 34 | yes |
| `postcss` (the copy inside `next`) | 8.4.31 | high | 4 | build step only |
| `vitest` | 3.2.7 | critical (through the two below) | 1 of its own | no |
| `@vitest/mocker` | 3.2.7 | moderate | 2 | no |
| `tinypool` | 1.1.1 | critical | 2 | no |

For all five the report says `fixAvailable: false`: npm offers no fix it can apply inside
the version ranges in `package.json`.

Fixed versions, from the advisory pages:

- `next`: every advisory below is fixed by 15.5.31 or by 16.5.2 (the newest releases, from
  the Next.js blog post "December 2026 Security Release").
- `postcss`: 8.5.23. Our own `postcss` is already 8.5.35; only the copy that Next.js 13.5
  carries is old. Next.js 16.5.2 depends on postcss 8.5.23.
- `vitest` and `@vitest/mocker`: 4.1.12, or 5.0.3. So vitest 4 is enough; vitest 5 is not
  required.
- `tinypool`: 2.1.2.

---

## 3. Facts about Rehearse that the verdicts rest on

Each verdict in sections 4 and 5 points at one of these.

| # | Fact | Proof |
| --- | --- | --- |
| F1 | The site runs on Vercel, not on a server we run. | You told me. The repo agrees: no Dockerfile, custom server or other host file exists; routes export Vercel's `maxDuration`. The repo alone cannot prove it. |
| F2 | `next.config.mjs` (22 lines) sets only `eslint.dirs` (lines 3-5), a `webpack` fallback (6-18) and `transpilePackages` (19). | There is no `images`, `rewrites`, `redirects`, `headers`, `i18n`, `experimental`, `distDir` or `basePath` in the file. With no `images` setting, the optimizer in 13.5.11 accepts only addresses on our own site and refuses any other (`node_modules/next/dist/server/image-optimizer.js:231-255`). |
| F3 | There are no Server Actions. | A search of all source for `use server` found nothing. No `useFormState`, `useFormStatus` or `formAction`. No `<form>` with a `method` or `action`. |
| F4 | App Router only. | There is no `pages/` or `src/pages/` folder. No `next/router`, `getServerSideProps`, `getStaticProps`. |
| F5 | No `next/image`, `next/script`, `next/font`, `next/og`. | Searches found nothing. The only Next.js modules imported are `next/link`, `next/navigation`, `next/server`, `next/headers`, `next/cache`. |
| F6 | No route or page asks for the edge runtime. | No `runtime = "edge"` anywhere. Only `middleware.ts` runs there, as all middleware does. |
| F7 | The middleware decides by path and redirects. | `middleware.ts`: matcher at lines 150-160 (`/teacher/*`, `/student/*` and five sign-in pages; no `/api`); path checks at 57 and 69; redirects at 60, 64, 76, 89, 114, 139 (the default, temporary kind, with no caching header); `NextResponse.next({ request })` at 37, 42, 70, 124. |
| F8 | Sign-in is also checked outside the middleware. | `app/student/layout.tsx:22`, `app/teacher/layout.tsx:18`, every page under `/student` and `/teacher`, and the route handlers (`lib/api-auth.ts`, `lib/server/call-io-access.ts`, or `getStudentSession` directly). Only login, register and logout have no check, by nature. |
| F9 | 36 route handlers, all under `/api/` or `/tester/ai-call/api/`. They read request bodies only as JSON. One returns something other than JSON. | No `formData()`, `arrayBuffer()` or `blob()` in any route. `app/api/student/call-speech/route.ts:75` passes the speech vendor's sound on, with our own two headers. No GET handler streams. |
| F10 | Every request our server sends has a JSON body, and none is built from a `Request` object. | The five routes that call a vendor all use `body: JSON.stringify(...)`. A search for `new Request(` in our code, and in the installed Supabase and OpenAI libraries, found nothing. |
| F11 | No Content-Security-Policy and no nonce. | Searches found nothing outside test files. |
| F12 | The only CSS is ours. | `app/layout.tsx:9` imports `app/globals.css`; no other CSS import exists. `postcss` is named only in `postcss.config.js` (Tailwind, autoprefixer). No app code imports it. The CSS has no source-map comment. |
| F13 | `sharp` is a development dependency, installed at 0.35.6. | `package.json:37`, `package-lock.json`. Next.js 13.5.11 does not depend on sharp; it uses it only if it can find it (`node_modules/next/dist/server/image-optimizer.js:94`). |
| F14 | In Next.js 13.5.11 the Server Action request decoder runs even though we have no Server Actions. | `node_modules/next/dist/server/app-render/action-handler.js`: lines 167-173 let in any POST that has a `Next-Action` header, or whose body is a form (`multipart/form-data` or `application/x-www-form-urlencoded`); the decoding happens at 226-306; the check that the action exists comes after, at 320. It is called for every App Router page request (`app-render.js:540`). |
| F15 | Our own browser code only sends JSON. | 48 requests set `Content-Type: application/json`. No `FormData`, no form-encoded body, no `sendBeacon`. |
| F16 | Three public pages may be built as static pages: `/join`, `/join/[joinCode]`, `/student-login`. Every other page is built per request. | The other 23 pages read the session cookie, read the query string, or are under a layout marked `force-dynamic`. I did not run a build, so "static" is not confirmed. |
| F17 | The test tools are development dependencies and are imported only by `tests/` and `vitest.config.ts`. | `package-lock.json` marks all three `dev`. A search outside `tests/` found no import. |
| F18 | Node.js: 26.7.0 on this machine, 20 in CI (`.github/workflows/test.yml:31`). `package.json` has no `engines` field, so Vercel uses its project setting. | I cannot see the Vercel setting. |

---

## 4. The 34 Next.js advisories

"Reaches us" means: the advisory lists our version, and the condition it names is true for
Rehearse. I did not try any attack.

Severity is the advisory's own. Fixed versions are in section 2.

| # | Advisory | What it is, in plain words | The condition it needs | Does Rehearse meet it | Verdict |
| --- | --- | --- | --- | --- | --- |
| 1 | GHSA-2464-fhr4-w9xw (CVE-2026-96889), critical | A memory bug in the image library lets a crafted image run code on the server. | The Next.js image optimizer must process the image, with `sharp` older than 0.35.5, on Linux. | No. `sharp` is 0.35.6, the advisory's own workaround (F13). And the optimizer only takes images from our own site or from hosts named in the config; we name none (F2) and nothing on our site serves a file an outsider supplied (F9). | DOES NOT REACH US |
| 2 | GHSA-2xp9-vwfh-vxw4, critical | A bug in the AVIF image decoder lets a crafted AVIF image run code on the server. | The optimizer must be given an AVIF image the attacker controls. | No. Same reason as row 1: no outside image host is allowed (F2), no upload exists (F9). | DOES NOT REACH US |
| 3 | GHSA-36qx-fr4f-26g5 (CVE-2026-44573), high | Protected page data can be fetched around the middleware. | Pages Router with `i18n` set, and sign-in checked only in middleware. | No. No Pages Router, no `i18n` (F4, F2). | DOES NOT REACH US |
| 4 | GHSA-3g8h-86w9-wvmq (CVE-2026-44572), low | One request can make a cache store a broken redirect, so the redirect stops working for others. | Middleware redirects, behind a cache that stores them. | No. We do redirect in middleware (F7), but Vercel runs middleware before it looks in its cache (Vercel docs, "How Routing Middleware Works"), and our redirects carry no caching header. | DOES NOT REACH US |
| 5 | GHSA-3h52-269p-cp9r (CVE-2025-48068), low | A malicious web page open in the same browser can read some source code from the dev server. | `npm run dev` running on that machine, App Router. | Yes, on a developer's machine only (`package.json:6`). Never on the deployed site. | REACHES US (developer machines only) |
| 6 | GHSA-3x4c-7xq6-9pq8 (CVE-2026-27980), moderate | The optimizer's image cache on disk can be filled until the disk is full. | A server that keeps that cache on its own disk. | No. The advisory says platforms with their own image optimization, and it names Vercel, are not impacted (F1). | DOES NOT REACH US |
| 7 | GHSA-4342-x723-ch2f (CVE-2025-57822), moderate | Middleware that copies request headers into its response can be made to send requests elsewhere. | Self-hosted, and middleware passing request headers into `NextResponse.next()` as response headers. | No. Not self-hosted (F1). Our calls pass `{ request }`, which forwards the request, not headers into the response (F7). | DOES NOT REACH US |
| 8 | GHSA-4633-3j49-mh5q (CVE-2026-64647), moderate | Two different requests our server sends can share one cached answer. | A server-side request whose body is not valid UTF-8 text. | No. Every body our server sends is JSON text built from parsed JSON (F10), and no route accepts raw bytes (F9). | DOES NOT REACH US |
| 9 | GHSA-4c39-4ccg-62r3 (CVE-2026-64646), moderate | A very large request can exhaust memory. | A Server Action that runs on the edge runtime. | No (F3, F6). | DOES NOT REACH US |
| 10 | GHSA-5j59-xgg2-r9c4 (upstream CVE-2025-67779), high | A crafted request sends the request decoder into an endless loop, so the server stops answering. | App Router. Our version is in the listed range. | Yes. We use the App Router, and the decoder runs without any Server Action (F14). | REACHES US |
| 11 | GHSA-68g3-v927-f742 (CVE-2026-64648), moderate | Two different requests our server sends can share one cached answer. | Code that calls `fetch(new Request(a), b)` with two different settings. | No. No `new Request(` in our code or in the Supabase and OpenAI libraries (F10). | DOES NOT REACH US |
| 12 | GHSA-7gfc-8cq8-jh5f (CVE-2024-51479), high | Sign-in checks done in middleware by path can be skipped. | Authorization done in middleware by path. | We do that (F7), but the advisory says apps hosted on Vercel are already protected automatically, whatever their Next.js version. Our pages, layouts and routes also check sign-in themselves (F8). | DOES NOT REACH US |
| 13 | GHSA-8h8q-6873-q5fj (upstream CVE-2026-23870), high | A crafted request makes the request decoder use the processor heavily. | App Router. Range `>= 13.0.0`. | Yes (F14). | REACHES US |
| 14 | GHSA-955p-x3mx-jcvp (CVE-2026-64643), moderate | The ids of Server Actions can be listed by anyone. | Server Actions, or `use cache`. | No (F3). | DOES NOT REACH US |
| 15 | GHSA-9g9p-9gw9-jx7f (CVE-2025-59471), moderate | A huge outside image can exhaust the server's memory. | Self-hosted, with `images.remotePatterns` set. | No (F1, F2). | DOES NOT REACH US |
| 16 | GHSA-c4j6-fc7j-m34r (CVE-2026-44578), high | A crafted WebSocket request makes the server fetch other addresses. | Self-hosted on the built-in Node.js server. | No. The advisory says deployments hosted on Vercel are not affected (F1). | DOES NOT REACH US |
| 17 | GHSA-ffhc-5mcf-pf4q (CVE-2026-44581), moderate | A bad nonce value can be cached into a page and run script for later visitors. | App Router pages that use CSP nonces, behind a shared cache. | No. No CSP, no nonce (F11). | DOES NOT REACH US |
| 18 | GHSA-fr5h-rqp8-mj6g (CVE-2024-34351), high | A Server Action that redirects can be made to fetch other addresses. | Self-hosted, a Server Action, a redirect to a relative path. | No (F1, F3). | DOES NOT REACH US |
| 19 | GHSA-g5qg-72qw-gw5v (CVE-2025-57752), moderate | An image meant for one signed-in user can be cached and shown to another. | API routes that return images depending on the cookie, with image optimization on. | No. No route returns an image (F9). | DOES NOT REACH US |
| 20 | GHSA-g77x-44xx-532m (CVE-2024-47831), moderate | The image optimizer can be made to use the processor heavily. | The built-in optimizer. | No. The advisory lists "hosted on Vercel" as not affected (F1). | DOES NOT REACH US |
| 21 | GHSA-ggv3-7p47-pfv8 (CVE-2026-29057), moderate | A second request can be smuggled through a rewrite to another server. | `rewrites` to an outside server. | No rewrites (F2). The advisory also says it does not impact Vercel. | DOES NOT REACH US |
| 22 | GHSA-gx5p-jg67-6x7h (CVE-2026-44580), moderate | Untrusted text placed in an early-loading script can run as script. | `next/script` with `beforeInteractive` and untrusted content. | No `next/script` (F5). | DOES NOT REACH US |
| 23 | GHSA-h25m-26qc-wcjf (upstream CVE-2026-23864), high | A crafted request makes the request decoder use heavy processor or memory, or crash. | App Router. Range `>= 13.0.0`. | Yes (F14). Vercel's changelog note says it put a rule on its own firewall for every project it hosts, and warns not to rely on that rule alone. | REACHES US |
| 24 | GHSA-h64f-5h5j-jqjh (CVE-2026-44577), moderate | A large file on our own site can exhaust memory when run through the optimizer. | Self-hosted, default image loader. | No. The advisory says apps on Vercel are not impacted (F1). | DOES NOT REACH US |
| 25 | GHSA-m99w-x7hq-7vfj (CVE-2026-64641), high | A crafted request makes the server use the processor heavily. | An App Router app that has at least one Server Action. The advisory says apps without Server Actions are not vulnerable. | We have no Server Action (F3). But in 13.5.11 the decoding runs before the server checks that the action exists (F14), and the advisory's statement was written for supported versions. I cannot prove it holds for ours. | UNSURE |
| 26 | GHSA-mwv6-3258-q52c (upstream CVE-2025-55184), high | A crafted request hangs the server process. | App Router. Range `>= 13.3.0`. The Next.js post of 11 December 2025 lists ">=13.3" as affected. | Yes (F14). | REACHES US |
| 27 | GHSA-p293-qw3h-jr36 (CVE-2026-75604), critical | An outsider can run code on the server. | The server must use a Windows file system. The Next.js post says Linux and macOS are not affected. | No. Vercel builds on Amazon Linux (Vercel docs, "Build image overview"); this machine is macOS. If anyone ever runs the app on Windows, it reaches that machine. | DOES NOT REACH US |
| 28 | GHSA-p3m5-59mp-jv5r (CVE-2026-94482), high | A crafted request makes the server use the processor heavily. | Same wording as row 25. | Same as row 25. | UNSURE |
| 29 | GHSA-p9j2-gv94-2wf4 (CVE-2026-64645), high | A rewrite whose target host comes from the request can be pointed anywhere. | `rewrites()` or `redirects()` in the config with a host built from the request. | No such config (F2). | DOES NOT REACH US |
| 30 | GHSA-pc58-hwjq-p385 (CVE-2026-119348), moderate | Answers can be handed to the wrong visitor. | Self-hosted, behind an HTTP/1.1 reverse proxy that queues requests, and a route that returns a fetched response unchanged. | No. Not self-hosted (F1). For the record, one route does pass on a fetched body (`call-speech/route.ts:75`), with its own headers. | DOES NOT REACH US |
| 31 | GHSA-q4gf-8mx6-v5v3 (upstream CVE-2026-23869), high | A crafted request makes the request decoder use the processor heavily. | App Router. Range `>= 13.0.0`. | Yes (F14). Vercel's changelog note makes the same firewall statement as row 23. | REACHES US |
| 32 | GHSA-qpjv-v59x-3qc4 (CVE-2025-32421), low | A page can be served as raw data in place of HTML. | Pages Router. | No (F4). | DOES NOT REACH US |
| 33 | GHSA-vfv6-92ff-j949 (CVE-2026-44582), low | A cache can be made to serve the wrong form of a page. | Pages that a shared cache stores, and a cache that does not keep the forms apart. | Three public pages may be cached (F16). Whether Vercel's cache keeps the forms apart is not stated anywhere I read. The worst case is a broken `/join` or `/student-login` page until the cache entry expires; no private data is on those pages. | UNSURE |
| 34 | GHSA-xv57-4mr9-wg8v (CVE-2025-55173), moderate | An outside image source can make the browser download a file under a chosen name. | `images.domains` or `images.remotePatterns` set. | No (F2). | DOES NOT REACH US |

**Count: 25 do not reach us, 6 reach us (5 on the live site, 1 on developer machines), 3
unsure.**

What the 5 live-site ones mean in practice: an outsider who knows the trick can send
requests that keep our server functions busy until they time out. Pages get slow or fail
for students, and the Vercel bill for function time goes up. They do not read data, change
data or run code. I did not measure how many requests it takes.

A caution on all of these: the advisories for rows 10, 13, 23, 26 and 31 describe a bug in
React's own Server Components code, version 19. Next.js 13.5 carries an older copy of that
code. The advisories list 13.x in their affected range, and F14 shows the decoder is
reachable, so I count them as reaching us. I have not shown, and must not test, that each
trick works against our exact copy.

---

## 5. postcss, and the test tools

`npm audit` flags the postcss copy inside Next.js (8.4.31). Next.js uses it while building,
to process our CSS. It never runs when a student uses the site.

| Advisory | What it is | The condition it needs | Does Rehearse meet it | Verdict |
| --- | --- | --- | --- | --- |
| GHSA-6g55-p6wh-862q (CVE-2026-45623), high | A comment inside a CSS file makes postcss read another file from disk and leak a little of it. | CSS that an attacker wrote is run through postcss. | No. The only CSS processed is `app/globals.css`, which is ours and has no such comment (F12). No user CSS is ever processed. | DOES NOT REACH US |
| GHSA-r28c-9q8g-f849 (CVE-2026-73646), high | The same route, reading `.map` files. | Same. | No (F12). | DOES NOT REACH US |
| GHSA-fxqj-rqcc-2cmp (CVE-2026-69153), moderate | The first fix was incomplete; the same route again. | Same. | No (F12). | DOES NOT REACH US |
| GHSA-qx2v-qp2m-jg93 (CVE-2026-41305), moderate | CSS written back out can close a `<style>` tag and start a script. | User CSS parsed and written into a page. The advisory says it concerns uses outside a bundler. | No (F12). | DOES NOT REACH US |

**vitest, @vitest/mocker and tinypool are never part of the deployed site** (F17). They run
only when someone runs `npm test`, here or in CI. The two vitest advisories need vitest's
dev server or browser mode to be reachable, which `vitest run` does not start. The two
tinypool advisories need another bug elsewhere in the test process first.

---

## 6. Advisories that `npm audit` does not show yet

The Next.js post "December 2026 Security Release" (15 December 2026) names 8 advisories.
None is in our `npm audit` list. I looked four up in the advisory database
(GHSA-88fg-wmqf-r2vf, GHSA-v3w4-h9c5-whmh, GHSA-8887-pcm3-cj28, GHSA-7v27-pfr2-q832): all
four pages answer "page not found", so they are not published there yet. When they are,
`npm audit` may list some of them against 13.5.11.

From the post's own descriptions, checked against the facts in section 3:

| Advisory | What the post says it needs | Rehearse |
| --- | --- | --- |
| GHSA-4f2j-f7g9-g3gf | A Server Action that redirects | No Server Actions (F3) |
| GHSA-rq6j-fh97-5944 | A custom `distDir` | Not set (F2) |
| GHSA-88fg-wmqf-r2vf | A GET route handler that streams | None (F9) |
| GHSA-8887-pcm3-cj28, GHSA-7v27-pfr2-q832 | Image bytes an attacker controls, at a source the optimizer allows | None (F2, F9) |
| GHSA-v7pf-f7p7-pj9g | Links to targets an attacker influences, with a prefetch feature of Next.js 16 | Not on 13.5 |
| GHSA-v3w4-h9c5-whmh | Middleware that authorizes by query parameter | Ours uses the path and a cookie (F7) |
| GHSA-ccxq-p9j9-rxm5 | Turbopack fetching fonts | Not used (F5) |

By these descriptions none of the 8 reaches us. Their version ranges are not published, so
this is a reading of the post, not a verdict.

The same post changes a rule: Next.js will **no longer treat a way around the middleware as
a vulnerability**. Its words: "Proxy is not an authorization boundary." This matters to us
in a good way: Rehearse already checks sign-in in its pages, layouts and routes (F8).

---

## 7. What can be closed now, without an upgrade

Nothing below was done.

### 7.1 The denial-of-service group (rows 10, 13, 23, 26, 31, and the unsure rows 25 and 28)

All seven come in through one door: the Server Action request decoder (F14). Rehearse has
no Server Actions (F3), so nothing legitimate ever uses that door. It can be shut at
Vercel's firewall, before the request reaches our code.

**Where:** Vercel dashboard, the project, Firewall, Configure, Add New, Rule. Vercel's docs
say custom rules are available on all plans, take effect at once and need no deploy.

**The rules** (parameters and operators are from Vercel's "Rule Configuration Reference"):

| Rule | If | Then |
| --- | --- | --- |
| A | Request Header `next-action` Exists | Deny |
| B | Method Equals `POST` AND Request Header `content-type` Starts with `multipart/form-data` | Deny |
| C | Method Equals `POST` AND Request Header `content-type` Starts with `application/x-www-form-urlencoded` | Deny |

These are exactly the three ways into the decoder (`action-handler.js:167-169`).

**Why they are safe for us:** our pages never send a `Next-Action` header (F3), our browser
code only sends JSON (F15), and no route reads a form body (F9). Sign-in for professors
talks to Supabase's own address, not ours.

**How to put them in:** Vercel's docs advise setting each rule to **Log** first, watching
the live traffic, then switching to Deny. If the log shows a real student request matching,
stop and tell me: it would mean something in section 3 is wrong.

**What they are not:** a fix. They block the door, not the bug. If a later feature uses a
Server Action or a plain HTML form post, the rules must change first. I have not tried
them.

**Second choice:** the same three checks at the top of `middleware.ts`, with its matcher
widened to every path. That is a code change to an ask-first file and needs a deploy. The
firewall is better.

### 7.2 The dev-server item (row 5)

Next.js 13.5 has no setting for it (the setting arrived in 14.2.30). Until the upgrade:
while `npm run dev` is running, do not browse other sites in the same browser. The upgrade
closes it.

### 7.3 The cache item (row 33, unsure, low)

It could be closed by marking the three public pages as built per request. That is a code
change for a low-severity item on pages with no private data. I would leave it.

### 7.4 Keep these as they are until the upgrade

Each of these would move a row from "does not reach us" to "reaches us":

- Do not add `images` settings, `next/image`, or any upload that serves files from our own
  address.
- Do not add `rewrites`, or `redirects` in `next.config.mjs`.
- Do not add Server Actions, edge-runtime routes, CSP nonces, or `next/script` with
  `beforeInteractive`.
- Keep `sharp` at 0.35.5 or newer (it is 0.35.6 since the `npm audit fix` of 28 December).
- Keep checking sign-in inside every new page and route, not only in the middleware.

---

## 8. The upgrade: 13.5.11 to 16.5

### 8.1 Target

Next.js 16.5.2 is the current release, and 16 is the actively supported line. The Next.js
post of 16 December 2026 says Next.js 17 arrives early in 2027 and removes webpack, and
that 16 will keep getting security fixes until late 2028. So 16 is a stable place to stand
for two years.

### 8.2 What it needs

| Thing | Needed | We have | Gap |
| --- | --- | --- | --- |
| Node.js | 20.9 or newer (the upgrade guide, and `engines` in the Next.js repository at tag v16.5.2) | 26.7.0 here; 20 in CI; Vercel offers 22, 24, 26 | None here or in CI. **The Vercel project setting is unknown: please check it.** |
| React | 19 for the App Router (the version 15 guide makes 19 the minimum for `react` and `react-dom`) | 18.3.1 | A major version |
| TypeScript | 5.1 or newer | 5.9.3 | None |
| ESLint | 9 or newer for `eslint-config-next` 16 | 8.57.1 | A major version, and a new config file format |

### 8.3 Packages that move with it

| Package | From | To |
| --- | --- | --- |
| `next` | 13.5.11 | 16.5.x |
| `react`, `react-dom` | 18.3.1 | 19.x |
| `@types/react`, `@types/react-dom` | 18.x | 19.x |
| `eslint-config-next` | 13.5.11 | 16.5.x |
| `eslint` | 8.57.1 | 9 or newer |

Nothing else has to move. No other package we install declares a React or Next.js
requirement (checked in `package-lock.json`): the Anam, LiveKit, Supabase and OpenAI
libraries do not depend on React. `vitest` does not have to move with Next.js; moving it
to 4.1.12 or newer is a separate, test-only change.

### 8.4 Breaking changes that touch code we have

**1. Request data becomes asynchronous (version 15; the old way is removed in 16).**
`cookies()`, and the `params` and `searchParams` a page or route receives, must be awaited.

- `cookies()`: `lib/student-session.ts:24, 37, 48` and `lib/supabase/server.ts:21`.
- Because of the second one, `createClient()` becomes asynchronous, and its 11 callers must
  await it: `lib/api-auth.ts`, `lib/auth-helpers.ts`, and the pages `(auth)/login`,
  `(auth)/register`, `teacher/analytics`, `teacher/classes/[classId]`, `teacher/dashboard`,
  `teacher/library`, `teacher/settings`, `teacher/simulation/[id]/edit`,
  `teacher/simulation/[id]/results`.
- Pages that read `params` or `searchParams` (12): `join/[joinCode]`, `signup`,
  `student-register`, `(auth)/login`, `tester/ai-call`, `student/classes/[classId]`,
  `student/simulation/[id]`, `.../[id]/entry`, `.../[id]/complete`,
  `teacher/classes/[classId]`, `teacher/simulation/[id]/edit`, `.../[id]/results`. The last
  three also read `params` in `generateMetadata`.
- Route handlers that read `params` (5 files): `api/student/crm-leads/[leadId]/route.ts`,
  `.../[leadId]/select/route.ts`, `api/professor/classes/[classId]/route.ts`,
  `.../[classId]/students/route.ts`, `.../[classId]/simulations/route.ts`.
- Tests: 6 test files call a handler with `{ params: { ... } }`.

The upgrade guide names a codemod for this change. Two of these files are session code
(`lib/student-session.ts`, `lib/supabase/server.ts`), which the project rules protect.

**2. React 18 to 19.** A search for the APIs React 19 removed found none in our code (no
`defaultProps`, `propTypes`, `ReactDOM.render`, string refs, legacy context, test
renderer). `forwardRef` (9 uses) still works. The risk is behaviour, not compile errors:
the live call hooks run many effects, and they are the part of the app no test drives in a
real browser.

**3. Turbopack is the default builder, and our config has a webpack block.** The guide says
the build stops with an error when it finds a custom webpack configuration.
`next.config.mjs:6-18` is
such a block (it hides `fs`, `net` and `tls` from the browser bundle). Choices: build with
`--webpack` for now, or move the block to `turbopack.resolveAlias`. Since Next.js 17
removes webpack, the second is the lasting one. `transpilePackages: ['three']` (line 19)
names a package that is not installed.

**4. `next lint` is removed.** `package.json:9` runs it, and `next.config.mjs:3-5` holds an
`eslint` setting that is also removed. Linting moves to the ESLint command, with a new
config file in place of `.eslintrc.json`. The new `eslint-config-next` also turns on
stricter React Hooks rules as errors; the guide warns that code which passed lint before
can fail after the upgrade with no change made. We have 98 `useEffect` calls in 44 files,
some in
locked call files. How many the new rules flag is unknown until it is run.

**5. `middleware.ts` becomes `proxy.ts`.** The old name is deprecated, not yet removed. The
new file runs on the Node.js runtime only. Our middleware uses the Supabase client and the
session token check (written for the edge runtime, its file comment says). Both should run
on Node.js too, but this is the sign-in gate, so it needs a real test.

**6. Caching defaults (version 15).** Requests our server sends are no longer cached by
default, GET route handlers are no longer cached by default, and the browser no longer
reuses a page when navigating back to it by link. Our 12 GET handlers read the session
cookie, so they were never cached; no change expected. Pages will be fetched afresh more
often, which is what a progress dashboard wants, but it is a behaviour change to look at.

### 8.5 Breaking changes that do not touch us

All the `next/image` changes (F5). `next/font`, `ImageResponse`, AMP, runtime config, the
`geo` and `ip` request fields, `experimental-edge`, parallel routes, sitemap and icon
functions, Sass, PPR flags: none is used.

### 8.6 Size: medium

- **Why not small:** three major versions of Next.js and one of React at once. About 40
  files: 17 pages, 5 route files, 4 library files, 6 test files, and the config, lint,
  package and middleware files. It touches the sign-in cookie code, the middleware and
  every student page.
- **Why not large:** the app uses none of the features that are hard to move (F3, F4, F5,
  F6). Most edits are the same one-line change, and a codemod exists for it. The type check
  and 1,919 tests will catch most mistakes in that part.
- **Where the real risk is:** in what the tests cannot see. Sign-in and sign-out on the
  real site; the middleware under its new runtime; both live calls with each of the three
  call setups; the waiting line; the first Turbopack build on Vercel; the new lint rules.
  Each needs a full manual pass on a deployed copy before students see it.

One thing that may shrink the risk, which is my reasoning and not from the guide: in
JavaScript, awaiting a value that is not a promise simply returns it. So the edits in item
1 could be made first, while still on 13.5, and shipped and watched on their own. The
version change would then be a much smaller step. This would need checking before it is
relied on.

---

## 9. Recommendation

**Keep the plan: upgrade after the first class. But only with these three conditions.**

Why waiting is acceptable:

- What reaches the live site is denial of service only. No advisory in the list gives an
  outsider our data or code execution on our deployment.
- That group can be shut at the firewall today (section 7.1).
- The upgrade is medium-sized and lands on exactly the things that must not break before
  February: sign-in, every student page, and the live calls on a new major version of
  React. January is also the first real use of the waiting line and the rate limits.

Why waiting is not free:

- 13.5 will never get a fix. The list grows every month, and each new item has to be read
  by hand against section 3.
- For an unsupported version, nobody promises that an advisory's version range was checked
  against 13.x at all.

The three conditions:

1. **Put the firewall rules in now** (section 7.1), in Log mode first, then Deny.
2. **Re-check after every monthly Next.js security release.** Run `npm audit`, and read
   each new advisory against section 3. The ones to worry about are those that need only
   what we have: the App Router, middleware, route handlers.
3. **Build the upgrade on a branch in January, without deploying it.** Then it is days away,
   not weeks, if it is ever needed in a hurry.

And two smaller ones:

- **Give "after the first class" a date**, in a quiet window. If it means between two class
  sessions, it is the worst time: students are mid-simulation. A break, or the end of the
  first cohort, is better.
- **Check the Node.js version in the Vercel project settings** (F18).

**What would change this advice:** an advisory that reaches us, gives access to data or
code, and cannot be blocked at the firewall. Then the upgrade ships at once, and condition
3 is what makes that possible.

---

## 10. Sources read

All on 2026-12-28. Named in words, as the project rules ask.

- **GitHub Advisory Database:** the page of each advisory in sections 4 and 5 (34 for
  Next.js, 4 for postcss), the 4 for vitest and tinypool, and GHSA-7qx7-33qx-rqx2. Four
  December ids answered "page not found" (section 6).
- **Next.js blog:** "Next.js Security Update: December 11, 2025"; "August 2026 Security
  Release"; "Next.js Security Update for a Critical Upstream Issue" (22 September 2026);
  "Next.js Security Update for Upstream Vulnerabilities" (14 October 2026); "November 2026
  Security Release"; "December 2026 Security Release"; "Deprecating webpack support as
  Next.js moves to Turbopack" (16 December 2026); the blog and security-news index pages.
- **Next.js site:** "Support Policy"; the upgrade guides "How to upgrade to version 14",
  "version 15" and "version 16".
- **Next.js repository, tag v16.5.2:** `packages/next/package.json` and
  `packages/eslint-config-next/package.json` (Node.js, React, ESLint, TypeScript and
  postcss requirements).
- **Vercel changelog:** "Summary of CVE-2026-23864"; "Summary of CVE-2026-23869".
- **Vercel docs:** "Supported Node.js Versions on Vercel"; "WAF Custom Rules"; "Rule
  Configuration Reference"; "How Routing Middleware Works on Vercel"; "Build image
  overview".
- **The installed Next.js 13.5.11 source:** `action-handler.js`, `app-render.js`,
  `image-optimizer.js`, `package.json`.

### Instructions addressed to AI agents

Found on the Next.js documentation pages, ignored, and reported here as asked:

- All three upgrade guides open with a line for automated readers: to request the page as
  Markdown with a special header, and to use an index file of the documentation. I did
  neither.
- The version 16 guide's first section recommends doing the upgrade with a coding agent.
  It says to run an upgrade command that hands the migration to an agent, and to run a
  second command that writes an agent instruction file into the project. I ran neither.

The advisory pages, the Next.js blog posts and the Vercel pages carried no such
instructions.

---

## 11. Not verified

- **No attack was tried.** "Reaches us" is from the advisory's version range and condition,
  plus reading our code and the installed Next.js source.
- **No build and no run.** Which pages are static (F16) is from reading, not from a build.
- **That the site is on Vercel, its plan, and its Node.js version.** From you, not from the
  repo.
- **Whether Vercel's own firewall rules cover every item in the denial-of-service group.**
  I read Vercel's notes for two of the five (rows 23 and 31) only.
- **That Vercel's functions run on Linux** (row 27). The Vercel page I read says so for the
  build machine only. I know of no Windows hosting on Vercel, but did not find the sentence.
- **Whether Vercel's own image service has the image bugs of rows 1 and 2.** Those
  advisories are about Next.js and `sharp`. Either way an attacker has no way to hand it an
  image (F2, F9).
- **The firewall rules of section 7.1.** Written from Vercel's documentation and the
  Next.js source. Not tried.
- **The exact newest version numbers.** `npm view` could not run in the sandbox (it could
  not write npm's cache folder), so versions come from the Next.js blog and repository.
- **The Supabase library's request code** was searched, not read line by line.
- **vitest 4 and 5:** only their advisory pages were read, not their upgrade guides.
- **The size estimate.** It is a count of files and a reading of three guides. The number
  of new lint errors, and how the live calls behave on React 19, are unknown until tried.
