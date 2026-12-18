import assert from 'node:assert/strict';
import { test } from 'node:test';
import { updatePlanSnapshot } from '../plan-view.js';

test('existing content has no guessed author, and a new plan has its writer', () => {
  assert.deepEqual(updatePlanSnapshot(null, 'Existing').authors, [null]);
  assert.deepEqual(updatePlanSnapshot(null, 'New\nPlan', 'planner').authors, ['planner', 'planner']);
  const snapshot = updatePlanSnapshot(null, 'New\nPlan', 'planner');
  assert.equal(updatePlanSnapshot(snapshot, snapshot.content), snapshot);
});

test('multiple edits preserve unchanged ownership including lines between edits', () => {
  const original = updatePlanSnapshot(null, '# Plan\nGoal\n\nStep one\nStep two\nEnd', 'planner');
  const changed = updatePlanSnapshot(original, '# Plan\nNew goal\n\nStep one\nStep two done\nEnd', 'developer');
  assert.deepEqual(changed.authors, ['planner', 'developer', 'planner', 'planner', 'developer', 'planner']);
  const inserted = updatePlanSnapshot(changed, '# Plan\nNew goal\n\nQA notes\nStep one\nStep two done\nEnd', 'qa-reviewer');
  assert.deepEqual(inserted.authors, ['planner', 'developer', 'planner', 'qa-reviewer', 'planner', 'developer', 'planner']);
});

test('deletions and external edits do not falsely claim a new agent', () => {
  const original = updatePlanSnapshot(null, 'Title\nRemove\nKeep\nEnd', 'planner');
  const removed = updatePlanSnapshot(original, 'Title\nKeep\nEnd', 'developer');
  assert.deepEqual(removed.authors, ['planner', 'planner', 'planner']);
  assert.deepEqual(updatePlanSnapshot(removed, 'Title\nExternal\nEnd').authors, ['planner', null, 'planner']);
});
