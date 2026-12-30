import { expect, it } from 'vitest';
import { summarizeHistory } from '../../src/context/compaction.js';

it('files user lines as goals and assistant lines as decisions', () => {
  expect(summarizeHistory([
    { role: 'user', content: `Fix issue #102\nwith details` },
    { role: 'assistant', content: 'x'.repeat(200) },
  ])).toBe(`<summary>
<goal>
- Fix issue #102
</goal>
<decisions>
- ${'x'.repeat(160)}...
</decisions>
<state>
- Active conversation compacted. Context retained in summary.
</state>
</summary>`);
});

it('carries every section of an earlier summary forward', () => {
  const earlier = '<summary>\n<goal>\n- migrate to D1\n</goal>\n<decisions>\n- created tables\n</decisions>\n<state>\n- staging ready\n</state>\n</summary>';
  expect(summarizeHistory([
    { role: 'user', content: earlier },
    { role: 'user', content: 'Run verification' },
    { role: 'assistant', content: 'Verified' },
  ])).toBe('<summary>\n<goal>\n- migrate to D1\n- Run verification\n</goal>\n<decisions>\n- created tables\n- Verified\n</decisions>\n<state>\n- staging ready\n</state>\n</summary>');
});
