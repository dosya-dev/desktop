import { memo, type ReactNode } from "react";
import { WALL_CELLS, type WallTile } from "../../../main/phone-receive/types";

/** A square's photo, and the one it landed on. */
interface Photo { id: number; src: string }
type Square = Photo[];
export interface Wall { landed: number; squares: (Square | undefined)[] }
export const EMPTY_WALL: Wall = { landed: 0, squares: [] };

export function land(wall: Wall, { cell, src }: WallTile): Wall {
  const squares = wall.squares.slice();
  // The old photo stays until the new one covers it.
  squares[cell] = [...(squares[cell] ?? []).slice(-1), { id: wall.landed, src }];
  return { landed: wall.landed + 1, squares };
}

const COLUMNS = 12;

/**
 * The photos as they arrive. Says nothing the figures beside it do not, so
 * screen readers skip it. `receiving`: the square the next photo lands on
 * breathes, which shows that something is coming while a big video is under
 * way. `complete`: one wave runs over the wall. Motion: .photo-* in index.css.
 */
export function PhotoWall({ wall, receiving, complete, children }: { wall: Wall; receiving: boolean; complete: boolean; children?: ReactNode }) {
  return (
    <div className="relative w-full" style={{ maxWidth: "min(672px, max(360px, calc(100vh - 128px)))" }}>
      <div aria-hidden className={`isolate grid grid-cols-12 gap-1 ${complete ? "photo-wall-complete" : ""}`} data-testid="photo-wall">
        {Array.from({ length: WALL_CELLS }, (_, i) => (
          <Cell key={i} index={i} square={wall.squares[i]} next={receiving && i === wall.landed} />
        ))}
      </div>
      {children && <div className="absolute inset-0 grid place-items-center">{children}</div>}
    </div>
  );
}

const Cell = memo(function Cell({ index, square, next }: { index: number; square?: Square; next: boolean }) {
  return (
    <div
      className="photo-cell relative aspect-square rounded-md border border-[var(--color-border)]"
      style={{ animationDelay: `${(Math.floor(index / COLUMNS) + (index % COLUMNS)) * 30}ms` }}
      data-filled={square ? true : undefined}
    >
      {next && <div className="photo-next absolute inset-0 rounded-md bg-[var(--color-bg-tertiary)]" data-testid="next-photo" />}
      {square?.map(({ id, src }) => (
        <img key={id} src={src} alt="" draggable={false} className="photo-land absolute inset-0 h-full w-full rounded-md object-cover" />
      ))}
    </div>
  );
});
