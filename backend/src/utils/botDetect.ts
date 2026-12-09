// backend/src/utils/botDetect.ts
// Decides whether a request should count as a human view. Crawlers, link-preview
// fetchers, scripts and our own Cloudflare page function (which fetches a model
// to build its <meta> tags) must not inflate models.view_count or product_view
// analytics. A false negative only means an over-count, so this stays simple.

import type { Request } from 'express';

const BOT_UA =
  /bot\b|bot\/|crawl|spider|slurp|scrap|headless|lighthouse|pagespeed|preview|facebookexternalhit|embedly|whatsapp|skypeuripreview|bitlybot|python|curl|wget|httpclient|okhttp|go-http|axios|node-fetch|undici|^node$|java\/|libwww|ruby|php\/|postman|insomnia|scrapy|phantomjs|puppeteer|playwright|selenium/i;

/** True if the user agent looks like a crawler, preview fetcher or script. */
export function isBotUserAgent(ua: string | undefined | null): boolean {
  if (!ua || !ua.trim()) return true; // real browsers always send one
  return BOT_UA.test(ua);
}

/** True if this request should NOT be counted as a visitor view. */
export function isNonHumanRequest(req: Request): boolean {
  if (req.get('x-aa-page-render')) return true;
  return isBotUserAgent(req.get('user-agent'));
}
