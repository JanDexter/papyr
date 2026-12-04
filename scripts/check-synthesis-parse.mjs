// Guards the synthesis response parser in DashboardView. Models routinely
// wrap JSON in code fences or add a sentence around it, and the parser must
// degrade to showing raw text rather than dropping the result.
// Run: node scripts/check-synthesis-parse.mjs
function parseSynthesis(raw) {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const obj = JSON.parse(candidate.slice(start, end + 1));
      const threads = Array.isArray(obj.threads)
        ? obj.threads.filter(t => t && typeof t === 'object').map(t => ({
            title: String(t.title ?? 'Untitled thread'),
            summary: String(t.summary ?? ''),
          }))
        : [];
      const synthesis = typeof obj.synthesis === 'string' ? obj.synthesis : null;
      if (threads.length || synthesis) return { threads, synthesis };
    } catch { /* fall through */ }
  }
  return { threads: [], synthesis: raw.trim() || null };
}

let fails = 0;
const check = (name, cond) => { if (!cond) fails++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`); };

const clean = parseSynthesis('{"threads":[{"title":"Alignment","summary":"s"}],"synthesis":"overall"}');
check('bare JSON', clean.threads.length === 1 && clean.synthesis === 'overall');

const fenced = parseSynthesis('```json\n{"threads":[{"title":"A","summary":"b"}],"synthesis":"x"}\n```');
check('fenced JSON', fenced.threads[0].title === 'A' && fenced.synthesis === 'x');

const chatty = parseSynthesis('Sure! Here you go:\n{"threads":[],"synthesis":"just prose"}\nHope that helps.');
check('JSON with surrounding prose', chatty.synthesis === 'just prose');

const broken = parseSynthesis('{"threads": [ {"title": unterminated');
check('malformed JSON degrades to raw text', broken.synthesis?.startsWith('{"threads"') && broken.threads.length === 0);

const plain = parseSynthesis('The notes converge on read-alignment performance.');
check('plain prose kept as synthesis', plain.synthesis === 'The notes converge on read-alignment performance.');

const partial = parseSynthesis('{"threads":[{"title":"OnlyTitle"}]}');
check('thread missing summary defaults to empty', partial.threads[0].summary === '');

const empty = parseSynthesis('   ');
check('empty input yields null', empty.synthesis === null && empty.threads.length === 0);

const badThreads = parseSynthesis('{"threads":"not-an-array","synthesis":"ok"}');
check('non-array threads ignored, synthesis kept', badThreads.threads.length === 0 && badThreads.synthesis === 'ok');

console.log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILURE(S)`);
process.exit(fails === 0 ? 0 : 1);
