'use strict';
// Token counting of Claude Code transcripts, shared by bin/tdd-flow and skills/review-run/scripts/transcript.cjs.
// The usage fields are read from the transcript as Claude Code writes it today; they are not a documented contract.

/** Adds one transcript line to `byId`: a streamed response repeats its usage on every line, so each message id counts once (its last line). */
function addUsageLine(byId, line) {
  if (!line.includes('"usage"')) return;
  let j;
  try { j = JSON.parse(line); } catch { return; }
  const m = j.message;
  if (!m || !m.usage || j.type !== 'assistant') return;
  byId.set(m.id || `line-${byId.size}`, { at: Date.parse(j.timestamp) || 0, u: m.usage });
}

/** Totals of the collected messages; `coldRequests` counts requests after a pause longer than `coldGapMs`. */
function sumUsage(byId, coldGapMs = Infinity) {
  const t = { requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, coldRequests: 0 };
  let last = 0;
  for (const { at, u } of [...byId.values()].sort((a, b) => a.at - b.at)) {
    t.requests++;
    t.input += u.input_tokens || 0;
    t.cacheRead += u.cache_read_input_tokens || 0;
    t.cacheWrite += u.cache_creation_input_tokens || 0;
    t.output += u.output_tokens || 0;
    if (last && at && at - last > coldGapMs) t.coldRequests++;
    if (at) last = at;
  }
  return t;
}

module.exports = { addUsageLine, sumUsage };
