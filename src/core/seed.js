'use strict';

const { formatIsoLocal } = require('./time');

/**
 * Deterministic Mulberry32 PRNG for reproducible tests and seed datasets.
 *
 * @param {number} seed
 */
function createSeededPrng(seed = 20261128) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates a deterministic 30-entry / 14-day synthetic telemetry dataset
 * (`2026-11-15` through `2026-11-28`, `+05:30` local offset) with:
 * - Intentional empty calendar days (`2026-11-18` and `2026-11-24`) for gap checks
 * - Mid-period `LESSONS.md` change at `2026-11-22T09:00:00+05:30`
 * - Consecutive retry chains within 30 minutes
 * - Vague prompts (< 30 chars)
 * - Mixed `vscode`, `antigravity`, and `null` IDEs
 * - Diagnostic fixes & added error codes (`TS2322`, `TS2304`, `ESLINT_NO_UNUSED`)
 *
 * @param {{ seed?: number, offsetEastMinutes?: number }} [options]
 */
function generateSeedEntries(options = {}) {
  const rng = createSeededPrng(options.seed ?? 20261128);
  const offsetEastMinutes = options.offsetEastMinutes ?? 330;

  // 14 calendar days: 2026-11-15 .. 2026-11-28. Day indices 3 (Nov 18) and 9 (Nov 24) left empty.
  const dayAllocations = [
    2, // Day 0: Nov 15
    3, // Day 1: Nov 16
    2, // Day 2: Nov 17
    0, // Day 3: Nov 18 (GAP)
    3, // Day 4: Nov 19
    2, // Day 5: Nov 20
    2, // Day 6: Nov 21 -> 14 entries before LESSONS.md change
    3, // Day 7: Nov 22 (LESSONS.md introduced)
    3, // Day 8: Nov 23
    0, // Day 9: Nov 24 (GAP)
    3, // Day 10: Nov 25
    2, // Day 11: Nov 26
    3, // Day 12: Nov 27
    2, // Day 13: Nov 28 -> 16 entries after LESSONS.md change (total = 30)
  ];

  const baseDayMs = Date.parse('2026-11-15T00:00:00+05:30');
  const lessonVersion = '2026-11-22T09:00:00+05:30';

  const errorCodesPool = ['TS2322', 'TS2304', 'ESLINT_NO_UNUSED'];
  const filePool = ['src/auth/login.js', 'src/core/lock.js', 'src/api/client.js', 'test/app.test.js'];
  const idePool = ['vscode', 'antigravity', null];
  const entries = [];
  let seq = 1;

  for (let dayIdx = 0; dayIdx < dayAllocations.length; dayIdx += 1) {
    const count = dayAllocations[dayIdx];
    const isAfterLesson = dayIdx >= 7;

    for (let slot = 0; slot < count; slot += 1) {
      const entryId = `seed-${String(seq).padStart(2, '0')}`;
      // Monotonic hours across slots within each day so sequence order matches chronological order
      let hour = 9 + slot * 4 + (dayIdx % 2);
      let minute = Math.floor(rng() * 40);

      // Inject deliberate consecutive retry chain on Day 1 (entries 4 & 5) and Day 8 (entries 19 & 20)
      const isRetrySeed =
        (dayIdx === 1 && slot === 2) ||
        (dayIdx === 8 && slot === 1);
      if (isRetrySeed && entries.length > 0) {
        const prevDate = new Date(Date.parse(entries[entries.length - 1].timestamp));
        const retryMs = prevDate.getTime() + 12 * 60_000;
        const prevEntry = entries[entries.length - 1];

        const rating = isAfterLesson ? 'partly' : 'failed';
        entries.push({
          schema_version: 1,
          entry_id: entryId,
          event_type: 'session_end',
          timestamp: formatIsoLocal(retryMs, offsetEastMinutes),
          event_timestamp: formatIsoLocal(retryMs, offsetEastMinutes),
          duration_sec: 180,
          session_id: `sess-${entryId}`,
          retry_chain_id: null,
          ide: prevEntry.ide,
          model: prevEntry.ide ? 'deterministic-model' : null,
          workspace_name: 'vibelog-demo',
          active_file: prevEntry.active_file,
          language: 'javascript',
          capture_source: 'session',
          git: {
            branch: 'main',
            head_before: '1111111',
            head_after: '1111112',
            dirty_baseline: false,
            untracked_before: [],
            untracked_after: [],
            files_touched: [prevEntry.active_file],
            lines_added: 12,
            lines_removed: 4,
          },
          diagnostics: {
            before: [],
            after: [{ relativePath: prevEntry.active_file, code: 'TS2322', severity: 'error', message: 'Type mismatch' }],
            errors_fixed: 0,
            errors_added: 1,
            error_codes_added: ['TS2322'],
          },
          prompt: prevEntry.prompt,
          output: 'Retried patch with tighter type annotations',
          prompt_chars: prevEntry.prompt.length,
          output_chars: 42,
          rating,
          score: null,
          score_breakdown: null,
          flags: { vague: false, retry: false },
          tags: ['retry-chain', 'typing'],
          lesson_version: isAfterLesson ? lessonVersion : null,
          screenshot_paths: [],
        });
        seq += 1;
        continue;
      }

      const instantMs = baseDayMs + dayIdx * 86_400_000 + hour * 3_600_000 + minute * 60_000;
      const ts = formatIsoLocal(instantMs, offsetEastMinutes);
      const ide = idePool[(seq - 1) % idePool.length];
      const activeFile = filePool[(seq - 1) % filePool.length];

      // Make some vague prompts (< 30 chars) mostly before LESSONS.md
      const isVague = !isAfterLesson && slot === 0 && dayIdx % 2 === 0;
      const prompt = isVague
        ? 'fix bug now'
        : `Implement deterministic handler for ${activeFile} case #${seq} with validation and tests`;

      const rating = isAfterLesson
        ? seq % 5 === 0
          ? 'partly'
          : 'worked'
        : seq % 3 === 0
          ? 'failed'
          : 'partly';

      const errorsFixed = isAfterLesson ? (seq % 4) + 1 : seq % 2;
      const errorsAdded = isAfterLesson ? (seq % 4 === 0 ? 1 : 0) : (seq % 3) + 1;
      const addedCodes = [];
      for (let c = 0; c < errorsAdded; c += 1) {
        addedCodes.push(errorCodesPool[(seq + c) % errorCodesPool.length]);
      }

      entries.push({
        schema_version: 1,
        entry_id: entryId,
        event_type: 'session_end',
        timestamp: ts,
        event_timestamp: ts,
        duration_sec: 120 + Math.floor(rng() * 480),
        session_id: `sess-${entryId}`,
        retry_chain_id: null,
        ide,
        model: ide ? 'deterministic-model' : null,
        workspace_name: 'vibelog-demo',
        active_file: activeFile,
        language: 'javascript',
        capture_source: 'session',
        git: {
          branch: 'main',
          head_before: `head-${seq - 1}`,
          head_after: `head-${seq}`,
          dirty_baseline: false,
          untracked_before: [],
          untracked_after: [],
          files_touched: [activeFile],
          lines_added: 10 + (seq % 20),
          lines_removed: 2 + (seq % 5),
        },
        diagnostics: {
          before: [],
          after: addedCodes.map((code, idx) => ({
            relativePath: activeFile,
            code,
            severity: 'error',
            message: `Error ${code} #${idx + 1}`,
          })),
          errors_fixed: errorsFixed,
          errors_added: errorsAdded,
          error_codes_added: Array.from(new Set(addedCodes)).sort(),
        },
        prompt,
        output: `Completed session ${seq} on ${activeFile}`,
        prompt_chars: prompt.length,
        output_chars: 36,
        rating,
        score: null,
        score_breakdown: null,
        flags: { vague: false, retry: false },
        tags: isVague ? ['vague-task'] : ['feature'],
        lesson_version: isAfterLesson ? lessonVersion : null,
        screenshot_paths: [],
      });
      seq += 1;
    }
  }

  return entries;
}

module.exports = {
  createSeededPrng,
  generateSeedEntries,
};
