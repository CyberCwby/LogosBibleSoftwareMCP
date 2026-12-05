import { toLogosUrlRef } from "./reference-parser.js";

// Links into the Logos web app (app.logos.com) and ref.ly, used when the
// desktop app is not running (LOGOS_MODE=auto) or never (LOGOS_MODE=web).
// Unlike the desktop links in logos-urls.ts, these are not confirmed through
// Logos's history: the browser opens them and nothing reports back. ref.ly
// passage and resource links are Logos's public short links; the web app's
// guide, Factbook and word-study pages may not deep-link, so those carry a
// note telling the user what to do if the page opens without the target.

const WEB_APP_BASE = "https://app.logos.com";

/** A web-app link plus an optional caveat to pass on to the user. */
export interface WebTarget {
  url: string;
  note?: string;
}

/**
 * @param reference - Bible reference, e.g. "John 5:1".
 * @throws When the reference cannot be parsed.
 */
export function webPassageTarget(reference: string): WebTarget {
  return { url: `https://ref.ly/${toLogosUrlRef(reference)}` };
}

/**
 * @param resourceId - Resource ID, e.g. "LLS:29.48.20".
 * @param reference - Optional Bible reference to open it at.
 * @throws When the reference cannot be parsed.
 */
export function webResourceTarget(resourceId: string, reference?: string): WebTarget {
  // ref.ly resource links use the ID without the "LLS:" prefix, lowercased.
  const webId = encodeURIComponent(resourceId.replace(/^LLS:/i, "").toLowerCase());
  const ref = reference ? `;ref=bible.${toLogosUrlRef(reference)}` : "";
  return {
    url: `https://ref.ly/logosres/${webId}${ref}`,
    note: "The web app shows a resource only if it is in your Logos library and readable on the web.",
  };
}

export function webWordStudyTarget(word: string): WebTarget {
  return {
    url: `${WEB_APP_BASE}/guides?t=${encodeURIComponent("Bible Word Study")}&word=${encodeURIComponent(word)}`,
    note: `If the page did not open the word study, choose "Bible Word Study" in Guides and enter "${word}".`,
  };
}

export function webFactbookTarget(topic: string): WebTarget {
  return {
    url: `${WEB_APP_BASE}/factbook?q=${encodeURIComponent(topic)}`,
    note: `If the page did not open the entry, search Factbook for "${topic}".`,
  };
}

/**
 * @param guideTitle - Guide title, e.g. "Passage Guide".
 * @param reference - Bible reference the guide opens on.
 * @throws When the reference cannot be parsed.
 */
export function webGuideTarget(guideTitle: string, reference: string): WebTarget {
  return {
    url: `${WEB_APP_BASE}/guides?t=${encodeURIComponent(guideTitle)}&ref=bible.${toLogosUrlRef(reference)}`,
    note: `If the page did not open the guide, choose "${guideTitle}" in Guides and enter ${reference}.`,
  };
}

export function webSearchTarget(query: string): WebTarget {
  return { url: `${WEB_APP_BASE}/search?q=${encodeURIComponent(query)}` };
}
