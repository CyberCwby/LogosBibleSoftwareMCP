import { toLogosUrlRef } from "./reference-parser.js";

// Links into the Logos web app (app.logos.com) and ref.ly, used when the
// desktop app is not running (LOGOS_MODE=auto) or never (LOGOS_MODE=web).
// Unlike the desktop links in logos-urls.ts, these are not confirmed through
// Logos's history: the browser opens them and nothing reports back.
//
// Checked in a signed-in browser on 2026-12-05:
// - ref.ly resource links open the book at the reference in the web app
//   (they redirect to app.logos.com/books/LLS%3A…/references/bible.…).
// - ref.ly passage links open the passage on biblia.com, not the web app.
// - app.logos.com/search?q= works, and kind=factbook opens its Factbook tab;
//   app.logos.com/factbook?q= only lands on the Dashboard.
// - app.logos.com/guides ignores guide and passage/word parameters and shows
//   the Guided study list, so guide and word-study links open that list and
//   the note says what to choose there.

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
  return {
    url: `https://ref.ly/${toLogosUrlRef(reference)}`,
    note: "This opens the passage on biblia.com (Logos's public Bible site), not in the Logos web app.",
  };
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
    url: `${WEB_APP_BASE}/guides`,
    note: `The web app cannot open a word study from a link: this opens Guided study. Choose "Bible Word Study" there and enter "${word}".`,
  };
}

export function webFactbookTarget(topic: string): WebTarget {
  return {
    url: `${WEB_APP_BASE}/search?q=${encodeURIComponent(topic)}&kind=factbook`,
    note: `This opens the web app's Factbook search for "${topic}"; choose the entry from the results.`,
  };
}

/**
 * @param guideTitle - Guide title, e.g. "Passage Guide".
 * @param reference - Bible reference the guide opens on.
 * @throws When the reference cannot be parsed.
 */
export function webGuideTarget(guideTitle: string, reference: string): WebTarget {
  toLogosUrlRef(reference); // still validate the reference: a bad one is the caller's error either way
  return {
    url: `${WEB_APP_BASE}/guides`,
    note: `The web app cannot open a guide from a link: this opens Guided study. Choose "${guideTitle}" there and enter ${reference}.`,
  };
}

export function webSearchTarget(query: string): WebTarget {
  return { url: `${WEB_APP_BASE}/search?q=${encodeURIComponent(query)}` };
}
