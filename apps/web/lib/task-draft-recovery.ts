export interface DraftRestoreCheck {
  /** Task the failed save was initiated for. */
  savedTaskId: string;
  /** Task currently shown in the detail panel, or null when none is open. */
  activeTaskId: string | null;
  /** Value the failed save attempted to write. */
  attemptedValue: string;
  /** Current draft value in the panel. */
  currentDraft: string;
}

/**
 * Decides whether a failed save should roll a draft field back to the server
 * value. Rollback only applies while the panel still shows the task the save
 * was initiated for and the user has not typed a newer draft since: otherwise
 * the rollback would clobber another task's fields or the user's newer edits.
 */
export function shouldRestoreDraftField(check: DraftRestoreCheck): boolean {
  return (
    check.savedTaskId === check.activeTaskId &&
    check.currentDraft === check.attemptedValue
  );
}