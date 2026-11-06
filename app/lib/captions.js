'use strict';
/**
 * The caption in the bottom-left corner of the slideshow: when a photo was
 * taken, and where.
 *
 * The whole caption is decided here, on the server, and shipped to the display
 * ready to render. The display client is deliberately dumb about it - it is
 * handed a date string, a location string and whether to show them loudly or
 * quietly, and does no reasoning of its own. That is what makes a caption
 * setting take effect on the monitor the instant it is changed: the same state
 * push that carries every other change carries this one too, with no second
 * code path to keep in step.
 */
const q = require('./query');

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
                'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * "August 12, 2026" from a stored 'YYYY-MM-DD HH:MM:SS'.
 *
 * Parsed by hand rather than through Date: these strings are wall-clock time at
 * the place the photo was taken, and handing them to Date would re-interpret
 * them in the Pi's timezone and slide a late-evening photo onto the next day.
 */
function formatDate(stored) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(stored || ''));
  if (!m) return null;
  const month = MONTHS[parseInt(m[2], 10) - 1];
  if (!month) return null;
  return month + ' ' + parseInt(m[3], 10) + ', ' + m[1];
}

/**
 * The caption text for one photo, or null when there is nothing to say.
 *
 * Returning null - rather than an object with two empty strings - is what keeps
 * "no empty box, no placeholder" true at the one place able to decide it.
 */
function textFor(row, s) {
  if (!row || !s.caption_enabled) return null;
  const date = s.caption_show_date ? formatDate(q.effectiveDate(row)) : null;
  // The effective location: the place typed by hand where there is one, and
  // otherwise the place the photo's own coordinates resolve to. A caption is
  // the main reason the library bothers reading GPS at all.
  const location = s.caption_show_location ? q.effectiveLocation(row) : null;
  if (!date && !location) return null;
  return { date, location };
}

/** Whether two captions read identically to someone looking at the screen. */
function sameText(a, b) {
  if (!a || !b) return !a && !b;
  return a.date === b.date && a.location === b.location;
}

/**
 * The caption to display for `row`, given `prevRow` - the photo immediately
 * before it in the current playback order.
 *
 * In shuffled playback consecutive photos have no relationship to each other,
 * so every caption is shown in full; the "on change" modes would otherwise
 * suppress a caption because the photo before it happened to share a day.
 *
 * In sequential playback the caption is a heading over a run of photos from the
 * same day and place, and the modes decide how loudly each repeat is restated.
 *
 * "Changed" is judged on the caption a viewer actually reads, not on the
 * underlying columns. With the date switched off, a new day at the same place
 * is not a change on screen, and re-announcing it would look like a glitch.
 */
function forPlayback(row, prevRow, s, shuffled) {
  const cap = textFor(row, s);
  if (!cap) return null;

  if (shuffled || s.caption_sequential_mode === 'always') {
    return { date: cap.date, location: cap.location, prominent: true };
  }

  // No previous photo means the start of a cycle, which is always a change.
  if (!sameText(cap, textFor(prevRow, s))) {
    return { date: cap.date, location: cap.location, prominent: true };
  }
  if (s.caption_sequential_mode === 'only-change') return null;
  return { date: cap.date, location: cap.location, prominent: false };
}

module.exports = { formatDate, textFor, sameText, forPlayback, MONTHS };
