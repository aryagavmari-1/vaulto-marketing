# Publishing pipeline — content sub-agent runbook (ARY-403)

How content gets from a sub-agent's draft to a live, indexed page. The loop is
**git-native and $0**: content is Markdown in this repo, a push deploys it, SEO
is automatic.

## Where content lives

| Content type | Location | Becomes |
| --- | --- | --- |
| Blog / SEO articles | `src/content/blog/*.md` | `/blog/<slug>/` (auto-listed on `/blog/`) |
| Landing-page copy | `src/config/content.ts` | the home page sections |
| Brand/domain/contacts | `src/config/brand.ts` | site-wide |

New blog posts appear automatically — drop a schema-valid `.md` in
`src/content/blog/` and it routes itself. No code changes.

## The safe write-boundary (content sub-agent contract)

A content sub-agent may **only** create/edit files under:

- `src/content/blog/**` — articles
- `src/config/content.ts` — landing copy (text values only)

It must **not** touch: `src/layouts/`, `src/components/`, `src/config/brand.ts`,
`src/config/i18n.ts`, `astro.config.mjs`, `scripts/`, `.github/`. Those are infra
(this issue / CTO). This keeps SEO, analytics, and routing correct no matter who's
writing content.

## Authoring loop

1. **Scaffold:** `node scripts/new-post.mjs "My article title"` → creates
   `src/content/blog/<slug>.md` with valid frontmatter and `draft: true`.
2. **Write** the article. Frontmatter schema (enforced at build by the content
   collection — a bad post fails the build, never ships broken):
   - `title` (string), `description` (150–160 char meta), `pubDate` (YYYY-MM-DD)
   - `draft` (bool — `true` hides it), `placeholder` (bool — marks template stubs)
3. **Preview locally:** `npm run dev`, then `npm run build` to confirm it's valid.
4. **Publish:** set `draft: false`, commit, push to `master`. The deploy workflow
   (`.github/workflows/deploy.yml`) validates the build then triggers a deploy of
   the **Render static site** (Cloudflare sits in front of it as CDN + analytics,
   but the host is Render, not Cloudflare Pages).

## What's automatic (no sub-agent action needed)

- Canonical URL, `<title>`/meta, Open Graph + Twitter cards
- JSON-LD structured data (`Organization`, `WebSite`, `SoftwareApplication`,
  `FAQPage`, `BreadcrumbList`, `BlogPosting`) — see `I18N.md`
- `hreflang` alternates + localized `sitemap-index.xml` (regenerated each build)
- Privacy-friendly analytics + on-site event tracking

## Redirects and response headers (not in this repo)

The live host is a **Render static site** (`vaulto-marketing`,
`srv-d8sld4beo5us73elng8g`) behind Cloudflare, and both its redirects and its
response headers live as **Render service-level rules** — set on the service, not
in the repo and not in a `render.yaml` (there is none here, by design). Render
reads neither `_redirects` nor `_headers` from the build output, so a
`public/_headers` file is inert; the one we shipped was a Cloudflare-Pages
leftover and was deleted in ARY-4815 (an inert file that looks like config is
worse than no file). **This section is the only record — the rules are invisible
to git.**

Set them with the Render API (key in `~/.config/vaulto/render-api.env`):

```
GET|PUT /v1/services/srv-d8sld4beo5us73elng8g/routes    # redirects
GET|PUT /v1/services/srv-d8sld4beo5us73elng8g/headers   # response headers
```

Both `PUT`s **replace the whole list** — `GET` first, then send the full set.
Both take effect immediately, without a deploy and despite `s-maxage=300`, and
both survive subsequent deploys (they are service state, not build output).

⚠️ `GET` and `PUT` use **different shapes**. `GET` returns a paginated envelope,
newest first — `[{"header":{…},"cursor":…}]` / `[{"route":{…},"cursor":…}]` —
while `PUT` takes a **flat array** of the inner objects. Unwrap before you
re-send, or a "read, append, write" round-trip silently posts the wrong shape.

**Redirects in force** (`{"type":"redirect","source":…,"destination":…,"priority":N}`):

