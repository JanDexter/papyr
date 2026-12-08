export interface SynthesisThread {
  title: string;
  summary: string;
}

/** The model is asked for bare JSON but, like most models, sometimes wraps
 * it in a fence or adds a sentence. Pull out the first balanced object
 * rather than trusting the whole response to parse; if nothing usable comes
 * back the raw text is still shown instead of being discarded. */
export function parseSynthesis(raw: string): { threads: SynthesisThread[]; synthesis: string | null } {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const obj = JSON.parse(candidate.slice(start, end + 1));
      const threads: SynthesisThread[] = Array.isArray(obj.threads)
        ? obj.threads
            .filter((t: unknown) => t && typeof t === 'object')
            .map((t: Record<string, unknown>) => ({
              title: String(t.title ?? 'Untitled thread'),
              summary: String(t.summary ?? ''),
            }))
        : [];
      const synthesis = typeof obj.synthesis === 'string' ? obj.synthesis : null;
      if (threads.length || synthesis) return { threads, synthesis };
    } catch {
      // fall through to raw text
    }
  }
  return { threads: [], synthesis: raw.trim() || null };
}
