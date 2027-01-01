#!/usr/bin/env node
// Regenerate scripts/claims/banned-claims.json from the ARY-23 §0 proof table
// (ARY-1340). The proof table is the single source of truth for what we may
// claim; this script is the only sanctioned way to produce the guard's rule set.
//
//   npm run claims:sync     # regenerate and write banned-claims.json
//   npm run claims:verify   # --check: assert committed == generated, write nothing
//
// Requires PAPERCLIP_API_URL + PAPERCLIP_API_KEY (present inside any Paperclip
// agent run). It reads the `positioning-deck` document on ARY-23 and expects:
//
//   1. the §0 capability table, and
//   2. a fenced ```claims-guard block directly beneath it holding the
//      machine-readable patterns for each retired row.
//
// ⚠️ ENCODING TRAP when you edit that block (ARY-4245). Write a regex newline
// as \u000a, NOT as \n. The document store decodes the two-character
// \n escape into a raw newline, which makes the block unparseable and drops
// this script at the JSON.parse below with:
//     SyntaxError: Bad control character in string literal in JSON
// Every [^.<newline>] character class in the patterns is affected, so the
// failure is immediate and total rather than subtle. \u000a survives the
// round trip and is what the block already uses.
//
// The two are cross-checked: every retired row in the table must be covered by
// either a `rules` entry (enforced by regex) or a `notPatterned` entry (an
// explicit, reasoned decision not to). If a row is retired and neither exists,
// this script fails. That is the anti-drift property — you cannot retire a claim
// in the table and silently forget to guard it.

import { writeFileSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ISSUE_ID = '6011fd4e-1802-4d4e-b9cb-e114abed6aab' // ARY-23
const DOC_KEY = 'positioning-deck'
const OUT = join(dirname(fileURLToPath(import.meta.url)), 'banned-claims.json')

// --check (npm run claims:verify) is the verify-only mode added by ARY-4847. It
// generates the rule set in memory and compares it to the committed
// banned-claims.json WITHOUT writing, so a hand-edit of the generated file is
// caught at review time instead of surfacing two months later as a confusing
// unrelated revert inside someone else's provenance commit (`1c24644`, ARY-4810,
// repaired by ARY-4843/ARY-4844 — a `controls.mustStayGreen` fixture edited to
// match new site copy rather than regenerated from the deck).
//
// WHERE IT RUNS: agent/local runs only. It is deliberately NOT in `prebuild`, so
// it does not gate GitHub Actions or Render — see the exit-code note below and
// scripts/claims/README.md#committed-vs-generated for why.
//
// Exit codes in --check mode:
//   0 — committed == generated (provenance fields excluded)
//   1 — drift: the committed file is not what the generator would produce
//   3 — the deck could not be read (no credentials / HTTP error); nothing was
//       verified. Callers that embed this check MUST treat 3 as "not run",
//       never as a pass.
const CHECK = process.argv.includes('--check')
const EXIT_NO_DECK = 3

// --emit-block prints the ```claims-guard block for the CURRENT rule set, ready to
// paste into ARY-23 §0. Used to bootstrap the block the first time (and to repair it
// if it is ever lost); after that ARY-23 is the source and this script reads from it.
if (process.argv.includes('--emit-block')) {
  const current = JSON.parse(readFileSync(OUT, 'utf8'))
  const block = { rules: current.rules, notPatterned: current.notPatterned }
  console.log(
    'Paste into ARY-23 `positioning-deck`, immediately after the "The 13 advisory\n' +
      'channels (use real names — do not invent):" line at the end of §0.\n',
  )
  console.log('```claims-guard')
  console.log(JSON.stringify(block, null, 2))
  console.log('```')
  process.exit(0)
}

// CLAIMS_DECK_FILE lets you dry-run a §0 edit against a local copy of the deck
// before committing it to ARY-23. The API path is the real one.
let body, revisionId
if (process.env.CLAIMS_DECK_FILE) {
  body = readFileSync(process.env.CLAIMS_DECK_FILE, 'utf8')
  revisionId = `local:${process.env.CLAIMS_DECK_FILE}`
  console.log(`(dry run against ${process.env.CLAIMS_DECK_FILE})`)
} else {
  const apiUrl = process.env.PAPERCLIP_API_URL
  const apiKey = process.env.PAPERCLIP_API_KEY
  if (!apiUrl || !apiKey) {
    console.error('✖ PAPERCLIP_API_URL and PAPERCLIP_API_KEY must be set to reach ARY-23.')
    process.exit(CHECK ? EXIT_NO_DECK : 1)
  }
  const res = await fetch(`${apiUrl}/api/issues/${ISSUE_ID}/documents/${DOC_KEY}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  })
  if (!res.ok) {
    console.error(`✖ could not fetch ARY-23 ${DOC_KEY}: HTTP ${res.status}`)
    process.exit(CHECK ? EXIT_NO_DECK : 1)
  }
  const doc = await res.json()
  body = doc.body ?? doc.document?.body
  revisionId = doc.latestRevisionId ?? doc.revisionId ?? doc.document?.latestRevisionId ?? null
}
if (!body) {
  console.error('✖ ARY-23 positioning-deck came back empty — refusing to generate from nothing.')
  process.exit(CHECK ? EXIT_NO_DECK : 1)
}

// --- 1. the §0 table: which rows are retired? -------------------------------

const section0 = body.match(/\n##\s*0\.[\s\S]*?(?=\n##\s*\d)/)?.[0]
if (!section0) {
  console.error('✖ could not find §0 ("## 0. …") in the deck — the document structure has changed.')
  process.exit(1)
}
// Columns are located by header name, not position: the table gained a "Legacy #"
// column when claims were given immutable C-NNN ids (ARY-1338), and a positional
// parser would have silently read the wrong cells.
const tableLines = section0.split('\n').filter((l) => l.trim().startsWith('|'))
const cellsOf = (line) => line.split('|').slice(1, -1).map((c) => c.trim())

const headerLine = tableLines.find((l) => /\bShipped\?/i.test(l))
if (!headerLine) {
  console.error('✖ no "Shipped?" header found in the §0 table — the table format has changed.')
  process.exit(1)
}
const header = cellsOf(headerLine).map((h) => h.replace(/\*/g, '').toLowerCase())
const idCol = header.findIndex((h) => h === 'id')
const claimCol = header.findIndex((h) => h.includes('copy claim'))
const shippedCol = header.findIndex((h) => h.includes('shipped'))
if (idCol < 0 || claimCol < 0 || shippedCol < 0) {
  console.error(`✖ §0 table is missing an ID / Copy claim / Shipped? column — got: ${header.join(' | ')}`)
  process.exit(1)
}

const tableRows = []
for (const line of tableLines.slice(tableLines.indexOf(headerLine) + 1)) {
  const cells = cellsOf(line)
  if (cells.length <= shippedCol) continue
  const id = cells[idCol].replace(/\*/g, '').trim()
  if (!/^C-\d+$/.test(id)) continue // separator rows, and any non-claim row
  const claim = cells[claimCol]
  const shipped = cells[shippedCol]
  // A claim is "retired" if it is ❌, ⚠️, struck through, or had to be reworded or
  // corrected — each means some previously-approved wording must never ship again.
  const retired =
    shipped.includes('❌') ||
    shipped.includes('⚠️') ||
    /reworded|corrected|retired/i.test(shipped) ||
    /~~/.test(claim)
  if (retired) tableRows.push({ claim: id, text: claim, shipped })
}

if (!tableRows.length) {
  console.error('✖ parsed 0 retired claims from the §0 table — the table format has changed.')
  process.exit(1)
}

// --- 2. the claims-guard block: the patterns for those rows -----------------

const block = body.match(/```claims-guard\n([\s\S]*?)```/)
if (!block) {
  console.error('✖ ARY-23 §0 has no ```claims-guard block. The guard cannot be generated without it.')
  process.exit(1)
}
const guard = JSON.parse(block[1])

// --- 3. cross-check: no retired row may go unaccounted for ------------------

const covered = new Set([
  ...guard.rules.flatMap((r) => (Array.isArray(r.claims) ? r.claims : [r.claim])),
  ...guard.notPatterned.map((n) => n.claim),
])

const uncovered = tableRows.filter((r) => !covered.has(r.claim))
if (uncovered.length) {
  console.error('\n✖ these §0 claims are retired but the claims-guard block does not account for them:\n')
  for (const r of uncovered) console.error(`   ${r.claim} — ${r.text.slice(0, 90)}`)
  console.error(
    '\n  Add a `rules` entry (a regex the build will enforce) or a `notPatterned`\n' +
      '  entry (an explicit reason a regex cannot express it) to the claims-guard\n' +
      '  block in ARY-23 §0, then re-run this script.\n',
  )
  process.exit(1)
}

for (const rule of guard.rules) {
  for (const p of rule.patterns) {
    try {
      new RegExp(p, 'gi')
    } catch (err) {
      console.error(`✖ rule "${rule.id}" has an invalid pattern ${JSON.stringify(p)}: ${err.message}`)
      process.exit(1)
    }
  }
}

// --- 4. refuse to silently discard reasoning prose --------------------------

// The block in ARY-23 outranks this file — but only for *rules*. Nothing stops
// someone editing `guidance` here by hand and losing it on the next sync: that
// is exactly what happened to the ARY-1533 ruling (ARY-4240), a false positive
// we had investigated and cleared three times, which survived only in this
// generated artifact. A regeneration that shortens explanatory prose is far
// more likely to be that accident than a deliberate edit, so it stops here and
// asks. Patterns are unaffected — only the prose fields listed below.
//
// `controlsProvenance` joined the list in ARY-4438. ARY-4245 added it as a
// per-rule prose field and it is now on 12 of the 14 rules, carrying the longest
// reasoning text in the file (240–1789 chars) — exactly the kind of record this
// guard exists to protect, and it was unguarded for that whole time. The two
// rules without it (`visibility-absolute`, `no-internal-tooling`) are safe
// either way: the `?? ''` below makes an absent field compare '' to '', which is
// not a loss. All 12 values are plain strings, so the `b.length < a.length`
// comparison needs no type handling.
//
// --check skips this guard on purpose. It is a "are you sure you want to WRITE
// this?" prompt, and there is nothing to lose when nothing is written. Leaving it
// on would also split --check's report in two: prose shrinkage would exit here
// with a different message before the committed-vs-generated diff below ever ran,
// hiding any other drift in the same file. In --check mode a shortened prose field
// is simply one more path in that diff.
const PROSE_FIELDS = ['label', 'guidance', 'instead', 'controlsProvenance']
if (!CHECK && !process.argv.includes('--allow-prose-loss')) {
  let previous = null
  try {
    previous = JSON.parse(readFileSync(OUT, 'utf8'))
  } catch {
    previous = null // first run, or the file was deleted on purpose
  }
  const losses = []
  if (previous) {
    const before = new Map(previous.rules.map((r) => [r.id, r]))
    for (const rule of guard.rules) {
      const old = before.get(rule.id)
      if (!old) continue
      for (const field of PROSE_FIELDS) {
        const a = old[field] ?? ''
        const b = rule[field] ?? ''
        if (a !== b && b.length < a.length) losses.push({ id: rule.id, field, a, b })
      }
    }
  }
  if (losses.length) {
    console.error('\n✖ this sync would DISCARD reasoning prose that only exists in banned-claims.json:\n')
    for (const l of losses) {
      console.error(`   ${l.id}.${l.field} — ${l.a.length} chars → ${l.b.length} (-${l.a.length - l.b.length})`)
      const lost = l.a.startsWith(l.b) ? l.a.slice(l.b.length).trim() : `was: ${l.a}`
      console.error(`     lost: ${lost.slice(0, 400)}${lost.length > 400 ? '…' : ''}\n`)
    }
    console.error(
      '  That text is the record of a decision someone will otherwise have to make\n' +
        '  again. Copy it into the ```claims-guard block in ARY-23 §0.1 (the source)\n' +
        '  and re-run, or pass --allow-prose-loss if the removal is deliberate.\n',
    )
    process.exit(1)
  }
}

// --- 5. write (or, with --check, verify) the generated rule set -------------

const out = {
  $comment:
    'GENERATED FILE — do not edit by hand. Produced by scripts/claims/sync-proof-table.mjs ' +
    'from the ARY-23 §0 proof table (the single source of truth for product claims). ' +
    'To retire a claim: update the §0 row and its claims-guard entry in ARY-23, then run `npm run claims:sync`.',
  source: 'ARY-23 #document-positioning-deck §0',
  sourceRevisionId: revisionId,
  generatedAt: new Date().toISOString(),
  retiredClaimsInTable: tableRows.map((r) => r.claim),
  rules: guard.rules,
  notPatterned: guard.notPatterned,
}

const serialise = (o) => JSON.stringify(o, null, 2) + '\n'

if (CHECK) {
  // Provenance only. These two legitimately move every time the deck is edited,
  // even when the rule set is byte-identical, so comparing them would make the
  // check fire on every unrelated §1+ deck edit and be turned off within a week.
  // Everything else in the file — including `$comment`, `source` and
  // `retiredClaimsInTable` — is generator output and IS compared.
  const PROVENANCE_FIELDS = ['sourceRevisionId', 'generatedAt']

  let committedText
  try {
    committedText = readFileSync(OUT, 'utf8')
  } catch (err) {
    console.error(`\n✖ cannot read the committed ${OUT}: ${err.message}`)
    console.error('  Nothing to verify against. Run `npm run claims:sync` to create it.\n')
    process.exit(1)
  }
  let committed
  try {
    committed = JSON.parse(committedText)
  } catch (err) {
    console.error(`\n✖ the committed banned-claims.json is not valid JSON: ${err.message}\n`)
    process.exit(1)
  }

  // Adopt the committed provenance values so they compare equal. A field MISSING
  // from the committed file is left as generated, and therefore reported — an
  // absent `sourceRevisionId` means the file did not come from this generator.
  const expected = { ...out }
  for (const f of PROVENANCE_FIELDS) {
    if (f in committed) expected[f] = committed[f]
  }
  const expectedText = serialise(expected)

  if (expectedText === committedText) {
    console.log(
      `\n✓ banned-claims.json matches the generator — ${guard.rules.length} rules, ` +
        `${guard.notPatterned.length} not patterned, ${tableRows.length} retired §0 claims.` +
        `\n  Compared against deck revision ${revisionId}` +
        ` (committed provenance: ${committed.sourceRevisionId ?? 'none'}).` +
        `\n  ${PROVENANCE_FIELDS.join(' + ')} excluded from the comparison.\n`,
    )
    process.exit(0)
  }

  // Report WHERE it drifted, by path, rather than dumping two 1500-line files.
  const diffs = []
  const describe = (v) =>
    v === undefined
      ? '(absent)'
      : typeof v === 'string'
        ? JSON.stringify(v.length > 160 ? `${v.slice(0, 160)}…` : v)
        : Array.isArray(v)
          ? `(array of ${v.length})`
          : v !== null && typeof v === 'object'
            ? `(object with ${Object.keys(v).length} keys)`
            : JSON.stringify(v)

  const walk = (a, b, path) => {
    if (diffs.length >= 40) return
    if (a === b) return
    const aObj = a !== null && typeof a === 'object'
    const bObj = b !== null && typeof b === 'object'
    if (!aObj || !bObj || Array.isArray(a) !== Array.isArray(b)) {
      if (JSON.stringify(a) !== JSON.stringify(b)) diffs.push({ path, a, b })
      return
    }
    if (Array.isArray(a)) {
      for (let i = 0; i < Math.max(a.length, b.length); i++) walk(a[i], b[i], `${path}[${i}]`)
      return
    }
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      walk(a[k], b[k], path ? `${path}.${k}` : k)
    }
  }
  // `a` = what is committed, `b` = what the generator produces from the deck.
  walk(committed, expected, '')

  // `rules[8]` is not a useful thing to hand a reviewer. Name the entry, taking it
  // from whichever side has one — an entry added to or removed from the deck is
  // absent on the other. `rules` key off `id`, `notPatterned` only has `claim`.
  const label = (path) =>
    path.replace(/^(rules|notPatterned)\[(\d+)\]/, (m, coll, i) => {
      const entry = expected[coll]?.[i] ?? committed[coll]?.[i]
      const name = entry?.id ?? entry?.claim
      return name ? `${m} "${name}"` : m
    })

  console.error('\n✖ banned-claims.json is NOT what the generator produces from ARY-23.\n')
  console.error(`  committed file : ${OUT}`)
  console.error(`  deck revision  : ${revisionId}\n`)
  if (diffs.length) {
    for (const d of diffs.slice(0, 40)) {
      console.error(`   ${d.path ? label(d.path) : '(root)'}`)
      console.error(`     committed : ${describe(d.a)}`)
      console.error(`     generated : ${describe(d.b)}\n`)
    }
    if (diffs.length >= 40) console.error('   … 40+ differing paths; stopping here.\n')
  } else {
    // Deep-equal but not byte-equal: key order or formatting, which `claims:sync`
    // would still rewrite. Worth reporting — it means the file was produced by
    // something other than this generator.
    console.error(
      '   The values are all equal but the serialisation is not: key order or\n' +
        '   formatting differs, so the file was not written by this generator.\n',
    )
  }
  console.error(
    '  banned-claims.json is GENERATED. A difference here means it was hand-edited,\n' +
      '  or the ARY-23 §0.1 claims-guard block moved and the file was never regenerated.\n' +
      '  Fix it at the SOURCE — edit the claims-guard block in ARY-23 §0.1, then run\n' +
      '  `npm run claims:sync` and commit the result. Do not edit the JSON to match.\n',
  )
  process.exit(1)
}

writeFileSync(OUT, serialise(out))
console.log(
  `✓ banned-claims.json regenerated — ${guard.rules.length} enforced rules, ` +
    `${guard.notPatterned.length} claims deliberately not patterned, ` +
    `${tableRows.length} retired §0 claims all accounted for.`,
)
