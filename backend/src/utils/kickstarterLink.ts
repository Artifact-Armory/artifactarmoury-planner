import { ValidationError } from '../middleware/error';

/**
 * Check a Kickstarter link typed by an admin. Empty means "no link yet" (null).
 * It goes straight into a public button, so only real Kickstarter addresses pass.
 * The ?ref= tracking tag is kept: it is how the artist sees which pledges we sent.
 */
export function kickstarterLink(value: unknown): string | null {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ValidationError('Paste the full Kickstarter link, starting with https://');
  }
  const host = url.hostname.toLowerCase();
  const isKickstarter = host === 'kickstarter.com' || host.endsWith('.kickstarter.com') || host === 'kck.st';
  if (url.protocol !== 'https:' || !isKickstarter || url.username || url.password || url.port) {
    throw new ValidationError('The link must be a https://www.kickstarter.com or https://kck.st address');
  }
  if (url.href.length > 500) throw new ValidationError('That link is too long');
  return url.href;
}
