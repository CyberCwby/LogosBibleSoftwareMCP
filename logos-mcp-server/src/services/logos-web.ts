import { toLogosUrlRef } from "./reference-parser.js";

// Links into the Logos web app (app.logos.com) and ref.ly, used when the
// desktop app is not running (LOGOS_MODE=auto) or never (LOGOS_MODE=web).
// Unlike the desktop links in logos-urls.ts, these are not confirmed through
// Logos's history: the browser opens them and nothing reports back.
//
// Checked by hand in a signed-in browser, 2026-12-05:
// - ref.ly/<passage> opens the passage (on biblia.com).
// - app.logos.com/books/LLS%3A<ID> opens a resource, for word IDs (NAC35) and
//   numeric ones (29.63.4) alike. ref.ly/logosres/<id> fails for numeric IDs
//   ("couldn't find that resource"), so it is not used.
// - .../references/page.<label> opens the resource at that printed page.
// - .../references/bible.<ref> does NOT position a resource: it opens wherever
//   the book was last left. So a resource is opened without the passage, with
//   a note saying where to go.
// - /guides?... drops every parameter and shows the guide list: guides and the
//   word study cannot be deep-linked, so those open the list with a note.
// - /factbook?q= redirects to an empty dashboard; search?q=...&kind=factbook
//   lists Factbook results and is used instead.
// - /search?q= runs the search.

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

const LIBRARY_NOTE = "The web app shows a resource only if it is in your Logos library and readable on the web.";

/** "LLS:29.63.4" / "29.63.4" / "nac35" -> "LLS:29.63.4" / "LLS:NAC35", as the web app writes it. */
function webResourceId(resourceId: string): string {
  return `LLS:${resourceId.replace(/^LLS:/i, "").toUpperCase()}`;
}

/**
 * @param resourceId - Resource ID, e.g. "LLS:29.48.20".
 * @param options.reference - Bible reference: the web app cannot open a
 *   resource there, so the note tells the user to go to it.
 * @param options.page - Printed page label, e.g. "81" or "xiv".
 * @throws When the reference cannot be parsed.
 */
export function webResourceTarget(resourceId: string, options: { reference?: string; page?: string } = {}): WebTarget {
  const base = `${WEB_APP_BASE}/books/${encodeURIComponent(webResourceId(resourceId))}`;
  if (options.page) {
    return { url: `${base}/references/page.${encodeURIComponent(options.page)}`, note: LIBRARY_NOTE };
  }
  if (options.reference) {
    toLogosUrlRef(options.reference); // validate
    return {
      url: base,
      note: `The web app cannot open a resource at a passage, so it opens where the book was last left: go to ${options.reference} in it. ${LIBRARY_NOTE}`,
    };
  }
  return { url: base, note: LIBRARY_NOTE };
}

export function webWordStudyTarget(word: string): WebTarget {
  return {
    url: `${WEB_APP_BASE}/guides`,
    note: `The web app cannot open a word study directly: choose "Bible Word Study" in the guide list and enter "${word}".`,
  };
}

export function webFactbookTarget(topic: string): WebTarget {
  return {
    url: `${WEB_APP_BASE}/search?q=${encodeURIComponent(topic)}&kind=factbook`,
    note: `This opens Factbook search results for "${topic}"; choose the entry.`,
  };
}

/**
 * @param guideTitle - Guide title, e.g. "Passage Guide".
 * @param reference - Bible reference the guide opens on.
 * @throws When the reference cannot be parsed.
 */
export function webGuideTarget(guideTitle: string, reference: string): WebTarget {
  toLogosUrlRef(reference); // validate: a topic has no web equivalent
  return {
    url: `${WEB_APP_BASE}/guides`,
    note: `The web app cannot open a guide directly: choose "${guideTitle}" in the guide list and enter ${reference}.`,
  };
}

export function webSearchTarget(query: string): WebTarget {
  return { url: `${WEB_APP_BASE}/search?q=${encodeURIComponent(query)}` };
}
