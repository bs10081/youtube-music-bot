interface LyricScrollTargetInput {
  activeOffsetTop: number;
  activeHeight: number;
  viewportHeight: number;
  scrollHeight: number;
  /** Viewport vertical anchor fraction (0.5 = center, ~0.32 = upper-middle portrait stage) */
  anchorRatio?: number;
}

export function calculateLyricScrollTop({
  activeOffsetTop,
  activeHeight,
  viewportHeight,
  scrollHeight,
  anchorRatio = 0.5,
}: LyricScrollTargetInput): number {
  if (
    !Number.isFinite(activeOffsetTop) ||
    !Number.isFinite(activeHeight) ||
    !Number.isFinite(viewportHeight) ||
    !Number.isFinite(scrollHeight) ||
    activeOffsetTop < 0 ||
    activeHeight < 0 ||
    viewportHeight <= 0 ||
    scrollHeight <= 0
  ) {
    return 0;
  }

  const ratio =
    Number.isFinite(anchorRatio)
      ? Math.min(Math.max(anchorRatio, 0.1), 0.9)
      : 0.5;
  const rawTarget =
    activeOffsetTop - viewportHeight * ratio + activeHeight / 2;
  const maxScrollTop = Math.max(0, scrollHeight - viewportHeight);

  return Math.min(Math.max(rawTarget, 0), maxScrollTop);
}

export function isLyricScrollAligned(
  scrollTop: number,
  targetScrollTop: number,
  tolerance = 2,
): boolean {
  if (
    !Number.isFinite(scrollTop) ||
    !Number.isFinite(targetScrollTop) ||
    !Number.isFinite(tolerance)
  ) {
    return false;
  }

  return Math.abs(scrollTop - targetScrollTop) <= tolerance;
}
