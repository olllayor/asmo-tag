type Entry = { role: 'user' | 'assistant'; content: string };

function section(text: string, name: string): string | undefined {
  return new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'i').exec(text)?.[1];
}

function firstLine(text: string): string {
  const line = text.trim().split('\n')[0]?.trim() ?? '';
  return line.length <= 160 ? line : `${line.slice(0, 160).trim()}...`;
}

function bullets(items: string[], fallback: string): string {
  return (items.length ? items : [fallback]).map(item => item.startsWith('- ') ? item : `- ${item}`).join('\n');
}

// Deterministic summary of dropped history, one line per entry, with no model call. A summary
// from an earlier compaction is an entry too, and its sections carry forward unchanged.
export function summarizeHistory(history: Entry[]): string {
  const goals: string[] = [];
  const decisions: string[] = [];
  const states: string[] = [];
  for (const { role, content } of history) {
    const body = section(content, 'summary') ?? content;
    const earlier = [section(body, 'goal'), section(body, 'decisions'), section(body, 'state')];
    if (earlier.some(part => part !== undefined)) {
      [goals, decisions, states].forEach((list, index) => {
        const text = earlier[index]?.trim();
        if (text) list.push(text);
      });
      continue;
    }
    const line = firstLine(content);
    if (line) (role === 'user' ? goals : decisions).push(line);
  }
  return [
    '<summary>',
    '<goal>', bullets(goals, 'Maintain ongoing conversation and user goals.'), '</goal>',
    '<decisions>', bullets(decisions, 'Processed past conversational turns and actions.'), '</decisions>',
    '<state>', bullets(states, 'Active conversation compacted. Context retained in summary.'), '</state>',
    '</summary>',
  ].join('\n');
}
