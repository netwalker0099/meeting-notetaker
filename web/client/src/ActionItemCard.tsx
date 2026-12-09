import type { ActionItem } from "./api";

/** One action item from the notes: text, owner, due date, the client it concerns, confidence. */
export function ActionItemCard({ item }: { item: ActionItem }) {
  return (
    <li className={"item " + item.confidence}>
      <span className="item-text">{item.text}</span>
      <span className="item-meta">
        {item.owner ?? "Unassigned"}
        {item.due ? ` · ${item.due}` : ""}
        {item.client_hint ? ` · ${item.client_hint}` : ""}
        {item.confidence !== "high" ? ` · ${item.confidence} confidence` : ""}
      </span>
    </li>
  );
}
