// backend/src/utils/trafficSource.ts
// Works out where a visit came from, for the admin "Where visitors come from" table.
// Order of trust: a tagged link (?utm_source=...), then an ad click id, then the
// site that linked here, then the app the page was opened in. Otherwise "Direct".

export interface VisitInfo {
  /** Host name only (never the full address) of the page that linked here. */
  referrerHost?: string | null;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  /** Name of the ad network's click parameter if the link had one, never its value. */
  clickId?: string | null;
  userAgent?: string | null;
}

export interface TrafficSource {
  /** Shown to the admin and stored in analytics_events.source (30 characters max). */
  source: string;
  paid: boolean;
  campaign: string | null;
}

export const DIRECT = 'Direct or unknown';
const MAX_SOURCE = 30;

// Matched against a referrer host ("old.reddit.com", "com.reddit.frontpage" for the
// Android app) and against utm_source values ("reddit", "ig").
const KNOWN: Array<[RegExp, string]> = [
  [/(^|\.)reddit(\.|$)|^redd\.it$/, 'Reddit'],
  [/(^|\.)instagram(\.|$)|^ig$/, 'Instagram'],
  [/(^|\.)(facebook|messenger|fb)(\.|$)/, 'Facebook'],
  [/(^|\.)tiktok(\.|$)|(^|\.)musically(\.|$)/, 'TikTok'],
  [/(^|\.)(youtube|youtu)(\.|$)/, 'YouTube'],
  [/(^|\.)(discord|discordapp)(\.|$)/, 'Discord'],
  [/(^|\.)(twitter|x)\.com$|^t\.co$|^(twitter|x)$/, 'X (Twitter)'],
  [/(^|\.)(pinterest|pin)(\.|$)/, 'Pinterest'],
  [/(^|\.)threads(\.|$)/, 'Threads'],
  [/^bsky(\.|$)|(^|\.)bluesky$/, 'Bluesky'],
  [/(^|\.)linkedin(\.|$)|^lnkd\.in$/, 'LinkedIn'],
  [/(^|\.)linktr\.ee$|^linktree$/, 'Linktree'],
  // Webmail before search: mail.google.com is email, not Google search.
  [/^e?mail$|^newsletter$|(^|\.)mail\.|(^|\.)(outlook|gmail|webmail|protonmail)(\.|$)|\.gm$/, 'Email'],
  // AI assistants before search: gemini.google.com and copilot.microsoft.com.
  [/(^|\.)(chatgpt|openai|perplexity|claude|gemini|copilot)(\.|$)/, 'AI assistants'],
  [/(^|\.)google(\.|$)|(^|\.)googlequicksearchbox$/, 'Google'],
  [/(^|\.)bing(\.|$)/, 'Bing'],
  [/(^|\.)duckduckgo(\.|$)/, 'DuckDuckGo'],
  [/(^|\.)(yahoo|ecosia|yandex|baidu|startpage|qwant)(\.|$)|(^|\.)search\.brave\.com$/, 'Other search engines'],
];

// Our own addresses, plus payment pages that send buyers back mid-visit.
const NOT_A_SOURCE = /(^|\.)(artifactarmoury\.com|artifactarmoury-planner\.pages\.dev|stripe\.com|paypal\.com)$|^localhost$/;

const CLICK_IDS: Record<string, { source: string; paid: boolean }> = {
  rdt_cid: { source: 'Reddit', paid: true },
  gclid: { source: 'Google', paid: true },
  gbraid: { source: 'Google', paid: true },
  wbraid: { source: 'Google', paid: true },
  msclkid: { source: 'Bing', paid: true },
  ttclid: { source: 'TikTok', paid: true },
  // Facebook and Instagram add fbclid to ordinary posts too, so it doesn't prove an ad.
  fbclid: { source: 'Facebook', paid: false },
};

// Apps that open links in their own browser, often without saying where from.
const IN_APP: Array<[RegExp, string]> = [
  [/Instagram/i, 'Instagram'],
  [/FBAN|FBAV|FB_IAB/, 'Facebook'],
  [/TikTok|musical_ly|BytedanceWebview/i, 'TikTok'],
  [/\bReddit\//i, 'Reddit'],
  [/Pinterest/i, 'Pinterest'],
];

const PAID_MEDIUM = /^(cpc|ppc|cpm|ads?|paid.*|.*[-_ ]paid)$/i;

// Control characters out, one space between words, cut to length.
const clean = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';

function known(value: string): string | null {
  for (const [re, name] of KNOWN) if (re.test(value)) return name;
  return null;
}

export function classifyVisit(v: VisitInfo): TrafficSource {
  const utmSource = clean(v.utmSource, 60).toLowerCase();
  const campaign = clean(v.utmCampaign, 80) || null;
  const click = v.clickId && Object.prototype.hasOwnProperty.call(CLICK_IDS, v.clickId) ? CLICK_IDS[v.clickId] : null;
  const paid = PAID_MEDIUM.test(clean(v.utmMedium, 40)) || click?.paid === true;
  const host = clean(v.referrerHost, 120).toLowerCase().replace(/^www\./, '');
  const outside = host && !NOT_A_SOURCE.test(host) ? host : '';
  const app = IN_APP.find(([re]) => re.test(v.userAgent ?? ''))?.[1];

  const fromHost = outside ? known(outside) : null;
  let source: string;
  if (utmSource) source = known(utmSource) ?? utmSource;
  // fbclid is shared by Facebook and Instagram, so let the referrer or app say which.
  else if (click) source = click.paid ? click.source : fromHost ?? app ?? click.source;
  else if (outside) source = fromHost ?? outside;
  else source = app ?? DIRECT;

  return { source: source.slice(0, MAX_SOURCE), paid, campaign };
}
