import { useState, useEffect } from "react";
import {
  Button,
  Callout,
  ConfirmDialog,
  Icon,
  Input,
  SettingsActions,
  SettingsGroup,
  SettingsRow,
  SettingsSection,
} from "@daintreehq/plugin-ui";
import { useGitHubConfigStore } from "../stores/githubConfigStore";
import { useGitHubTokenRejected } from "../hooks/useGitHubTokenRejected";
import { actionService } from "@/services/ActionService";
import { BUILTIN_GITHUB_PROVIDER_ID } from "@shared/utils/forgeProviderIds";
import type { GitHubTokenValidation } from "../../shared/types.js";
import { GITHUB_REQUIRED_SCOPES } from "../../shared/credentialScopes.js";
import {
  GITHUB_COM_HOST,
  newFineGrainedTokenUrl,
  newClassicTokenUrl,
} from "../../shared/githubHost.js";
import {
  GitHubCliImportDetails,
  describeImportFailure,
  useGitHubCliAvailable,
} from "./GitHubCliImport";
import { GitHubEnterpriseSection } from "./GitHubEnterpriseSection";
import {
  GhCliSignInConfirm,
  GhCliSignInRow,
  useGhCliSignIn,
} from "./GitHubCliSignIn";
import { useSettingsTabValidation } from "@/components/Settings/SettingsValidationRegistry";
import { useTabLoad } from "@/hooks";
import { useRemoteHostName } from "@/hooks/useSettingsOwner";
import { logError } from "@/utils/logger";
import { isEnterToSubmit } from "@/lib/enterToSubmit";

type ValidationResult =
  "success" | "error" | "test-success" | "test-error" | null;

// Holds no token — main discards it after validating — so it is safe to keep
// in component state.
interface CliImportPreview {
  account: string;
  scopes: string[];
  missingScopes: string[];
  replacesToken: boolean;
}

type CliImportPhase = "idle" | "previewing" | "confirming" | "committing";

const SCOPE_DESCRIPTIONS: Record<
  (typeof GITHUB_REQUIRED_SCOPES)[number],
  string
> = {
  repo: "read repository data",
  "read:org": "see private repos in your organizations",
};