| From | To | Code | Why |
| --- | --- | --- | --- |
| `/pt/blog/checklist-digital-planeamento-sucessorio/` | `/pt/blog/checklist-digital-planejamento-sucessorio/` | 301 | pt-BR slug fix, old URL was indexed (ARY-4813) |

Renaming a live blog slug means updating `src/i18n/blog-slugs.json` + the file +
its `slug:` frontmatter **and** adding a row here with the matching Render route,
or the old URL starts serving a 404 out of Google's index. Add **two** route
rules per rename — the bare path *and* `<path>/*` — or the no-trailing-slash
form misses.

**Headers in force** (`{"path":"/*","name":…,"value":…}`, installed 2026-12-29, ARY-4815):

| Path | Header | Value |
| --- | --- | --- |
| `/*` | `X-Content-Type-Options` | `nosniff` |
| `/*` | `X-Frame-Options` | `DENY` |
| `/*` | `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `/*` | `Permissions-Policy` | `geolocation=(), microphone=(), camera=()` |
| `/*` | `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` |

Header rules apply to **matched, served assets only** — a 404 response carries
none of them (just the host's own `nosniff`). Verify with a cache-buster, since
Cloudflare will otherwise serve a `HIT` with the old header set:

```
curl -sI "https://myvaulto.com/pt/terms/?cb=$RANDOM"
```

## Social posting

The repeatable path: the social sub-agent drafts from the same article, a
human/CEO approves per the CMO's operating system (ARY-402), the approved batch is
packaged as a **publish-manifest**, then it posts. Track outbound social → site via
UTM links (`?utm_source=...`) so the conversion shows up in the KPIs.

**The $0 auto-poster is built** (ARY-654) — see [`social-publisher/`](social-publisher/README.md).
It reads a board-approved publish-manifest and, on the Day-0..5 stagger:

- **Pinterest** → auto-posts via Pinterest API v5 (`node run.mjs --all manifests`,
  scheduled daily by `.github/workflows/social-publish.yml`, $0).
- **LinkedIn / short-form** → flagged `manual-required` with the approved copy
  (Track 1 manual, unchanged) — graceful degradation, no loss.

No paid SaaS aggregator (board directive 2026-07-04). Pinterest goes live once its
secrets are provisioned after the founder-OAuth + CEO checkpoint; until then the
worker safely dry-runs and everything stays manual.

## Claim check: free tier vs paid report

Run `npm run guard:tier` before publishing anything that mentions the AI
overview. It fails the moment copy promises a **paid** advisory deliverable
while calling it **free**.

This exists because a string grep is not enough. ARY-1364 cleared six lines by
grepping `"risk area"`; a seventh survived saying `"recommended actions"`
(ARY-1369), and an eighth said `"the risks that matter"` — same claim, no
matching substring. The script greps the **capability** (every known phrasing of
a paid-only field), scoped to the paragraph, since the word "free" and the
over-claimed noun are usually in different sentences.

What each tier actually ships (source of truth:
`artifacts/api-server/src/lib/advisoryPipeline.ts`):

| | Free `AdvisoryOverview` | Paid `AdvisoryReport` |
|---|---|---|
| Sections | what happens today · likely costs & taxes · gaps in your current protection · what a detailed report would add | + risk areas · recommended actions · key considerations · asset breakdown · risk projection |
| Figures | estimate ranges, line items, cost of inaction, assumptions | as free, plus the above |

So: describe the free tier with **"estimate ranges"**, **"gaps in your
protection"**, **"the cost of leaving things as they are"**, and **"what a
detailed report would add"**. Never with "risk areas", "recommended actions",
"next steps", or "key considerations" — those are the paid report, and naming
them as free is the one claim this site cannot make. Referring to them is fine
when handed to the paid tier explicitly ("the detailed report adds recommended
actions"); the script allows that and only that.

When you add a new phrasing, add it to `PAID_CAPABILITIES` in the script rather
than fixing the one line — the synonym is the bug, not the sentence.

## Cost

$0: Render static site (free static hosting + CI), Cloudflare Web Analytics (free),
Google Search Console (free). The only paid items, if ever wanted, are flagged as
CEO/board asks in ARY-403 — nothing here blocks on them.
