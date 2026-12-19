import { GripVertical, X } from 'lucide-react';
import { useState, type DragEvent } from 'react';
import type { Track } from '../types/music';
import { ArtworkImage } from './ArtworkImage';

interface QueueDrawerProps {
  queue: Track[];
  currentTrackId?: string;
  monochromeArtwork: boolean;
  suggestLoading: boolean;
  onClose: () => void;
  onPlayTrack: (track: Track) => void;
  onReorderQueue: (fromIndex: number, toIndex: number) => void;
  onRemoveFromQueue: (index: number) => void;
  onClearAll: () => void;
}

export function QueueDrawer({
  queue,
  currentTrackId,
  monochromeArtwork,
  suggestLoading,
  onClose,
  onPlayTrack,
  onReorderQueue,
  onRemoveFromQueue,
  onClearAll,
}: QueueDrawerProps) {
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropTarget, setDropTarget] = useState<{ index: number; pos: 'above' | 'below' } | null>(
    null
  );

  const handleDragStart = (e: DragEvent<HTMLDivElement>, index: number) => {
    setDragIndex(index);
    e.dataTransfer.effectAllowed = 'move';
    try {
      e.dataTransfer.setData('text/plain', String(index));
    } catch {
      // ignore restricted drag data stores
    }
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>, index: number) => {
    e.preventDefault();
    if (dragIndex === null) return;
    e.dataTransfer.dropEffect = 'move';
    const rect = e.currentTarget.getBoundingClientRect();
    const pos: 'above' | 'below' = e.clientY - rect.top < rect.height / 2 ? 'above' : 'below';
    setDropTarget((prev) => (prev && prev.index === index && prev.pos === pos ? prev : { index, pos }));
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>, targetIdx: number) => {
    e.preventDefault();
    const fromRaw = dragIndex;
    const from =
      fromRaw !== null
        ? fromRaw
        : Number.parseInt(e.dataTransfer.getData('text/plain') || '', 10);

    if (Number.isInteger(from) && from >= 0 && from < queue.length) {
      const rect = e.currentTarget.getBoundingClientRect();
      const pos: 'above' | 'below' =
        dropTarget && dropTarget.index === targetIdx
          ? dropTarget.pos
          : e.clientY - rect.top < rect.height / 2
            ? 'above'
            : 'below';

      let to = pos === 'below' ? targetIdx + 1 : targetIdx;
      if (from < to) {
        to -= 1;
      }
      if (to !== from) {
        onReorderQueue(from, Math.max(0, Math.min(queue.length - 1, to)));
      }
    }

    setDragIndex(null);
    setDropTarget(null);
  };

  const handleDragEnd = () => {
    setDragIndex(null);
    setDropTarget(null);
  };

  const handleRowKeyDown = (e: React.KeyboardEvent<HTMLDivElement>, index: number) => {
    if (!e.altKey) return;
    if (e.key === 'ArrowUp' && index > 0) {
      e.preventDefault();
      onReorderQueue(index, index - 1);
    } else if (e.key === 'ArrowDown' && index < queue.length - 1) {
      e.preventDefault();
      onReorderQueue(index, index + 1);
    }
  };

  return (
    <aside className="w-[290px] rounded-xl bg-[var(--luna-surface)] p-4 flex flex-col gap-3 shrink-0 overflow-hidden transition-colors duration-200">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-white whitespace-nowrap">Queue</h2>

        <button
          type="button"
          onClick={onClose}
          aria-label="Close queue"
          className="text-[#9E9E9E] hover:text-white cursor-pointer transition-colors shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div
        role="list"
        aria-label="Playback queue"
        onDragOver={(e) => {
          if (dragIndex !== null) e.preventDefault();
        }}
        className="flex-1 overflow-y-auto overflow-x-hidden overscroll-none no-scrollbar flex flex-col gap-0.5"
      >
        {queue.length === 0 ? (
          <p className="text-xs text-[#9E9E9E] py-8 text-center">Queue is empty</p>
        ) : (
          queue.map((t, index) => {
            const isCurrent = t.id === currentTrackId;
            const isDragging = dragIndex === index;
            const showDropAbove =
              dropTarget?.index === index &&
              dropTarget.pos === 'above' &&
              dragIndex !== null &&
              dragIndex !== index;
            const showDropBelow =
              dropTarget?.index === index &&
              dropTarget.pos === 'below' &&
              dragIndex !== null &&
              dragIndex !== index;

            return (
              <div
                key={`${t.id}-${index}`}
                role="listitem"
                draggable
                tabIndex={0}
                onKeyDown={(e) => handleRowKeyDown(e, index)}
                onDragStart={(e) => handleDragStart(e, index)}
                onDragOver={(e) => handleDragOver(e, index)}
                onDrop={(e) => handleDrop(e, index)}
                onDragEnd={handleDragEnd}
                aria-label={`${t.title} by ${t.artist}. Drag to reorder or use Alt with arrow keys.`}
                className={`group relative flex items-center gap-1.5 pl-1 pr-1.5 py-1.5 rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/40 ${
                  isCurrent ? 'bg-[#222222]' : 'hover:bg-[#1C1C1C]'
                } ${isDragging ? 'opacity-40' : 'opacity-100'} ${
                  showDropAbove
                    ? 'shadow-[inset_0_2px_0_rgba(255,255,255,0.85)]'
                    : showDropBelow
                      ? 'shadow-[inset_0_-2px_0_rgba(255,255,255,0.85)]'
                      : ''
                }`}
              >
                <span
                  aria-hidden="true"
                  title="Drag to reorder"
                  className="text-zinc-600 group-hover:text-zinc-300 cursor-grab active:cursor-grabbing shrink-0 flex items-center justify-center w-4 h-7 transition-colors"
                >
                  <GripVertical className="w-3.5 h-3.5" />
                </span>

                <button
                  type="button"
                  onClick={() => onPlayTrack(t)}
                  className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                >
                  <ArtworkImage
                    src={t.thumbnail}
                    trackId={t.id}
                    alt={t.title}
                    className="w-9 h-9 rounded shrink-0"
                    monochrome={monochromeArtwork}
                  />
                  <div className="min-w-0 flex-1">
                    <p
                      className={`text-xs font-medium truncate ${
                        isCurrent ? 'text-white' : 'text-zinc-100'
                      }`}
                    >
                      {t.title}
                    </p>
                    <p className="text-[11px] text-[#9E9E9E] truncate">{t.artist}</p>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onRemoveFromQueue(index);
                  }}
                  aria-label={`Remove ${t.title} from queue`}
                  title="Remove from queue"
                  className="w-6 h-6 rounded flex items-center justify-center text-[#9E9E9E] hover:text-white opacity-0 group-hover:opacity-100 focus-visible:opacity-100 shrink-0 transition-opacity cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            );
          })
        )}

        {suggestLoading && (
          <p className="text-[11px] text-[#9E9E9E] px-2 py-2">
            Loading suggested Up Next tracks…
          </p>
        )}
      </div>

      {queue.length > 0 && (
        <div className="pt-2 border-t border-white/[0.06] flex items-center justify-end">
          <button
            type="button"
            onClick={onClearAll}
            className="text-[11px] text-[#9E9E9E] hover:text-white transition-colors whitespace-nowrap cursor-pointer"
          >
            Clear all
          </button>
        </div>
      )}
    </aside>
  );
}