export function GitHubSettingsTab() {
  // The token is this computer's, even in a window attached to another host:
  // that host's GitHub requests are made here with it (#18513). Only the gh
  // sign-in below is the host's, for the agents in its terminals.
  const remoteHostName = useRemoteHostName();
  const tokenRejected = useGitHubTokenRejected();
  const {
    config: githubConfig,
    error: storeError,
    initialize,
    refresh,
    updateConfig,
  } = useGitHubConfigStore();
  const [githubToken, setGithubToken] = useState("");
  const [isValidating, setIsValidating] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [validationResult, setValidationResult] =
    useState<ValidationResult>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // The probe asks the window's host about its gh, but the import runs on this
  // computer, so a remote window offers it and the import reports a missing gh.
  const isGhAvailable = useGitHubCliAvailable() || remoteHostName !== null;
  const [isClearing, setIsClearing] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [cliImportPhase, setCliImportPhase] = useState<CliImportPhase>("idle");
  // Kept after the dialog closes so its exit animation still shows what was
  // confirmed; replaced by the next preview.
  const [cliImportPreview, setCliImportPreview] =
    useState<CliImportPreview | null>(null);
  // Unlike validation feedback this doesn't clear on a timer: it carries the
  // fix (e.g. "Run gh auth login"), which a user may still be reading.
  const [cliImportError, setCliImportError] = useState<string | null>(null);
  const isImporting = cliImportPhase !== "idle";
  const machine = remoteHostName ?? "this machine";
  const ghSignIn = useGhCliSignIn(GITHUB_COM_HOST, machine);

  // initialize() is singleflight via the store's `initPromise` — calling it
  // again on retry returns the hung promise. refresh() always issues a fresh
  // IPC, so retry routes through it (see useTabLoad jsdoc). The store catches
  // load failures internally and surfaces them via its `error` field; the hook
  // only needs to watch for the timeout case.
  const { loadError: timeoutError, retryAction } = useTabLoad({
    initialize,
    retry: refresh,
    timeoutMessage: "GitHub settings took too long to load.",
  });
  const loadError = timeoutError ?? storeError;

  // Only a success fades. An error carries the fix, so it stays until the token changes.
  useEffect(() => {
    if (validationResult !== "success" && validationResult !== "test-success")
      return;
    const timer = setTimeout(() => setValidationResult(null), 5000);
    return () => clearTimeout(timer);
  }, [validationResult]);

  const handleTokenChange = (next: string) => {
    setGithubToken(next);
    ghSignIn.clearOutcome();
    // A result belongs to the token it was produced for.
    if (validationResult !== null) {
      setValidationResult(null);
      setErrorMessage(null);
    }
  };

  const handleSaveToken = async () => {
    if (!githubToken.trim()) return;

    setIsValidating(true);
    setValidationResult(null);
    setErrorMessage(null);

    try {
      const token = githubToken.trim();
      const ghTicket = await ghSignIn.capture(token);
      // The host's forge credential surface validates against GitHub before
      // persisting and delivers the token to the live provider impl.
      const validation = await window.electron.forge.setCredential(
        BUILTIN_GITHUB_PROVIDER_ID,
        {
          token,
        },
      );
      if (validation.valid) {
        setGithubToken("");
        setValidationResult("success");
        updateConfig({
          hasToken: true,
          ...(validation.account ? { username: validation.account } : {}),
        });
        void actionService.dispatch("worktree.refresh", undefined, {
          source: "user",
        });
        // After the save's own feedback: gh's result never holds or undoes it.
        void ghSignIn.afterSave(ghTicket, validation.account);
      } else {
        setValidationResult("error");
        setErrorMessage(validation.error || "Invalid token");
      }
    } catch (error) {
      logError("Failed to save GitHub token", error);
      setValidationResult("error");
      setErrorMessage("Couldn't save token");
    } finally {
      setIsValidating(false);
    }
  };

  const handleClearToken = async () => {
    setConfirmingClear(false);
    setIsClearing(true);
    try {
      await window.electron.forge.clearCredential(BUILTIN_GITHUB_PROVIDER_ID);
      updateConfig({ hasToken: false });
      ghSignIn.supersede();
      setValidationResult(null);
      setErrorMessage(null);
    } catch (error) {
      logError("Failed to clear GitHub token", error);
      setValidationResult("error");
      setErrorMessage("Couldn't clear token");
    } finally {
      setIsClearing(false);
    }
  };

  const handleTestToken = async () => {
    if (!githubToken.trim()) return;

    setIsTesting(true);
    setValidationResult(null);
    setErrorMessage(null);

    try {
      const result = await actionService.dispatch<GitHubTokenValidation>(
        "forge.validateToken",
        // `providerId` is required by the action schema; the GitHub tab is
        // GitHub-pinned by design, so the test always validates against
        // GitHub regardless of the stored default forge (#9985).
        { providerId: BUILTIN_GITHUB_PROVIDER_ID, token: githubToken.trim() },
        { source: "user" },
      );
      if (!result.ok) {
        throw new Error(result.error.message);
      }
      const validation = result.result;
      setValidationResult(validation.valid ? "test-success" : "test-error");
      if (!validation.valid) {
        setErrorMessage(validation.error || "Invalid token");
      }
    } catch (error) {
      logError("Failed to test GitHub token", error);
      setValidationResult("test-error");
      setErrorMessage("Couldn't validate token");
    } finally {
      setIsTesting(false);
    }
  };

  const openTokenPage = (url: string) => {
    void actionService.dispatch(
      "system.openExternal",
      { url },
      { source: "user" },
    );
  };

  // Reading gh's token can raise an OS keychain prompt, so the preview runs
  // only from this click — never on mount.
  const handlePreviewCliImport = async () => {
    setCliImportError(null);
    // A fresh "Token saved" must restart its own clear timer rather than
    // inherit one still running from an earlier save.
    setValidationResult(null);
    setErrorMessage(null);
    setCliImportPhase("previewing");
    try {
      const preview = await window.electron.forge.previewCredentialImport(
        BUILTIN_GITHUB_PROVIDER_ID,
      );
      if (preview.unavailable) {
        setCliImportPhase("idle");
        setCliImportError(describeImportFailure(preview.reason));
        return;
      }
      setCliImportPreview({
        account: preview.account,
        scopes: preview.scopes,
        missingScopes: preview.missingScopes,
        replacesToken: Boolean(githubConfig?.hasToken),
      });
      setCliImportPhase("confirming");
    } catch (error) {
      logError("Failed to preview GitHub CLI token import", error);
      setCliImportPhase("idle");
      setCliImportError("Couldn't read the GitHub CLI token.");
    }
  };

  const handleConfirmCliImport = async () => {
    if (cliImportPhase !== "confirming" || !cliImportPreview) return;
    setCliImportPhase("committing");
    try {
      const result = await window.electron.forge.commitCredentialImport(
        BUILTIN_GITHUB_PROVIDER_ID,
        { account: cliImportPreview.account },
      );
      setCliImportPhase("idle");
      if (result.unavailable) {
        setCliImportError(describeImportFailure(result.reason));
        return;
      }
      // An imported token is a saved token: same confirmation, and the
      // connected line above names the account it belongs to.
      ghSignIn.supersede();
      setGithubToken("");
      setErrorMessage(null);
      setValidationResult("success");
      updateConfig({
        hasToken: true,
        username: result.account,
        scopes: result.scopes,
      });
      void actionService.dispatch("worktree.refresh", undefined, {
        source: "user",
      });
    } catch (error) {
      logError("Failed to import GitHub CLI token", error);
      setCliImportPhase("idle");
      setCliImportError("Couldn't save the imported token.");
    }
  };

  useSettingsTabValidation("code-forge", Boolean(loadError));

  const tokenError =
    validationResult === "error" || validationResult === "test-error"
      ? errorMessage || "Invalid token"
      : undefined;

  const tokenStatus =
    validationResult === "success" ? (
      <span className="flex items-center gap-1">
        <Icon name="circle-check" className="w-3 h-3 shrink-0" />
        Checked and saved
      </span>
    ) : validationResult === "test-success" ? (
      <span className="flex items-center gap-1">
        <Icon name="check" className="w-3 h-3 shrink-0" />
        Token works — not saved yet
      </span>
    ) : tokenError ? (
      // Shown on the field; repeated here only so the live region announces it.
      <span className="sr-only">{tokenError}</span>
    ) : null;

  return (
    <div className="space-y-8">
      {loadError && (
        <Callout
          severity="error"
          role="alert"
          action={
            <Button variant="outline" size="sm" onClick={retryAction}>
              Retry
            </Button>
          }
        >
          <p className="select-text">{loadError}</p>
        </Callout>
      )}

      <SettingsSection
        id="github-token"
        title="Authentication"
        description="Used for repository statistics, issue and PR detection, and linking worktrees to GitHub. Daintree keeps its own copy, so forge features don't depend on the gh CLI."
      >
        <SettingsGroup>
          {githubConfig && (
            <SettingsRow
              label="Status"
              control={
                <span className="flex items-center gap-1 text-xs text-text-secondary">
                  {githubConfig.hasToken &&
                    (tokenRejected ? (
                      <Icon
                        name="alert-triangle"
                        className="w-3 h-3 shrink-0 text-status-warning"
                      />
                    ) : (
                      <Icon name="check" className="w-3 h-3" />
                    ))}
                  {!githubConfig.hasToken
                    ? "No token saved"
                    : `${tokenRejected ? "GitHub rejected the token" : "Token saved"}${
                        githubConfig.username
                          ? ` for @${githubConfig.username}`
                          : ""
                      }`}
                </span>
              }
            />
          )}
          <SettingsRow
            label="Personal access token"
            description="Test checks a token without saving it; Save checks it, then stores it"
            layout="stacked"
            disabled={isValidating || isTesting || isImporting}
            error={tokenError}
            control={({ labelId, descriptionId, disabled: rowDisabled }) => (
              <div className="relative">
                <Input
                  type="password"
                  value={githubToken}
                  onValueChange={handleTokenChange}
                  onKeyDown={(e) => {
                    if (!isEnterToSubmit(e)) return;
                    e.preventDefault();
                    if (isTesting || isValidating || isClearing || isImporting)
                      return;
                    void handleSaveToken();
                  }}
                  placeholder={
                    githubConfig?.hasToken
                      ? "Enter new token to replace"
                      : "ghp_... or github_pat_..."
                  }
                  aria-label="GitHub personal access token"
                  aria-labelledby={labelId}
                  aria-describedby={descriptionId}
                  aria-invalid={tokenError ? true : undefined}
                  invalid={Boolean(tokenError)}
                  autoComplete="new-password"
                  disabled={rowDisabled}
                  className="w-full"
                />
              </div>
            )}
          />
          <GhCliSignInRow
            signIn={ghSignIn}
            machine={machine}
            disabled={isValidating || isTesting || isImporting}
          />
          <SettingsActions
            status={
              tokenStatus || ghSignIn.status ? (
                <div>
                  {tokenStatus}
                  {ghSignIn.status}
                </div>
              ) : null
            }
          >
            <Button
              onClick={handleTestToken}
              disabled={
                isValidating || isClearing || isImporting || !githubToken.trim()
              }
              loading={isTesting}
              variant="outline"
              size="sm"
              aria-label="Test token"
              icon="flask"
            >
              Test
            </Button>
            <Button
              onClick={handleSaveToken}
              disabled={
                isTesting || isClearing || isImporting || !githubToken.trim()
              }
              loading={isValidating}
              variant="contrast"
              size="sm"
              aria-label="Save token"
            >
              Save
            </Button>
          </SettingsActions>
        </SettingsGroup>

        <SettingsGroup>
          <SettingsRow
            label="Get a token"
            description={
              <>
                {isGhAvailable
                  ? "Import the token the GitHub CLI already holds, or create one on GitHub with Daintree's permissions preselected. "
                  : "Opens GitHub in your browser with Daintree's permissions preselected. "}
                A fine-grained token is limited to one owner and the
                repositories you pick; a classic token spans organizations and
                needs{" "}
                {GITHUB_REQUIRED_SCOPES.map((scope, index) => (
                  <span key={scope}>
                    {index > 0 && " and "}
                    <code className="font-mono text-text-primary">
                      {scope}
                    </code>{" "}
                    to {SCOPE_DESCRIPTIONS[scope]}
                  </span>
                ))}
                .
              </>
            }
            error={
              cliImportError ? (
                <span role="alert" className="select-text">
                  {cliImportError}
                </span>
              ) : undefined
            }
            layout="stacked"
            control={
              <div className="flex flex-wrap gap-2">
                {isGhAvailable && (
                  <Button
                    onClick={handlePreviewCliImport}
                    disabled={
                      isValidating ||
                      isTesting ||
                      isClearing ||
                      cliImportPhase === "committing"
                    }
                    loading={cliImportPhase === "previewing"}
                    variant="outline"
                    size="sm"
                    icon="import"
                  >
                    Import from GitHub CLI
                  </Button>
                )}
                <Button
                  onClick={() => openTokenPage(newFineGrainedTokenUrl())}
                  variant="outline"
                  size="sm"
                  icon="external-link"
                >
                  Create fine-grained token
                </Button>
                <Button
                  onClick={() =>
                    openTokenPage(
                      newClassicTokenUrl(
                        GITHUB_COM_HOST,
                        GITHUB_REQUIRED_SCOPES,
                      ),
                    )
                  }
                  variant="outline"
                  size="sm"
                  icon="external-link"
                >
                  Create classic token
                </Button>
              </div>
            }
          />
        </SettingsGroup>

        {githubConfig?.hasToken && (
          <SettingsGroup>
            <SettingsRow
              label="Stored token"
              description="Clearing removes Daintree's copy; forge features stop until you add another token"
              control={
                <Button
                  onClick={() => setConfirmingClear(true)}
                  disabled={isValidating || isTesting || isImporting}
                  loading={isClearing}
                  variant="ghost-danger"
                  size="sm"
                  aria-label="Clear token"
                >
                  Clear token
                </Button>
              }
            />
          </SettingsGroup>
        )}
      </SettingsSection>

      <GitHubEnterpriseSection
        isGhAvailable={isGhAvailable}
        onTokenChanged={() => void refresh()}
      />

      {/* `nested`: this tab renders inside the Settings modal. */}
      <ConfirmDialog
        open={confirmingClear}
        variant="destructive"
        onConfirm={() => void handleClearToken()}
        onClose={() => setConfirmingClear(false)}
        title="Clear the GitHub token?"
        description="Daintree's copy is deleted. Issues, pull requests and repository stats stop until you add a token again."
        confirmLabel="Clear token"
        layer="nested"
      />

      <GhCliSignInConfirm signIn={ghSignIn} machine={machine} />

      <ConfirmDialog
        open={
          cliImportPhase === "confirming" || cliImportPhase === "committing"
        }
        onClose={() => setCliImportPhase("idle")}
        title={`Import token for @${cliImportPreview?.account ?? ""}?`}
        description="Daintree saves its own copy of the token the GitHub CLI holds for this account, stored in plain text in Daintree's settings."
        confirmLabel="Import token"
        onConfirm={handleConfirmCliImport}
        loading={cliImportPhase === "committing"}
        variant="default"
        layer="nested"
      >
        {cliImportPreview && (
          <GitHubCliImportDetails
            scopes={cliImportPreview.scopes}
            missingScopes={cliImportPreview.missingScopes}
            replacesToken={cliImportPreview.replacesToken}
          />
        )}
      </ConfirmDialog>
    </div>
  );
}
