import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { conversation } from '../core/desktop-bridge.mjs';
import { routeGithubReview } from '../core/desktop-conversation.mjs';
import { resolveDesktopIntent } from '../core/desktop-intent.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/desktop-v402-r2.json', import.meta.url), 'utf8'));
const unexpected = (...args) => assert.fail('Unexpected I/O: ' + JSON.stringify(args));

for (const [gate, questions] of [['G21', fixture.required], ['G22', fixture.otherPositive]]) {
  test(gate + ' exact review handoff with no dispatch, read, model or draft', async () => {
    for (const question of questions) {
      const route = await resolveDesktopIntent(question, { propose: unexpected });
      assert.deepEqual(route.obligations, [], question);
      assert.equal(route.plan, undefined, question);
      const reply = await conversation({ question, localModel: true }, {
        runCore: unexpected, knowledge: unexpected,
        readers: new Proxy({}, { get: (_target, method) => unexpected(method) })
      });
      assert.equal(reply.status, 'clarify', question);
      assert.deepEqual(reply.reviewHandoff, { kind: 'github-review', url: fixture.url }, question);
      assert.deepEqual(reply.followUp, { wait: 'repository' }, question);
      assert.deepEqual(Object.keys(reply.session).sort(), ['expiresAt', 'followUp', 'phase', 'source'], question);
      assert.equal(reply.result, undefined, question);
    }
  });
}

test('G23 unsafe or incidental new grammar never proposes a GitHub handoff', async () => {
  for (const question of fixture.negative) {
    assert.equal(routeGithubReview(question), undefined, question);
    const reply = await conversation({ question }, { runCore: unexpected, knowledge: async () => [] });
    assert.equal(reply.reviewHandoff, undefined, question);
    assert.equal(reply.result?.memoryDraft, undefined, question);
    assert.equal(reply.result?.taskDraft, undefined, question);
    assert.notEqual(reply.status, 'approval', question);
  }
});

test('G25 a submitted local review makes one read with the exact path under the existing contract', async () => {
  const directory = 'D:\\Synthetic Agent\\projects\\12345678-1234-4123-8123-123456789abc';
  const observed = [];
  const reply = await conversation({ question: 'Phân tích dự án "' + directory + '"' }, {
    localPath: value => value === directory,
    runCore: (operation, args, root) => {
      observed.push({ operation, args, root });
      return { status: 'completed', result: { message: 'Synthetic new read' } };
    }
  });
  assert.deepEqual(observed, [{ operation: 'repository-review', args: ['github', 'review'], root: directory }]);
  assert.equal(reply.display, 'Synthetic new read');
  assert.deepEqual(reply.result.budget, { steps: 1, reads: 1, modelCalls: 0 });
  assert.equal(reply.reviewHandoff, undefined);
});
