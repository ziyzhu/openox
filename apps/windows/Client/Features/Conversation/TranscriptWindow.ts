export const batchSize = 16;

export type BlockRange = { lowerBound: number; upperBound: number };
export type TranscriptWindow = { start?: number };

const count = (blocks: BlockRange) => blocks.upperBound - blocks.lowerBound;
const tail = (blocks: BlockRange): BlockRange => ({ lowerBound: Math.max(0, count(blocks) - batchSize), upperBound: count(blocks) });

export function range(window: TranscriptWindow, blocks: BlockRange): BlockRange {
  const { start } = window;
  if (start === undefined || start >= blocks.upperBound) return tail(blocks);
  return { lowerBound: Math.max(start, blocks.lowerBound) - blocks.lowerBound, upperBound: count(blocks) };
}

export const firstOrdinal = (window: TranscriptWindow, blocks: BlockRange) => blocks.lowerBound + range(window, blocks).lowerBound;

export const hasEarlier = (window: TranscriptWindow, blocks: BlockRange) => window.start !== undefined && window.start > blocks.lowerBound;

export const earlierStart = (window: TranscriptWindow, blocks: BlockRange) => Math.max(blocks.lowerBound, (window.start ?? blocks.lowerBound) - batchSize);

export const open = (blocks: BlockRange): TranscriptWindow => ({ start: count(blocks) <= 0 ? undefined : blocks.lowerBound + tail(blocks).lowerBound });

export function reconcile(window: TranscriptWindow, blocks: BlockRange): TranscriptWindow {
  if (count(blocks) <= 0) return { start: undefined };
  const current = window.start ?? blocks.lowerBound;
  return { start: current < blocks.upperBound ? current : blocks.lowerBound + tail(blocks).lowerBound };
}

export const revealEarlier = (window: TranscriptWindow, blocks: BlockRange): TranscriptWindow => ({ start: earlierStart(window, blocks) });
