import { renderIntoJsdom } from "@caisson-sh/testing";
import { describe, expect, test } from "bun:test";
import { useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { BoardCard } from "../lib/board";
import { KanbanBoard } from "./kanban-board";

interface Card extends BoardCard {
  title: string;
}

const columns = [
  { id: "todo", title: "To do" },
  { id: "doing", title: "In progress" },
  { id: "done", title: "Done" },
];

const cards: Card[] = [
  { id: "1", columnId: "todo", title: "Draft spec" },
  { id: "2", columnId: "doing", title: "Build gate" },
];

describe("KanbanBoard", () => {
  test("renders columns, cards, and keyboard move controls", () => {
    const html = renderToStaticMarkup(
      <KanbanBoard
        columns={columns}
        cards={cards}
        onChange={() => {}}
        renderCard={(c) => <span>{c.title}</span>}
      />,
    );
    expect(html).toContain('aria-label="To do"');
    expect(html).toContain("Draft spec");
    expect(html).toContain("Build gate");
    expect(html).toContain('draggable="true"');
    expect(html).toContain('aria-label="Move to next column"');
  });

  test("renders a lane header when swimlanes are given", () => {
    const html = renderToStaticMarkup(
      <KanbanBoard
        columns={columns}
        cards={[{ id: "1", columnId: "todo", laneId: "team-1", title: "A" }]}
        lanes={[{ id: "team-1", title: "Platform" }]}
        onChange={() => {}}
        renderCard={(c) => <span>{c.title}</span>}
      />,
    );
    expect(html).toContain("Platform");
    expect(html).toContain('aria-label="To do — Platform"');
  });
});

test("column and lane controls append at the destination and keep the card in focus", () => {
  const lanes = [
    { id: "one", title: "One" },
    { id: "two", title: "Two" },
  ];
  const fixtures: Card[] = [
    { id: "a", columnId: "todo", laneId: "one", title: "A" },
    { id: "b", columnId: "todo", laneId: "one", title: "B" },
    { id: "c", columnId: "todo", laneId: "two", title: "C" },
    { id: "move", columnId: "doing", laneId: "one", title: "Move me" },
  ];
  function ControlledBoard() {
    const [current, setCurrent] = useState(fixtures);
    return (
      <KanbanBoard
        columns={columns}
        cards={current}
        lanes={lanes}
        onChange={setCurrent}
        renderCard={(card) => card.title}
      />
    );
  }

  const { document, act, unmount } = renderIntoJsdom(<ControlledBoard />);
  try {
    const card = () =>
      [...document.querySelectorAll("li")].find(
        (item) =>
          item.querySelector(".cs-kanban__card-body")?.textContent ===
          "Move me",
      )!;
    const move = (name: string) => {
      const button = card().querySelector<HTMLButtonElement>(
        `button[aria-label="${name}"]`,
      )!;
      expect(button).not.toBeNull();
      act(() => {
        button.focus();
        button.click();
      });
    };
    const order = (name: string) =>
      [
        ...document.querySelectorAll(
          `[aria-label="${name}"] .cs-kanban__card-body`,
        ),
      ].map((item) => item.textContent);

    move("Move to previous column");
    expect(order("To do — One")).toEqual(["A", "B", "Move me"]);
    expect(card().contains(document.activeElement)).toBe(true);
    move("Move to next swimlane");
    expect(order("To do — Two")).toEqual(["C", "Move me"]);
    expect(card().contains(document.activeElement)).toBe(true);
  } finally {
    unmount();
  }
});
