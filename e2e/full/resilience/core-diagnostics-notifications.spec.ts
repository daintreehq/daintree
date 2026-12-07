import { test, expect } from "@playwright/test";
import { launchApp, closeApp, type AppContext } from "../../helpers/launch";
import { SEL } from "../../helpers/selectors";
import { T_SHORT, T_MEDIUM, T_LONG } from "../../helpers/timeouts";

let ctx: AppContext;

test.describe.serial("Core: Diagnostics & Notifications", () => {
  test.beforeAll(async () => {
    // Keep workstation-specific agent discovery notices out of the empty inbox fixture.
    ctx = await launchApp(process.platform === "win32" ? {} : { env: { PATH: "/bin:/usr/bin" } });
  });

  test.afterAll(async () => {
    if (ctx?.app) await closeApp(ctx.app);
  });

  // ── Diagnostics Dock ──────────────────────────────────────

  test.describe.serial("Diagnostics Dock", () => {
    test("opens via keyboard shortcut with Problems tab active", async () => {
      const { window } = ctx;

      await window.keyboard.press("Control+Shift+J");

      const dock = window.locator(SEL.diagnostics.dock);
      await expect(dock).toBeVisible({ timeout: T_MEDIUM });

      const problemsTab = window.locator(SEL.diagnostics.tab("problems"));
      await expect(problemsTab).toHaveAttribute("aria-selected", "true", {
        timeout: T_SHORT,
      });
    });

    test("switches between tabs", async () => {
      const { window } = ctx;
      const logsTab = window.locator(SEL.diagnostics.tab("logs"));
      const eventsTab = window.locator(SEL.diagnostics.tab("events"));

      await test.step("Switch from Problems to Logs tab and verify selection", async () => {
        await logsTab.click();
        await expect(logsTab).toHaveAttribute("aria-selected", "true", {
          timeout: T_SHORT,
        });
        await expect(window.locator(SEL.diagnostics.tab("problems"))).toHaveAttribute(
          "aria-selected",
          "false"
        );

        const logsPanel = window.locator(SEL.diagnostics.panel("logs"));
        await expect(logsPanel).toBeVisible({ timeout: T_SHORT });
      });

      await test.step("Switch from Logs to Events tab and verify selection", async () => {
        await eventsTab.click();
        await expect(eventsTab).toHaveAttribute("aria-selected", "true", {
          timeout: T_SHORT,
        });
        await expect(logsTab).toHaveAttribute("aria-selected", "false");

        const eventsPanel = window.locator(SEL.diagnostics.panel("events"));
        await expect(eventsPanel).toBeVisible({ timeout: T_SHORT });
      });
    });

    test("events tab shows captured events", async () => {
      const { window } = ctx;

      const eventsPanel = window.locator(SEL.diagnostics.panel("events"));
      await expect(eventsPanel).toBeVisible({ timeout: T_SHORT });

      // Poll for events — emit a test event on each poll iteration so that
      // even if the EventBuffer hasn't started yet, it will capture at least
      // one event once it does start.
      await expect
        .poll(
          async () => {
            await window
              .evaluate(async () => {
                type W = {
                  electron: { events: { emit: (t: string, p: unknown) => Promise<void> } };
                };
                await (window as unknown as W).electron.events.emit("action:dispatched", {
                  actionId: "e2e.diagnosticsTest",
                  source: "user",
                  timestamp: Date.now(),
                  context: {},
                });
              })
              .catch(() => {});

            type W = { electron: { eventInspector: { getEvents: () => Promise<unknown[]> } } };
            return window.evaluate(async () =>
              (window as unknown as W).electron.eventInspector.getEvents().then((e) => e.length)
            );
          },
          { timeout: T_LONG }
        )
        .toBeGreaterThanOrEqual(1);

      // The EventTimeline component hides empty state when events exist
      await expect(eventsPanel.getByText("No events captured yet")).not.toBeVisible();
    });

    test("logs tab renders log entries", async () => {
      const { window } = ctx;
      const logsTab = window.locator(SEL.diagnostics.tab("logs"));
      const logsPanel = window.locator(SEL.diagnostics.panel("logs"));

      await test.step("Switch to Logs tab and verify panel is visible", async () => {
        await logsTab.click();
        await expect(logsTab).toHaveAttribute("aria-selected", "true", {
          timeout: T_SHORT,
        });
        await expect(logsPanel).toBeVisible({ timeout: T_SHORT });
      });

      await test.step("Seed a log entry via IPC and verify it renders", async () => {
        await window.evaluate(() => {
          type W = {
            electron: { logs: { write: (level: string, message: string) => Promise<void> } };
          };
          return (window as unknown as W).electron.logs.write("info", "E2E diagnostics test log");
        });

        // Verify logs loaded into the panel (Virtuoso renders items)
        await expect
          .poll(() => logsPanel.locator('[data-testid="virtuoso-item-list"] > *').count(), {
            timeout: T_MEDIUM,
          })
          .toBeGreaterThanOrEqual(1);

        await expect(logsPanel.getByText("No logs yet")).not.toBeVisible();
      });
    });

    test("resizes via keyboard", async () => {
      const { window } = ctx;

      const handle = window.locator(SEL.diagnostics.resizeHandle);
      await handle.focus();

      const before = Number(await handle.getAttribute("aria-valuenow"));
      expect(before).toBeGreaterThan(0);

      await window.keyboard.press("ArrowUp");

      await expect
        .poll(async () => Number(await handle.getAttribute("aria-valuenow")), { timeout: T_SHORT })
        .toBeGreaterThan(before);
    });

    test("closes via close button", async () => {
      const { window } = ctx;

      await window.locator(SEL.diagnostics.closeButton).click();
      await expect(window.locator(SEL.diagnostics.dock)).not.toBeVisible({
        timeout: T_SHORT,
      });
    });

    test("reopens via toggle shortcut", async () => {
      const { window } = ctx;

      await test.step("Reopen diagnostics dock via toggle shortcut", async () => {
        await window.keyboard.press("Control+Shift+J");

        await expect(window.locator(SEL.diagnostics.dock)).toBeVisible({
          timeout: T_MEDIUM,
        });
      });

      await test.step("Close dock to leave clean state for subsequent tests", async () => {
        await window.locator(SEL.diagnostics.closeButton).click();
        await expect(window.locator(SEL.diagnostics.dock)).not.toBeVisible({
          timeout: T_SHORT,
        });
      });
    });
  });

  // ── Notification Center ───────────────────────────────────

  test.describe.serial("Notification Center", () => {
    test("bell button opens popover with empty state", async () => {
      const { window } = ctx;

      const bell = window.locator(SEL.notifications.bellButton);
      await expect(bell).toBeVisible({ timeout: T_MEDIUM });
      await bell.click();

      await expect(bell).toHaveAttribute("aria-expanded", "true", {
        timeout: T_SHORT,
      });
      await expect(window.locator(SEL.notifications.emptyState)).toBeVisible({
        timeout: T_MEDIUM,
      });
    });

    test("empty state hides Clear all", async () => {
      const { window } = ctx;

      // "Clear all…" lives in the overflow menu, so the menu has to be open for
      // its absence to mean anything. Its sibling item proves the menu rendered.
      const moreActions = window.getByRole("button", { name: "More notification actions" });
      await moreActions.click();
      const menu = window.getByRole("menu");
      await expect(menu.getByRole("menuitem", { name: "Notification settings" })).toBeVisible({
        timeout: T_SHORT,
      });
      await expect(menu.locator(SEL.notifications.clearAllButton)).toHaveCount(0);

      // Escape dismisses the menu and the popover together; reopen the popover
      // for the dismissal tests that follow.
      await window.keyboard.press("Escape");
      await expect(menu).toHaveCount(0, { timeout: T_SHORT });
      const bell = window.locator(SEL.notifications.bellButton);
      await expect(bell).toHaveAttribute("aria-expanded", "false", { timeout: T_SHORT });
      await bell.click();
      await expect(window.locator(SEL.notifications.emptyState)).toBeVisible({ timeout: T_MEDIUM });
    });

    test("closes via Escape", async () => {
      const { window } = ctx;

      await window.keyboard.press("Escape");

      await expect(window.locator(SEL.notifications.bellButton)).toHaveAttribute(
        "aria-expanded",
        "false",
        { timeout: T_SHORT }
      );
      await expect(window.locator(SEL.notifications.emptyState)).not.toBeVisible({
        timeout: T_SHORT,
      });
    });

    test("closes via outside click", async () => {
      const { window } = ctx;

      // Reopen
      await window.locator(SEL.notifications.bellButton).click();
      await expect(window.locator(SEL.notifications.emptyState)).toBeVisible({
        timeout: T_MEDIUM,
      });

      // Click outside the popover (on the sidebar toggle)
      await window.locator(SEL.toolbar.toggleSidebar).click({ force: true });

      await expect(window.locator(SEL.notifications.emptyState)).not.toBeVisible({
        timeout: T_SHORT,
      });
    });
  });
});
