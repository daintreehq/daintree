import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useMemo,
  Suspense,
} from "react";
import { Check } from "lucide-react";
import type { ForgeProviderContribution, ForgeProviderEntry } from "@shared/types";
import type { ForgeProviderRole } from "@shared/types/forge";
import type { ForgeAuditRecord, ForgeAuditStats } from "@shared/types/ipc/forge";
import { FORGE_AUDIT_DEFAULT_MAX_RECORDS } from "@shared/types/ipc/forge";
import { makeForgeProviderId } from "@shared/utils/forgeProviderIds";
import { forgeProviderRoles } from "@shared/utils/forgeProviderRoles";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Callout } from "@/components/ui/Callout";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import {
  ForgeProviderSelectorDropdown,
  type ForgeProviderOption,
} from "./ForgeProviderSelectorDropdown";
import { useBuiltinView } from "@/registry/builtinRendererRegistry";
import { ForgeIntegrationsTab } from "./ForgeIntegrationsTab";
import { SettingsLoadErrorBanner } from "./SettingsLoadErrorBanner";
import { SettingsSection } from "./SettingsSection";
import { SettingsActions, SettingsEmptyRow, SettingsGroup, SettingsRow } from "./SettingsGroup";
import { SettingsSwitchCard } from "./SettingsSwitchCard";
import { ForgeAuditLogViewer } from "./ForgeAuditLogViewer";
import { useSettingsTabValidation } from "./SettingsValidationRegistry";
import {
  SettingsDeepLinkHold,
  useHoldSettingsDeepLink,
  useSettingsDeepLink,
} from "./settingsDeepLink";
import { useTabLoad } from "@/hooks";
import { useResolvedForgeProvider } from "@/hooks/useResolvedForgeProvider";
import { useProjectStore } from "@/store";
import { forgeNotConnectedLabel, useRemoteHostName } from "@/hooks/useSettingsOwner";
import { ErrorRetryRow } from "@/components/Settings/auditLogParts";
import { logError } from "@/utils/logger";
import { isEnterToSubmit } from "@/lib/enterToSubmit";
import { pluralize } from "@/lib/pluralize";

const GENERAL_ID = "general";
// Settings search's credentials result, and its result for this page.
const TOKEN_LINK_ID = "forge-access-token";
const PAGE_LINK_ID = "tab-nav-code-forge";
const CREDENTIAL_RESULT_DISPLAY_MS = 5000;
/** The longest one provider-list read holds a waiting link, as long as the tab's load timeout. */
const PROVIDERS_HOLD_MS = 10_000;
const EXPORT_FEEDBACK_MS = 2000;

