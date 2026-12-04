/**
 * Every keyboard shortcut in the app, in one list that feeds the "?" dialog. Keys follow GitHub, Gmail and Linear:
 * ⌘K palette, "/" search, "?" help, "g" then a letter to jump, j/k to move through a list, "z" to undo. `seq`
 * marks keys pressed in turn rather than together; "mod" is ⌘ on a Mac and Ctrl elsewhere. Page jumps ("g" then a
 * letter) come from the sidebar's NAV list, so the dialog adds them itself.
 */
export interface Shortcut {
  keys: readonly string[];
  label: string;
  seq?: boolean;
}

export const SHORTCUTS: ReadonlyArray<{ title: string; items: readonly Shortcut[] }> = [
  { title: "General", items: [
    { keys: ["mod", "k"], label: "Command menu: pages, tickers, search, actions" },
    { keys: ["/"], label: "Search this page" },
    { keys: ["?"], label: "Keyboard shortcuts" },
    { keys: ["z"], label: "Undo the last change" },
    { keys: ["esc"], label: "Close a menu or dialog, leave a field" },
  ] },
  { title: "Lists (Transactions, Reimbursements)", items: [
    { keys: ["j", "k"], label: "Next / previous row" },
    { keys: ["c"], label: "Categorize the row" },
    { keys: ["a"], label: "Accept the suggested category" },
    { keys: ["x"], label: "Select the row for a bulk action" },
    { keys: ["o"], label: "Open: every row from that merchant, or the group" },
    { keys: ["[", "]"], label: "Previous / next page" },
  ] },
  { title: "Months (Cash flow)", items: [
    { keys: ["[", "]"], label: "Previous / next month" },
    { keys: ["t"], label: "This month" },
  ] },
  { title: "Stock page", items: [
    { keys: ["1–5"], label: "Chart range 1M, 6M, YTD, 1Y, 5Y" },
    { keys: ["n"], label: "New note" },
    { keys: ["mod", "enter"], label: "Save the note" },
  ] },
];
