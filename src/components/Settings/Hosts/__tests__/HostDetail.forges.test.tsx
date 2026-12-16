// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HostListEntry, HostMetricsSummary } from "@shared/types/remoteHosts";

const update = vi.hoisted(() => vi.fn(async (payload: unknown) => payload));

vi.mock("@/clients/remoteHostsClient", () => ({
  remoteHostsClient: {
    update,
    connect: vi.fn(async () => undefined),
    forget: vi.fn(async () => undefined),
    listClipboardGrants: vi.fn(async () => []),
    readSshHostKeys: vi.fn(async () => ({ outcome: { status: "not-connected" }, baselines: [] })),
    listPluginViewConsents: vi.fn(async () => []),
    resetClipboardGrants: vi.fn(async () => undefined),
    pluginParity: vi.fn(async () => []),
  },
}));
vi.mock("../HostPluginsSection", () => ({ HostPluginsSection: () => null }));
vi.mock("../HostCopySettingsSection", () => ({ HostCopySettingsSection: () => null }));
vi.mock("../HostSettingsSection", () => ({ HostSettingsSection: () => null }));
vi.mock("../HostSessionsSection", () => ({ HostSessionsSection: () => null }));

import { HostDetail } from "../HostDetail";

const HANDSHAKE = {
  version: "0.38.0",
  commit: "abc",
  protocolVersion: 1,
  platform: "linux" as const,
  arch: "x64" as const,
};

function entry(forges: HostMetricsSummary["forges"], connected = true): HostListEntry {
  return {
    descriptor: {
      id: "studio-01",
      name: "studio-01",
      connection: { kind: "ssh", target: "greg@studio" },
      platform: "linux",
      arch: "x64",
      lastHandshake: null,
      lastSeenAt: null,
      addedAt: 0,
      notificationsEnabled: false,
      assistantControlEnabled: false,
    },
    connection: connected
      ? { status: "connected", rttMs: 3, handshake: HANDSHAKE }
      : { status: "disconnected" },
    summary: connected
      ? ({
          hostId: "studio-01",
          sampledAt: 1,
          platform: "linux",
          agentClis: [],
          ...(forges !== undefined ? { forges } : {}),
        } as unknown as HostMetricsSummary)
      : null,
  } as HostListEntry;
}

function accounts(): string {
  const heading = screen.getByText("Accounts");
  return heading.closest("section")?.textContent ?? document.body.textContent ?? "";
}

describe("HostDetail forge connections", () => {
  it("lists each forge the host reports, in words naming the host", () => {
    render(
      <HostDetail
        entry={entry([
          {
            providerId: "daintree.github.github",
            name: "GitHub",
            hasCredential: true,
            account: "greg",
          },
          {
            providerId: "daintree.gitlab.gitlab",
            name: "GitLab",
            hasCredential: false,
            account: null,
          },
          { providerId: "acme.gitea.gitea", name: "Gitea", hasCredential: true, account: null },
          {
            providerId: "acme.bitbucket.bitbucket",
            name: "Bitbucket",
            hasCredential: true,
            account: "gp",
          },
        ])}
        onBack={() => {}}
      />
    );
    const text = accounts();
    // GitHub's requests are made by the computer driving the project, with its
    // credential; the host's own sign-in is only the fallback (#18513).
    expect(text).toContain(
      "Uses the GitHub account on this computer, and studio-01's own sign-in as greg when no computer is connected"
    );
    expect(text).not.toContain("Signed in as greg on studio-01");
    expect(text).toContain("Signed in as gp on studio-01");
    expect(text).toContain("GitLab isn't connected on studio-01");
    expect(text).toContain("A credential is saved on studio-01, and it hasn't reported an account");
    expect(text).not.toContain("Not reported by this host yet");
  });

  it("says what is missing when the host hasn't reported, or isn't connected", () => {
    const { unmount } = render(<HostDetail entry={entry(undefined)} onBack={() => {}} />);
    expect(accounts()).toContain("studio-01 hasn't reported its forge connections");
    unmount();
    render(<HostDetail entry={entry(undefined, false)} onBack={() => {}} />);
    expect(accounts()).toContain("Connect to studio-01 to see its forge connections");
  });

  it("never shows what a host reported before it disconnected as if it were current", () => {
    const stale = entry([
      { providerId: "github", name: "GitHub", hasCredential: true, account: "stale-octocat" },
    ]);
    render(
      <HostDetail entry={{ ...stale, connection: { status: "disconnected" } }} onBack={() => {}} />
    );
    expect(accounts()).toContain("Connect to studio-01 to see its forge connections");
    // The section's description names GitHub; the stale row must not appear.
    expect(accounts()).not.toContain("stale-octocat");
  });

  it("says GitHub uses this computer's account when the host has none of its own", () => {
    render(
      <HostDetail
        entry={entry([
          {
            providerId: "daintree.github.github",
            name: "GitHub",
            hasCredential: false,
            account: null,
          },
        ])}
        onBack={() => {}}
      />
    );
    expect(accounts()).toContain("Uses the GitHub account on this computer");
    expect(accounts()).not.toContain("GitHub isn't connected on studio-01");
  });

  it("says when the host has no forge providers", () => {
    render(<HostDetail entry={entry([])} onBack={() => {}} />);
    expect(accounts()).toContain("No forge providers are enabled on studio-01");
  });
});

describe("HostDetail notifications toggle", () => {
  function notificationsEntry(notificationsEnabled: boolean): HostListEntry {
    return {
      descriptor: {
        id: "studio-01",
        name: "studio-01",
        connection: { kind: "ssh", target: "greg@studio" },
        platform: "linux",
        arch: "x64",
        lastHandshake: null,
        lastSeenAt: null,
        addedAt: 0,
        notificationsEnabled,
        assistantControlEnabled: false,
      },
      connection: { status: "disconnected" },
      summary: null,
    };
  }

  beforeEach(() => update.mockClear());

  it("is off by default and turns cross-host notifications on for this host only", async () => {
    render(<HostDetail entry={notificationsEntry(false)} onBack={() => {}} />);
    const toggle = screen.getByRole("switch", { name: /Notify me about this host/ });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(update).toHaveBeenCalledWith({ hostId: "studio-01", notificationsEnabled: true });
  });

  it("turns them back off", async () => {
    render(<HostDetail entry={notificationsEntry(true)} onBack={() => {}} />);
    const toggle = screen.getByRole("switch", { name: /Notify me about this host/ });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(update).toHaveBeenCalledWith({ hostId: "studio-01", notificationsEnabled: false });
  });
});