function searchWords(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * The one provider the search words name ("gitlab token"), or null when none or several
 * do. A name inside a longer one that also matches gives way to it, so "github
 * enterprise token" names GitHub Enterprise rather than both.
 */
export function providerNamedInQuery(
  query: string | null,
  options: readonly ForgeProviderOption[]
): string | null {
  const words = query ? ` ${searchWords(query)} ` : "";
  if (!words.trim()) return null;
  const named = options
    .map((option) => ({ id: option.id, name: ` ${searchWords(option.name)} ` }))
    .filter(({ name }) => name.trim() !== "" && words.includes(name));
  const [only, ...others] = named.filter(
    (match) => !named.some((other) => other !== match && other.name.includes(match.name))
  );
  return only && others.length === 0 ? only.id : null;
}

/**
 * Which subtab a link to provider credentials opens: the provider the search named,
 * else the one the active project routes to, else the provider already showing, else
 * the first that can run. General holds no credentials, so it's only the answer when
 * no provider is registered.
 */
export function forgeCredentialsSubtab(
  query: string | null,
  options: readonly ForgeProviderOption[],
  projectProviderId: string | null,
  current: string
): string {
  const named = providerNamedInQuery(query, options);
  if (named !== null) return named;
  if (projectProviderId !== null && options.some((option) => option.id === projectProviderId)) {
    return projectProviderId;
  }
  if (current !== GENERAL_ID) return current;
  return (options.find((option) => !option.unavailable) ?? options[0])?.id ?? GENERAL_ID;
}

interface CodeForgeSettingsTabProps {
  activeSubtab: string | null;
  onSubtabChange: (id: string) => void;
}

export function CodeForgeSettingsTab({ activeSubtab, onSubtabChange }: CodeForgeSettingsTabProps) {
  const [providers, setProviders] = useState<ForgeProviderEntry[]>([]);
  // Sequence overlapping fetches (initial load + provenance refetches): a reply is
  // kept only when it's newer than the list showing, so a slow older one can't
  // overwrite a newer list, and a newer read that fails doesn't discard an older
  // one's answer. Settings search keeps its own provider list the same way, so the
  // two agree on which providers exist.
  const providersIssuedRef = useRef(0);
  const providersShownRef = useRef(0);
  // Reads still out, each counted for at most PROVIDERS_HOLD_MS: a link to a
  // provider the list doesn't hold yet (enabled while Settings is open) waits for
  // them rather than landing on General, and a read that never answers can't hold it
  // for good.
  const [providersInFlight, setProvidersInFlight] = useState(0);
  const providersPending = providersInFlight > 0;

  const loadProviders = useCallback(async () => {
    providersIssuedRef.current += 1;
    const seq = providersIssuedRef.current;
    let counted = true;
    const release = () => {
      if (!counted) return;
      counted = false;
      setProvidersInFlight((n) => n - 1);
    };
    setProvidersInFlight((n) => n + 1);
    const holdTimer = setTimeout(release, PROVIDERS_HOLD_MS);
    try {
      const loaded = await window.electron.forge.getProviders();
      if (seq > providersShownRef.current) {
        providersShownRef.current = seq;
        setProviders(loaded);
      }
    } catch (err) {
      logError("Failed to load forge providers for CodeForgeSettingsTab", err);
      throw err;
    } finally {
      clearTimeout(holdTimer);
      release();
    }
  }, []);

  const { isLoading, loadError, retryAction } = useTabLoad({
    initialize: loadProviders,
    errorMessage: "Couldn't load forge providers",
    timeoutMessage: "Forge providers took too long to load.",
  });

  // Refetch on plugin enable/disable so the provider dropdown (and the
  // provider subtabs below) track the live forge registry, not a mount-time
  // snapshot — same broadcast PluginsTab follows.
  useEffect(() => {
    return window.electron.plugin.onProvenanceChanged(() => {
      void loadProviders().catch(() => {
        // useTabLoad owns initial-load errors; a failed live refresh keeps
        // the previous list rather than tearing down the tab.
      });
    });
  }, [loadProviders]);

  const [auditRecords, setAuditRecords] = useState<ForgeAuditRecord[]>([]);
  const [auditEnabled, setAuditEnabled] = useState(true);
  const [auditMaxRecords, setAuditMaxRecords] = useState(FORGE_AUDIT_DEFAULT_MAX_RECORDS);
  const [auditStats, setAuditStats] = useState<ForgeAuditStats | null>(null);
  const [auditLoading, setAuditLoading] = useState(true);
  const [auditExported, setAuditExported] = useState(false);
  const [showAuditClearConfirm, setShowAuditClearConfirm] = useState(false);
  // A failed read is not an empty log, and a failed export/clear is not silence.
  const [auditRecordsFailed, setAuditRecordsFailed] = useState(false);
  const [auditConfigFailed, setAuditConfigFailed] = useState(false);
  const [auditOpError, setAuditOpError] = useState<string | null>(null);
  const auditExportTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refreshAuditRecords = useCallback(async (): Promise<void> => {
    try {
      const [recordsResult, statsResult, configResult] = await Promise.allSettled([
        window.electron.forgeAudit.getRecords(),
        window.electron.forgeAudit.getStats(),
        window.electron.forgeAudit.getConfig(),
      ]);
      // Refresh is also the retry for a failed config read, so it re-reads that too.
      if (configResult.status === "fulfilled") {
        setAuditEnabled(configResult.value.enabled);
        setAuditMaxRecords(configResult.value.maxRecords);
        setAuditConfigFailed(false);
      } else {
        setAuditConfigFailed(true);
        logError("Failed to load forge audit config", configResult.reason);
      }
      if (recordsResult.status === "fulfilled") {
        setAuditRecords(recordsResult.value);
        setAuditRecordsFailed(false);
      } else {
        setAuditRecordsFailed(true);
        logError("Failed to load forge audit log", recordsResult.reason);
      }
      if (statsResult.status === "fulfilled") setAuditStats(statsResult.value);
      else logError("Failed to load forge audit stats", statsResult.reason);
    } catch (err) {
      logError("Failed to load forge audit log", err);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.allSettled([
      window.electron.forgeAudit.getConfig(),
      window.electron.forgeAudit.getRecords(),
      window.electron.forgeAudit.getStats(),
    ])
      .then(([cfgResult, recordsResult, statsResult]) => {
        if (cancelled) return;
        if (cfgResult.status === "fulfilled") {
          setAuditEnabled(cfgResult.value.enabled);
          setAuditMaxRecords(cfgResult.value.maxRecords);
        } else {
          setAuditConfigFailed(true);
          logError("Failed to load forge audit config", cfgResult.reason);
        }
        if (recordsResult.status === "fulfilled") {
          setAuditRecords(recordsResult.value);
        } else {
          setAuditRecordsFailed(true);
          logError("Failed to load forge audit log", recordsResult.reason);
        }
        if (statsResult.status === "fulfilled") {
          setAuditStats(statsResult.value);
        } else {
          logError("Failed to load forge audit stats", statsResult.reason);
        }
        setAuditLoading(false);
      })
      .catch((err) => {
        logError("Failed to load forge audit settings", err);
        if (!cancelled) setAuditLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    return () => {
      if (auditExportTimeoutRef.current) clearTimeout(auditExportTimeoutRef.current);
    };
  }, []);

  const handleAuditEnabledToggle = useCallback(async () => {
    try {
      const next = !auditEnabled;
      const cfg = await window.electron.forgeAudit.setEnabled(next);
      setAuditEnabled(cfg.enabled);
      setAuditMaxRecords(cfg.maxRecords);
      setAuditOpError(null);
    } catch (err) {
      logError("Failed to toggle forge audit log", err);
      setAuditOpError("Couldn't change recording");
    }
  }, [auditEnabled]);

  const handleAuditExport = useCallback(async (toExport: ForgeAuditRecord[]) => {
    try {
      const saved = await window.electron.forgeAudit.exportLog(toExport);
      setAuditOpError(null);
      if (saved) {
        setAuditExported(true);
        if (auditExportTimeoutRef.current) clearTimeout(auditExportTimeoutRef.current);
        auditExportTimeoutRef.current = setTimeout(
          () => setAuditExported(false),
          EXPORT_FEEDBACK_MS
        );
      }
    } catch (err) {
      logError("Failed to export forge audit log", err);
      setAuditOpError("Couldn't export the records");
    }
  }, []);

  const handleAuditClear = useCallback(async () => {
    try {
      await window.electron.forgeAudit.clearLog();
      setAuditOpError(null);
      setAuditRecords([]);
      setAuditStats((prev) =>
        prev ? { ...prev, anomalySignals: [], anomalySuppressed: true } : prev
      );
    } catch (err) {
      logError("Failed to clear forge audit log", err);
      setAuditOpError("Couldn't clear the log");
    } finally {
      setShowAuditClearConfirm(false);
    }
  }, []);

  const providerOptions = useMemo<ForgeProviderOption[]>(
    () =>
      providers.map((entry) => ({
        id: makeForgeProviderId(entry.pluginId, entry.contribution.id),
        name: entry.contribution.name,
        pluginId: entry.pluginId,
        unavailable: entry.unavailableReason !== undefined,
      })),
    [providers]
  );

  // Subtab resolution is provider-generic. A fresh open (no subtab yet)
  // defaults to the first provider that can run so the tab lands on something
  // configurable; a stale subtab (e.g. a deep-link to a provider whose plugin
  // was disabled — the provider list omits it) falls back to General, because
  // defaulting to a panel for an absent provider is exactly the "disable does
  // nothing" bug (#9304 follow-up) and General settings always exist.
  const isKnownSubtab =
    activeSubtab !== null &&
    (activeSubtab === GENERAL_ID || providerOptions.some((p) => p.id === activeSubtab));
  // A link from search lands on the provider it's about, so it waits for the provider
  // list, and for a credentials link the provider the active project routes to.
  const deepLink = useSettingsDeepLink();
  // A provider asked for by id (a search result for its tab) that the list doesn't
  // hold yet: neither General nor a provider shows until the first list arrives, or,
  // for a link still waiting to land, until a refresh in flight answers. Then the
  // stale-subtab fallback applies. A refresh with no link waiting keeps General up,
  // so a plugin toggle doesn't blank the page for a remembered stale id.
  const awaitingSubtab =
    activeSubtab !== null &&
    !isKnownSubtab &&
    (isLoading || (providersPending && deepLink.request !== null));
  const effectiveSubtab = isKnownSubtab
    ? (activeSubtab as string)
    : awaitingSubtab
      ? (activeSubtab as string)
      : activeSubtab !== null
        ? GENERAL_ID
        : ((providerOptions.find((p) => !p.unavailable) ?? providerOptions[0])?.id ?? GENERAL_ID);

  useSettingsTabValidation("code-forge", Boolean(loadError));

  const currentProjectId = useProjectStore((s) => s.currentProject?.id ?? null);
  const projectForge = useResolvedForgeProvider(currentProjectId);
  const credentialsLink = deepLink.sectionId === TOKEN_LINK_ID;
  const routing = isLoading || awaitingSubtab || (credentialsLink && projectForge.loading);
  // Routed once per link: a subtab picked while the provider's panel is still loading
  // in is the user's, not one to switch back. Kept by the link's identity, so a new
  // link to the same section routes afresh, and the same link shown again doesn't.
  const [routedLink, setRoutedLink] = useState<object | null>(null);
  const routed = deepLink.request !== null && routedLink === deepLink.request;
  const linkSubtab =
    routing || routed
      ? null
      : credentialsLink
        ? forgeCredentialsSubtab(
            deepLink.query,
            providerOptions,
            projectForge.providerId,
            effectiveSubtab
          )
        : deepLink.sectionId === PAGE_LINK_ID
          ? providerNamedInQuery(deepLink.query, providerOptions)
          : null;
  useHoldSettingsDeepLink(routing || (linkSubtab !== null && linkSubtab !== effectiveSubtab));
  useLayoutEffect(() => {
    if (linkSubtab === null) return;
    setRoutedLink(deepLink.request);
    if (linkSubtab !== effectiveSubtab) onSubtabChange(linkSubtab);
  }, [deepLink.request, linkSubtab, effectiveSubtab, onSubtabChange]);

  const isGeneral = effectiveSubtab === GENERAL_ID;
  const selectedEntry = !isGeneral
    ? providers.find((p) => makeForgeProviderId(p.pluginId, p.contribution.id) === effectiveSubtab)
    : null;

  return (
    <div className="space-y-8">
      {loadError && <SettingsLoadErrorBanner message={loadError} onRetry={retryAction} />}

      <ForgeProviderSelectorDropdown
        providerOptions={providerOptions}
        activeSubtab={effectiveSubtab}
        onSubtabChange={onSubtabChange}
      />

      {isGeneral && (
        <>
          <ForgeIntegrationsTab />
          <SettingsSection
            title="Forge audit log"
            description={`Each call Daintree makes to a forge provider, with arguments redacted, for tracing slow or failing providers. Keeps the last ${auditMaxRecords.toLocaleString()} calls on this machine.`}
          >
            <SettingsGroup>
              <SettingsSwitchCard
                id="forge-audit-enable"
                title="Record forge provider calls"
                subtitle="Turning this off stops new records; the ones below stay until cleared"
                isEnabled={auditEnabled}
                onChange={() => void handleAuditEnabledToggle()}
                disabled={auditConfigFailed}
                disabledReason="Couldn't read whether recording is on. Refresh the log below to try again."
              />
            </SettingsGroup>
            <ForgeAuditLogViewer
              records={auditRecords}
              loading={auditLoading}
              maxRecords={auditMaxRecords}
              anomalySignals={auditStats?.anomalySignals}
              anomalySuppressed={auditStats?.anomalySuppressed ?? true}
              onRefresh={refreshAuditRecords}
              onExport={handleAuditExport}
              onClear={() => setShowAuditClearConfirm(true)}
              exportFlashActive={auditExported}
              loadError={
                auditRecordsFailed ? (
                  <ErrorRetryRow
                    message="The forge audit log couldn't be read"
                    onRetry={() => void refreshAuditRecords()}
                  />
                ) : undefined
              }
              actionError={auditOpError}
            />
          </SettingsSection>
        </>
      )}

      {!isGeneral && selectedEntry && (
        <ProviderPanel
          providerId={makeForgeProviderId(selectedEntry.pluginId, selectedEntry.contribution.id)}
          entry={selectedEntry}
        />
      )}

      <ConfirmDialog
        isOpen={showAuditClearConfirm}
        variant="destructive"
        onConfirm={() => void handleAuditClear()}
        onClose={() => setShowAuditClearConfirm(false)}
        title="Clear forge audit log?"
        description={`This permanently deletes ${pluralize(auditRecords.length, "recorded forge call")} on this machine.${auditEnabled ? " New calls will still be recorded." : ""}`}
        confirmLabel="Clear audit log"
        zIndex="nested"
      />
    </div>
  );
}

/**
 * Body of a provider's settings. The selector above names the provider with its icon,
 * so the body opens straight on its sections rather than a second identity heading.
 * A provider-owned panel contributed via
 * `slots.settingsTab` wins (the slot resolves null while the owning plugin is
 * disabled, so disabling genuinely removes the plugin's settings interface);
 * otherwise the host renders the generic credential form built from the
 * provider's declared `credentialFields`.
 */
function ProviderPanel({ providerId, entry }: { providerId: string; entry: ForgeProviderEntry }) {
  const SlotView = useBuiltinView<Record<string, never>>(
    entry.contribution.slots?.settingsTab ?? ""
  );
  // Credentials for a provider that can never run would be saved for nothing.
  if (entry.unavailableReason) {
    return (
      <Callout severity="warning" title={`${entry.contribution.name} isn't available`}>
        {entry.unavailableReason}. It can't be picked as a default or project provider.
      </Callout>
    );
  }
  if (SlotView) {
    // The provider's own panel loads in on its first showing; a link waits for it.
    return (
      <Suspense fallback={<SettingsDeepLinkHold />}>
        <SlotView />
      </Suspense>
    );
  }
  return (
    <ProviderSettingsBody
      providerId={providerId}
      pluginId={entry.pluginId}
      contribution={entry.contribution}
    />
  );
}

interface ProviderSettingsBodyProps {
  providerId: string;
  pluginId: string;
  contribution: ForgeProviderContribution;
}

function ProviderSettingsBody({ providerId, pluginId, contribution }: ProviderSettingsBodyProps) {
  const credentialFields = contribution.credentialFields ?? [];
  const capabilities = contribution.capabilities;

  return (
    // `forge-access-token` is the stable anchor settings-search and the
    // token-recovery surfaces target — generic for any provider, regardless
    // of whether the provider ships its own settings slot or uses the host
    // credential form below.
    <div className="space-y-8" id="forge-access-token">
      {credentialFields.length > 0 ? (
        <GenericCredentialForm
          providerId={providerId}
          providerName={contribution.name}
          fields={credentialFields}
          roles={forgeProviderRoles(contribution)}
        />
      ) : (
        <SettingsSection title="Authentication">
          <SettingsGroup>
            <SettingsEmptyRow>
              {contribution.kind === "local"
                ? `${contribution.name} works locally, so there's nothing to sign in to`
                : `${contribution.name} needs no credentials`}
            </SettingsEmptyRow>
          </SettingsGroup>
        </SettingsSection>
      )}

      <SettingsSection title="Provider">
        <SettingsGroup>
          <SettingsRow
            label="Plugin"
            description={<span className="font-mono break-all">{pluginId}</span>}
          />
          {capabilities && capabilities.length > 0 && (
            <SettingsRow label="Supports" description={capabilities.join(", ")} />
          )}
        </SettingsGroup>
      </SettingsSection>
    </div>
  );
}

type CredentialField = NonNullable<ForgeProviderContribution["credentialFields"]>[number];

interface GenericCredentialFormProps {
  providerId: string;
  providerName: string;
  fields: CredentialField[];
  /** What the provider serves, which is what stops when its credentials go. */
  roles: readonly ForgeProviderRole[];
}

/**
 * What stops working once a provider's credentials are cleared, from the roles
 * it declares: an issues-only provider (Linear) leaves pull requests and pulse
 * with the code forge, so the confirmation must not claim they stop too.
 */
function clearedCredentialConsequence(
  providerName: string,
  roles: readonly ForgeProviderRole[]
): string {
  const issues = roles.includes("issues");
  const code = roles.includes("code");
  const what =
    issues && code
      ? "issues, pull requests and pulse data"
      : code
        ? "pull requests and pulse data"
        : "issues";
  return `Daintree's copy is deleted. ${providerName} ${what} stop until you add credentials again.`;
}

type CredentialResult = "success" | "error" | null;

function primaryFieldId(fields: CredentialField[]): string {
  const primary = fields.find((f) => f.type === "password") ?? fields[0];
  return primary?.id ?? "";
}

function GenericCredentialForm({
  providerId,
  providerName,
  fields,
  roles,
}: GenericCredentialFormProps) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [isSaving, setIsSaving] = useState(false);
  const [result, setResult] = useState<CredentialResult>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [hasCredential, setHasCredential] = useState(false);
  const [credentialKnown, setCredentialKnown] = useState(false);
  const [statusFailed, setStatusFailed] = useState(false);
  const [statusAttempt, setStatusAttempt] = useState(0);
  // Credentials belong to the host the window works on, and each host signs in on its own.
  const remoteHostName = useRemoteHostName();
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  // Synchronous in-flight guard: `isSaving` state updates are batched and the
  // re-render is deferred, so two rapid event dispatches could both pass an
  // `isSaving`-derived check before the first commit. The ref flips
  // synchronously, closing that double-submit window.
  const savingRef = useRef(false);
  const previousProviderIdRef = useRef(providerId);

  // Single effect keyed on providerId: reset form state and (re)load the
  // stored-credential status whenever the selected provider changes. Keeping
  // load + reset in one effect avoids the declaration-order suppression
  // bug from #4958.
  useEffect(() => {
    let cancelled = false;
    const providerChanged = previousProviderIdRef.current !== providerId;
    previousProviderIdRef.current = providerId;
    savingRef.current = false;
    if (providerChanged) {
      setValues({});
      setResult(null);
      setErrorMessage(null);
      setHasCredential(false);
      setCredentialKnown(false);
    }

    window.electron.forge
      .getCredentialStatus(providerId)
      .then((status) => {
        if (cancelled) return;
        setHasCredential(status.hasCredential);
        setCredentialKnown(true);
        setStatusFailed(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setStatusFailed(true);
        logError("Failed to load forge credential status", err);
      });

    return () => {
      cancelled = true;
    };
  }, [providerId, statusAttempt]);

  // Only a success fades. An error carries the fix and stays until the input changes.
  useEffect(() => {
    if (result !== "success") return;
    const timer = setTimeout(() => setResult(null), CREDENTIAL_RESULT_DISPLAY_MS);
    return () => clearTimeout(timer);
  }, [result]);

  const primaryId = primaryFieldId(fields);
  const canSave = !isSaving && !isClearing && (values[primaryId] ?? "").trim().length > 0;

  const handleSave = async () => {
    if (!canSave || savingRef.current) return;
    savingRef.current = true;
    setIsSaving(true);
    setResult(null);
    setErrorMessage(null);

    try {
      const trimmed: Record<string, string> = {};
      for (const field of fields) {
        trimmed[field.id] = (values[field.id] ?? "").trim();
      }
      const validation = await window.electron.forge.setCredential(providerId, trimmed);
      if (validation.valid) {
        setValues({});
        setResult("success");
        setHasCredential(true);
      } else {
        setResult("error");
        setErrorMessage(validation.error || "Invalid credentials");
      }
    } catch (error) {
      logError("Failed to save forge credentials", error);
      setResult("error");
      setErrorMessage("Couldn't save credentials");
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  };

  const handleClear = async () => {
    setConfirmingClear(false);
    // Save and Clear share one synchronous guard, so the final credential never
    // depends on which of two overlapping writes lands last.
    if (savingRef.current) return;
    savingRef.current = true;
    setIsClearing(true);
    try {
      await window.electron.forge.clearCredential(providerId);
      setValues({});
      setResult(null);
      setErrorMessage(null);
      setHasCredential(false);
    } catch (error) {
      logError("Failed to clear forge credentials", error);
      setResult("error");
      setErrorMessage("Couldn't clear credentials");
    } finally {
      savingRef.current = false;
      setIsClearing(false);
    }
  };

  return (
    <div data-testid="forge-credential-form">
      <SettingsSection
        title="Authentication"
        description={`Credentials are validated against ${providerName} before they're saved`}
      >
        <SettingsGroup>
          {statusFailed && !credentialKnown && (
            <SettingsRow
              label="Status"
              description="Couldn't read whether credentials are saved"
              control={
                <Button variant="outline" size="sm" onClick={() => setStatusAttempt((n) => n + 1)}>
                  Retry
                </Button>
              }
            />
          )}
          {credentialKnown && (
            <SettingsRow
              label="Status"
              control={
                <span className="flex items-center gap-1 text-xs text-text-secondary">
                  {hasCredential && <Check className="w-3 h-3" aria-hidden="true" />}
                  {remoteHostName === null
                    ? hasCredential
                      ? "Credentials saved"
                      : "No credentials saved"
                    : hasCredential
                      ? `Connected on ${remoteHostName}`
                      : forgeNotConnectedLabel(providerName, remoteHostName)}
                </span>
              }
            />
          )}
          {fields.map((field) => (
            <SettingsRow
              key={field.id}
              label={field.label}
              description={field.helpText}
              layout="stacked"
              error={
                result === "error" && field.id === primaryId ? (
                  <span role="alert">{errorMessage || "Couldn't save credentials"}</span>
                ) : undefined
              }
              control={({ descriptionId }) => (
                <Input
                  id={`forge-cred-${field.id}`}
                  type={field.type === "password" ? "password" : "text"}
                  value={values[field.id] ?? ""}
                  onChange={(e) => {
                    setValues((prev) => ({ ...prev, [field.id]: e.target.value }));
                    if (result === "error") {
                      setResult(null);
                      setErrorMessage(null);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (!isEnterToSubmit(e)) return;
                    e.preventDefault();
                    void handleSave();
                  }}
                  placeholder={field.placeholder}
                  aria-label={field.label}
                  aria-describedby={descriptionId}
                  aria-invalid={result === "error" && field.id === primaryId ? true : undefined}
                  autoComplete={field.type === "password" ? "new-password" : "off"}
                  disabled={isSaving}
                />
              )}
            />
          ))}
          <SettingsActions
            status={
              result === "success" ? (
                <span className="flex items-center gap-1">
                  <Check className="w-3 h-3" aria-hidden="true" />
                  Checked and saved
                </span>
              ) : null
            }
          >
            <Button
              variant="contrast"
              onClick={handleSave}
              disabled={!canSave}
              loading={isSaving}
              size="sm"
              aria-label="Save credentials"
            >
              Save
            </Button>
          </SettingsActions>
        </SettingsGroup>
        {/* Unknown still offers Clear: a stored credential that can't be read must stay removable. */}
        {(hasCredential || (statusFailed && !credentialKnown)) && (
          <SettingsGroup>
            <SettingsRow
              label="Stored credentials"
              description={`Clearing removes Daintree's copy; ${providerName} features stop until you add them again`}
              control={
                <Button
                  onClick={() => setConfirmingClear(true)}
                  disabled={isSaving}
                  loading={isClearing}
                  variant="ghost-danger"
                  size="sm"
                  aria-label="Clear credentials"
                >
                  Clear credentials
                </Button>
              }
            />
          </SettingsGroup>
        )}
      </SettingsSection>
      <ConfirmDialog
        isOpen={confirmingClear}
        variant="destructive"
        onConfirm={() => void handleClear()}
        onClose={() => setConfirmingClear(false)}
        title={`Clear ${providerName} credentials?`}
        description={clearedCredentialConsequence(providerName, roles)}
        confirmLabel="Clear credentials"
        zIndex="nested"
      />
    </div>
  );
}
