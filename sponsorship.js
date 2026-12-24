export const SPONSORSHIP_LINKS = Object.freeze({
  repositoryUrl: 'https://github.com/Spartina-Technology/agent-continue',
  releasesUrl: 'https://github.com/Spartina-Technology/agent-continue/releases/latest',
  issuesUrl: 'https://github.com/Spartina-Technology/agent-continue/issues/new/choose',
  organizationUrl: 'https://github.com/Spartina-Technology',
  officialShopUrl: 'https://studio.spartina.tech',
  buyMeACoffeeUrl: null,
  paypalDonateUrl: null,
  githubSponsorsUrl: null,
});

const DONATION_FIELDS = Object.freeze([
  Object.freeze({ field: 'buyMeACoffeeUrl', id: 'buy-me-a-coffee', labelKey: 'donateBmc', label: 'Buy Me a Coffee' }),
  Object.freeze({ field: 'paypalDonateUrl', id: 'paypal-donate', labelKey: 'donatePaypal', label: 'PayPal' }),
  Object.freeze({ field: 'githubSponsorsUrl', id: 'github-sponsors', labelKey: 'donateGithubSponsors', label: 'GitHub Sponsors' }),
]);

function isSafeHttpsUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || /\s/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function getActiveDonationLinks(links = SPONSORSHIP_LINKS) {
  if (!links || typeof links !== 'object') return [];
  const active = [];
  for (const spec of DONATION_FIELDS) {
    const url = links[spec.field];
    if (isSafeHttpsUrl(url)) {
      active.push(Object.freeze({
        id: spec.id,
        labelKey: spec.labelKey,
        label: spec.label,
        url,
      }));
    }
  }
  return active;
}
