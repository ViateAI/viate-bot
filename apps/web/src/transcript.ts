/** Pixels from the bottom that still count as following the latest content. */
export const TRANSCRIPT_STICK_PX = 48;

export interface FollowState {
  following: boolean;
  unseen: number;
}

export function pinFollow(): FollowState {
  return { following: true, unseen: 0 };
}

export function transcriptNearBottom(scrollTop: number, scrollHeight: number, clientHeight: number): boolean {
  return scrollHeight - scrollTop - clientHeight <= TRANSCRIPT_STICK_PX;
}

/** User scroll updates follow. A scroll we caused ourselves must not unpin the reader. */
export function reduceFollowScroll(
  state: FollowState,
  box: { scrollTop: number; scrollHeight: number; clientHeight: number },
  programmatic: boolean,
): FollowState {
  if (programmatic) return state;
  const following = transcriptNearBottom(box.scrollTop, box.scrollHeight, box.clientHeight);
  if (following) return state.following && state.unseen === 0 ? state : { following: true, unseen: 0 };
  return state.following ? { following: false, unseen: state.unseen } : state;
}

/** Rows appended while the reader is parked above the latest line. */
export function reduceFollowArrival(state: FollowState, arrived: number): FollowState {
  if (arrived <= 0 || state.following) return state;
  return { following: false, unseen: state.unseen + arrived };
}

/** Scroll offset to keep the latest line in view. Undefined leaves the reader where they are. */
export function followScrollTop(
  state: FollowState,
  box: { scrollHeight: number; clientHeight: number },
): number | undefined {
  if (!state.following) return undefined;
  const top = box.scrollHeight - box.clientHeight;
  if (top <= 0) return undefined;
  return top;
}

export function jumpLatestLabel(unseen: number): string {
  if (unseen <= 0) return "回到最新";
  return `${unseen} 条新消息`;
}
