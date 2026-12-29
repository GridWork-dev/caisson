"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import type { DragEvent, ReactNode } from "react";

import {
  columnCards,
  moveCard,
  type BoardCard,
  type BoardColumn,
  type BoardLane,
} from "../lib/board.ts";

import "./kanban-board.css";

export interface KanbanBoardProps<T extends BoardCard> {
  columns: readonly BoardColumn[];
  cards: readonly T[];
  onChange: (cards: T[]) => void;
  /** Optional swimlanes — one column grid per lane. Omit for a single-row board. */
  lanes?: readonly BoardLane[];
  renderCard: (card: T) => ReactNode;
  ariaLabel?: string;
}

/**
 * KanbanBoard — a drag-and-drop board with columns and optional swimlanes, dependency-free (native
 * HTML5 DnD, no library). Every drag has a keyboard-accessible equivalent: each card carries move
 * buttons for moving within columns, across columns, and across swimlanes, so the board is fully operable without a pointer.
 * All mutation routes through the pure `lib/board` `moveCard`, and state stays controlled — the
 * parent owns the card list.
 */
export function KanbanBoard<T extends BoardCard>({
  columns,
  cards,
  onChange,
  lanes,
  renderCard,
  ariaLabel = "Board",
}: KanbanBoardProps<T>) {
  const prefix = useId();
  const dragId = useRef<string | null>(null);
  const cardRefs = useRef(new Map<string, HTMLLIElement>());
  const pendingFocus = useRef<{ id: string; trigger: HTMLElement } | null>(
    null,
  );
  const [over, setOver] = useState<string | null>(null);
  const laneRows: readonly (BoardLane | null)[] = lanes ?? [null];

  const move = (id: string, colId: string, index: number, laneId?: string) =>
    onChange(moveCard(cards, id, colId, index, laneId));

  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    if (!pending) return;
    pendingFocus.current = null;
    if (
      document.activeElement !== document.body &&
      document.activeElement !== pending.trigger
    ) {
      return;
    }
    const card = cardRefs.current.get(pending.id);
    if (!card) return;
    if (card.contains(pending.trigger) && !pending.trigger.matches(":disabled"))
      return;
    (
      card.querySelector<HTMLElement>(
        ".cs-kanban__moves button:not(:disabled)",
      ) ?? card
    ).focus();
  }, [cards]);

  const moveByButton = (
    trigger: HTMLButtonElement,
    id: string,
    colId: string,
    laneId: string | undefined,
    index = columnCards(cards, colId, laneId).length,
  ) => {
    pendingFocus.current = { id, trigger };
    move(id, colId, index, laneId);
  };

  const onDrop = (colId: string, index: number, laneId?: string) => {
    const id = dragId.current;
    dragId.current = null;
    setOver(null);
    if (id) move(id, colId, index, laneId);
  };

  const allow = (e: DragEvent) => e.preventDefault();

  return (
    <div className="cs-kanban" role="group" aria-label={ariaLabel}>
      {laneRows.map((lane, laneIndex) => {
        const laneId = lane?.id;
        return (
          <div className="cs-kanban__lane" key={laneId ?? "_single"}>
            {lane ? (
              <div className="cs-kanban__lane-head">{lane.title}</div>
            ) : null}
            <div className="cs-kanban__cols">
              {columns.map((col, colIdx) => {
                const items = columnCards(cards, col.id, laneId);
                const overKey = `${laneId ?? ""}:${col.id}`;
                return (
                  <section
                    className="cs-kanban__col"
                    key={col.id}
                    data-over={over === overKey}
                    aria-label={`${col.title}${lane ? ` — ${lane.title}` : ""}`}
                    onDragOver={(e) => {
                      allow(e);
                      setOver(overKey);
                    }}
                    onDragLeave={() =>
                      setOver((o) => (o === overKey ? null : o))
                    }
                    onDrop={() => onDrop(col.id, items.length, laneId)}
                  >
                    <header className="cs-kanban__col-head">
                      <span className="cs-kanban__col-title">{col.title}</span>
                      <span className="cs-kanban__col-count">
                        {items.length}
                      </span>
                    </header>
                    <ul className="cs-kanban__list">
                      {items.map((card, i) => {
                        const bodyId = `${prefix}-card-${laneIndex}-${colIdx}-${i}`;
                        return (
                          <li
                            className="cs-kanban__card"
                            key={card.id}
                            ref={(el) => {
                              if (el) cardRefs.current.set(card.id, el);
                              else cardRefs.current.delete(card.id);
                            }}
                            tabIndex={-1}
                            draggable
                            onDragStart={(e) => {
                              dragId.current = card.id;
                              e.dataTransfer.setData("text/plain", card.id);
                              e.dataTransfer.effectAllowed = "move";
                            }}
                            onDragOver={allow}
                            onDrop={(e) => {
                              e.stopPropagation();
                              onDrop(col.id, i, laneId);
                            }}
                          >
                            <div id={bodyId} className="cs-kanban__card-body">
                              {renderCard(card)}
                            </div>
                            <div
                              className="cs-kanban__moves"
                              role="group"
                              aria-labelledby={bodyId}
                            >
                              <button
                                type="button"
                                aria-label="Move to previous column"
                                disabled={colIdx === 0}
                                onClick={(e) =>
                                  moveByButton(
                                    e.currentTarget,
                                    card.id,
                                    columns[colIdx - 1]!.id,
                                    laneId,
                                  )
                                }
                              >
                                ◀
                              </button>
                              <button
                                type="button"
                                aria-label="Move up"
                                disabled={i === 0}
                                onClick={(e) =>
                                  moveByButton(
                                    e.currentTarget,
                                    card.id,
                                    col.id,
                                    laneId,
                                    i - 1,
                                  )
                                }
                              >
                                ▲
                              </button>
                              <button
                                type="button"
                                aria-label="Move down"
                                disabled={i === items.length - 1}
                                onClick={(e) =>
                                  moveByButton(
                                    e.currentTarget,
                                    card.id,
                                    col.id,
                                    laneId,
                                    i + 1,
                                  )
                                }
                              >
                                ▼
                              </button>
                              <button
                                type="button"
                                aria-label="Move to next column"
                                disabled={colIdx === columns.length - 1}
                                onClick={(e) =>
                                  moveByButton(
                                    e.currentTarget,
                                    card.id,
                                    columns[colIdx + 1]!.id,
                                    laneId,
                                  )
                                }
                              >
                                ▶
                              </button>
                              {lanes ? (
                                <>
                                  <button
                                    type="button"
                                    aria-label="Move to previous swimlane"
                                    disabled={laneIndex === 0}
                                    onClick={(e) =>
                                      moveByButton(
                                        e.currentTarget,
                                        card.id,
                                        col.id,
                                        lanes[laneIndex - 1]!.id,
                                      )
                                    }
                                  >
                                    ↑
                                  </button>
                                  <button
                                    type="button"
                                    aria-label="Move to next swimlane"
                                    disabled={laneIndex === lanes.length - 1}
                                    onClick={(e) =>
                                      moveByButton(
                                        e.currentTarget,
                                        card.id,
                                        col.id,
                                        lanes[laneIndex + 1]!.id,
                                      )
                                    }
                                  >
                                    ↓
                                  </button>
                                </>
                              ) : null}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
