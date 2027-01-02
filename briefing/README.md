# Daily Briefing

Owner-only newspaper page (`briefing.html`) fed by the sync Worker (`/briefing/*`).
A scheduled job writes one edition a day at 8:00 AM Bahrain time (05:00 UTC).

## Editorial rules (from the owner)
- Section 1: Bahrain, everything from the last 24 hours. GCC/MENA only with a direct Bahrain impact.
- Topics: government and politics, economy and business, security and courts. No weather, traffic, sports or community.
- Each story: a headline that links to its primary source, plus its own paragraph. Neutral tone, facts only, no analysis.
- Arabic sources matter most (Al-Ayam, Al-Wasat, Akhbar Al-Khaleej, BNA Arabic); also BNA English, Gulf Daily News, Daily Tribune, and Reuters/AP for Bahrain angles. Write the edition in English.
- Quiet days give fewer stories. Never pad.
- Before writing, read `GET /briefing/feedback` (thumbs up/down with headlines) and adjust topics and sources.

## Publishing
`PUT https://verdict-cat-sync.saeed-a-alzeera.workers.dev/briefing/YYYY-MM-DD` with `Authorization: Bearer <BRIEFING_PUBLISH_KEY>`:

```json
{
  "note": "optional one-line note",
  "sections": [
    { "id": "bahrain", "title": "Bahrain", "stories": [
      { "id": "short-unique-slug", "headline": "...", "body": "...",
        "url": "https://primary-source", "source": "Outlet name",
        "sources": [ { "name": "Other outlet", "url": "https://..." } ] }
    ] }
  ]
}
```

Re-publishing a date replaces that edition; votes are kept for story ids that stay the same.
New sections (markets, tech, ...) are just more entries in `sections`.

## Setup (once)
`wrangler secret put BRIEFING_PUBLISH_KEY` in `sync-worker/`, using a long random value. It can only publish editions and read feedback; it cannot read editions or touch any other data.
