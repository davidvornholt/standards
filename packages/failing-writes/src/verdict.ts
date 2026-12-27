type Attempt = {
  readonly nth: number;
  /** Whether the action got as far as the write that was to fail. */
  readonly reached: boolean;
  /** Whether that write was for a table other than the bookkeeping. */
  readonly lost: boolean;
  readonly error: string | null;
  readonly changed: ReadonlyArray<string>;
};

/**
 * What a try with the nth write failing says about the action: a problem,
 * `next` to try the write after it, or `done` when the action got through.
 */
export const verdict = ({ nth, reached, lost, error, changed }: Attempt) => {
  if (error === null) {
    if (lost) {
      return `reports no error when write ${nth} fails.`;
    }
    return reached ? 'next' : 'done';
  }
  if (!reached) {
    return `fails without a failed write: ${error}`;
  }
  return changed.length === 0
    ? 'next'
    : `reports an error when write ${nth} fails, but its changes to ${changed.join(', ')} stay. Put its writes in one sql.withTransaction.`;
};
