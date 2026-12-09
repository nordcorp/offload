import { describe, expect, it } from 'vitest';
import { shouldRestoreDraftField } from './task-draft-recovery';

const base = {
  savedTaskId: 'task-a',
  activeTaskId: 'task-a',
  attemptedValue: 'B',
  currentDraft: 'B',
};

describe('shouldRestoreDraftField', () => {
  it('restores when the task is still active and the draft is the failed value', () => {
    expect(shouldRestoreDraftField(base)).toBe(true);
  });

  it('does not restore when the user has moved on to another task', () => {
    expect(shouldRestoreDraftField({ ...base, activeTaskId: 'task-b' })).toBe(false);
  });

  it('does not restore when no task is open', () => {
    expect(shouldRestoreDraftField({ ...base, activeTaskId: null })).toBe(false);
  });

  it('does not restore when the user typed a newer draft', () => {
    expect(shouldRestoreDraftField({ ...base, currentDraft: 'C' })).toBe(false);
  });
});