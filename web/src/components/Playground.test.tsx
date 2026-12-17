// @vitest-environment jsdom

import { fireEvent, render, screen, within } from "@testing-library/react";

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

// Mock markdown renderer used by MessageBubble/PermissionBanner
vi.mock("react-markdown", () => ({
  default: ({ children }: { children: string }) => <div data-testid="markdown">{children}</div>,
}));
vi.mock("remark-gfm", () => ({
  default: {},
}));

import { Playground } from "./Playground.js";

describe("Playground", () => {
  it("renders the real chat stack section with integrated chat components", () => {
    render(<Playground />);

    expect(screen.getByText("Component Playground")).toBeTruthy();
    expect(screen.getByText("Real Chat Stack")).toBeTruthy();

    const realChat = screen.getByTestId("playground-real-chat-stack");
    expect(realChat).toBeTruthy();

    // Dynamic tool permission should be visible inside the integrated ChatView.
    expect(within(realChat).getByText("dynamic:code_interpreter")).toBeTruthy();

    // Subagent playground demo should show Codex-specific metadata presentation.
    expect(screen.getByText("sender: thr_main")).toBeTruthy();
    expect(screen.getByText("thr_sub_1")).toBeTruthy();

    // Interesting event states should be represented in the playground.
    expect(screen.getByText("Interesting Events")).toBeTruthy();
    expect(screen.getByText("Context compacted (auto, pre-tokens: 182344).")).toBeTruthy();
    expect(screen.getByText("Hook success: lint (post_tool_use) (exit 0).")).toBeTruthy();
  });

  // Rendering the full Playground is heavy; give it room on busy CI runners.
  it("renders the Session Files section with dock, sheet list and CSV renderer", { timeout: 20_000 }, () => {
    // The playground seeds 7 mock files for its own session (no server), with
    // the two newest unseen, plus 2 files "written elsewhere". Dock + list must show them newest first, flag the
    // newest as Latest, and clicking a file must request its preview.
    render(<Playground />);
    const section = screen.getByTestId("playground-session-files");
    expect(screen.getByRole("heading", { name: "Session Files" })).toBeTruthy();

    // Dock header (count + "2 new") and both lists render the newest file.
    const dock = within(section).getByRole("complementary", { name: /files/i });
    expect(within(dock).getByText("2 new")).toBeTruthy();
    const lists = within(section).getAllByRole("list", { name: "Session files, newest first" });
    expect(lists.length).toBeGreaterThanOrEqual(2);
    for (const list of lists) {
      const items = within(list).getAllByRole("listitem");
      expect(items).toHaveLength(7);
      expect(within(items[0]).getByText("sales_by_month.png")).toBeTruthy();
      expect(within(items[0]).getByText("Latest")).toBeTruthy();
    }

    // Files the session wrote outside its folder follow in their own group,
    // labelled with where they live.
    const writtenLists = within(section).getAllByRole("list", { name: "Files written elsewhere, newest first" });
    expect(writtenLists.length).toBeGreaterThanOrEqual(2);
    for (const list of writtenLists) {
      const items = within(list).getAllByRole("listitem");
      expect(items).toHaveLength(2);
      expect(within(items[0]).getByText("reorder_list.csv")).toBeTruthy();
      expect(within(items[1]).getByRole("button", { name: "Remove supplier_contacts.md from the list" })).toBeTruthy();
    }

    // Clicking a file records a preview request for the mock session.
    fireEvent.click(within(lists[1]).getByRole("button", { name: /^Preview bestsellers\.csv/ }));
    expect(screen.getByTestId("playground-files-preview-request").textContent).toBe(
      "Preview requested: bestsellers.csv",
    );

    // CSV renderer splits on the detected ";" delimiter and unquotes cells.
    expect(within(section).getByRole("columnheader", { name: "Author" })).toBeTruthy();
    expect(within(section).getByText("Neuromancer")).toBeTruthy();

    // The Files sheet opens as a dialog from the playground button.
    fireEvent.click(within(section).getByRole("button", { name: "Open Files sheet" }));
    expect(screen.getByRole("dialog", { name: "Session files" })).toBeTruthy();
  });
});
