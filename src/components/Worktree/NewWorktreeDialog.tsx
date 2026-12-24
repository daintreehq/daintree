import {
  useState,
  useEffect,
  useRef,
  useMemo,
  useCallback,
  useId,
  useSyncExternalStore,
  Fragment,
} from "react";
import { Callout } from "@/components/ui/Callout";
import { InlineError } from "@/components/ui/field";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@/components/ui/button";
import { KbdChord } from "@/components/ui/Kbd";
import { ARIA_DISABLED_CLASSES } from "@/components/ui/ariaDisabled";
import { AppDialog } from "@/components/ui/AppDialog";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useUnsavedChanges } from "@/hooks/useUnsavedChanges";
import {
  useDohertyGate,
  useSkeletonDisplayFloor,
  useSkeletonGate,
} from "@/hooks/useDeferredLoading";
import { UI_SKELETON_FLOOR_MS } from "@/lib/animationUtils";
import { FolderGit2, GitBranch } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { Skeleton, SkeletonBone } from "@/components/ui/Skeleton";
import type { BranchInfo, CreateWorktreeOptions } from "@/types/electron";
import type { TerminalRecipe } from "@/types";
import type { Issue, PR } from "@shared/types/forge";

import { worktreeClient, forgeClient } from "@/clients";
import { actionService } from "@/services/ActionService";
import { usePreferencesStore } from "@/store/preferencesStore";
import { notify } from "@/lib/notify";
import { UNDO_TOAST_DURATION_MS } from "@/lib/undoToast";
import { isUnknownOutcomeError } from "@/utils/resolveUnknownOutcome";
import { patchIssueAssigneeCache } from "@/lib/forgeResourceCache";
import { usableEnvironmentKeys } from "@/lib/resourceEnvironments";
import { systemClient } from "@/clients/systemClient";
import { useRecipeStore } from "@/store/recipeStore";
import { notifyRecipeSpawnFailures } from "@/utils/recipeNotify";
import { useAnnouncerStore } from "@/store/accessibilityAnnouncerStore";
import { logError } from "@/utils/logger";
import { buildSourcePrOptions, findUnambiguousPrRemoteBranch } from "@/utils/prWorktreeSource";
import { useProjectStore } from "@/store/projectStore";
import { useWorktreeSelectionStore, type PendingCreationDraft } from "@/store/worktreeStore";
import { usePanelStore } from "@/store/panelStore";

import { useWorktreeStore } from "@/hooks/useWorktreeStore";
import { isHostWindows } from "@/hooks/useHostPlatform";
import { useResolvedForgeProvider } from "@/hooks/useResolvedForgeProvider";
import { linkProviderIssue } from "@/utils/linkProviderIssue";
import { recipeIssueContextFromIssue, type RecipeContext } from "@/utils/recipeVariables";
import { useNewWorktreeProjectSettings } from "./hooks/useNewWorktreeProjectSettings";
import { useBranchInput } from "./hooks/useBranchInput";
import { useBranchValidation } from "./hooks/useBranchValidation";
import { useBranchPicker } from "./hooks/useBranchPicker";
import {
  deriveDefaultBaseBranch,
  type BranchOption,
  type BranchWorktreeRef,
} from "./branchPickerUtils";
import { usePrefixPicker } from "./hooks/usePrefixPicker";
import {
  useRecipePicker,
  resolveEligibleDefaultRecipeId,
  isStartingLayoutRecipe,
  CLONE_LAYOUT_ID,
} from "./hooks/useRecipePicker";
import { useWorktreeFormErrors, type ErrorField } from "./hooks/useWorktreeFormErrors";
import { useWorktreeFormValidation } from "./hooks/useWorktreeFormValidation";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import { isInRepoRecipeId } from "@shared/utils/recipeFilename";
import { isPluginRecipe } from "@shared/types/project";
import { recipeTerminalsStartAgent, spawnPanelsFromRecipe } from "./panelSpawning";
import {
  notifyAgentNotStarted,
  runAgentLayoutWhenReady,
  startFirstAgentWhenReady,
  type FirstAgentLaunch,
} from "./worktreeAgentLaunch";
import { useFirstAgentOptions } from "./hooks/useFirstAgentOptions";
import { useIssuePromptContext } from "./hooks/useIssuePromptContext";
import { composeIssueFirstPrompt, issuePromptRef } from "./issuePromptContext";
import { Textarea } from "@/components/ui/textarea";
import { LazyWorktreePlacementRow } from "@/components/Hosts/Overview/LazyHostOverviewParts";
import { canOfferResourceBoxHandoff } from "@/components/Hosts/resourceHostHandoff";
import { openCreatedWorktreeOnMachine } from "./openCreatedWorktreeOnMachine";
import type {
  CloudMachineCommit,
  PlacementCommit,
  PlacementDraft,
} from "@/components/Hosts/Overview/WorktreePlacementRow";
import { startCloudWorktreePlacement } from "@/components/Hosts/cloudWorktreePlacement";

import {
  PrHeader,
  IssueLinkerView,
  AssignIssueToggle,
  BranchModeControl,
  BranchSummary,
  BaseBranchCombobox,
  ExistingBranchPicker,
  NewBranchInput,
  BranchResolvedHint,
  WorktreePathPicker,
  PathResolvedHint,
  EnvironmentRadioGroup,
  EnvironmentHint,
  OpenOnMachineToggle,
  RecipePickerPopover,
  AgentPickerPopover,
  IssuePromptToggle,
  type RecipeOption,
  FormGrid,
  FormSection,
  FormRow,
  HINT_CELL,
} from "./views";

type BranchMode = "new" | "existing";

const setupList = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

const branchListCache = new Map<string, BranchInfo[]>();

/** The branch area while the list loads: held space, the skeleton, or the form. */
type BranchBody = "reserve" | "skeleton" | "form";

export function clearBranchListCache(): void {
  branchListCache.clear();
}

/**
 * Whether the host takes `path` as written rather than resolving it against a
 * directory the renderer can't see. On Windows that means a drive or a UNC
 * share: a rooted `\dir` lands on whichever drive the host process is on.
 */
function isHostAbsolutePath(path: string): boolean {
  if (!isHostWindows()) return path.startsWith("/");
  return /^[A-Za-z]:[\\/]/.test(path) || /^[\\/]{2}[^\\/]/.test(path);
}

const noopSubscribe = () => () => {};

function useCloneStartsAgent(active: boolean, worktreeId: string | null): boolean {
  return useSyncExternalStore(active ? usePanelStore.subscribe : noopSubscribe, () => {
    if (!active || !worktreeId) return false;
    try {
      return recipeTerminalsStartAgent(
        useRecipeStore.getState().generateRecipeFromActiveTerminals(worktreeId)
      );
    } catch {
      return false;
    }
  });
}

interface NewWorktreeDialogProps {
  isOpen: boolean;
  onClose: () => void;
  rootPath: string;
  onWorktreeCreated?: (worktreeId: string) => void;
  initialIssue?: Issue | null;
  initialPR?: PR | null;
  initialRecipeId?: string | null;
  /** A failed creation's request, which a Retry reopens the dialog with. */
  restoreDraft?: PendingCreationDraft | null;
}

export function NewWorktreeDialog({
  isOpen,
  onClose,
  rootPath,
  onWorktreeCreated,
  initialIssue,
  initialPR,
  initialRecipeId,
  restoreDraft,
}: NewWorktreeDialogProps) {
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [loading, setLoading] = useState(false);
  // Whether this opening's bootstrap has run. It sets `loading` a commit after
  // the dialog opens, so until then a cold open can't read it.
  const [bootstrapRan, setBootstrapRan] = useState(false);
  // Whether this opening has shown the form: a refetch keeps it up rather than
  // blanking it for the onset gate.
  const [formShown, setFormShown] = useState(false);
  // What the body last showed while open, held through AppDialog's exit.
  const [lastBranchBody, setLastBranchBody] = useState<BranchBody>("form");
  // A failed branch list is a load state, not a field the user got wrong: it
  // holds until the list loads, whatever else is edited.
  const [branchLoadError, setBranchLoadError] = useState<string | null>(null);
  const [branchLoadAttempt, setBranchLoadAttempt] = useState(0);
  const [baseBranch, setBaseBranch] = useState("");
  const [prBranchResolved, setPrBranchResolved] = useState<boolean | null>(null);
  const [branchMode, setBranchMode] = useState<BranchMode>("new");
  const [selectedExistingBranch, setSelectedExistingBranch] = useState<string | null>(null);
  const [recentBranchNames, setRecentBranchNames] = useState<string[]>([]);
  const [worktreeMode, setWorktreeMode] = useState<string>("local");
  // The environment whose machine the worktree is to open on, so the choice
  // never carries over to another environment however the pick changes.
  const [openOnMachineFor, setOpenOnMachineFor] = useState<string | null>(null);
  const isCreatingRef = useRef(false);
  const baseBranchTouchedRef = useRef(false);
  // Set once the bootstrap has run for this open, so a Retry refetches the
  // branch list without throwing away the mode, branch and environment picked.
  const bootstrappedRef = useRef(false);

  const { errors, setValidationError, clearErrors, markTouched, resetErrors } =
    useWorktreeFormErrors();

  const assignWorktreeToSelf = usePreferencesStore((s) => s.assignWorktreeToSelf);
  const setAssignWorktreeToSelf = usePreferencesStore((s) => s.setAssignWorktreeToSelf);
  const includeIssueInFirstPrompt = usePreferencesStore((s) => s.includeIssueInFirstPrompt);
  const setIncludeIssueInFirstPrompt = usePreferencesStore((s) => s.setIncludeIssueInFirstPrompt);
  // Issue and bare creates each remember their own setup. The mode is how the
  // dialog was opened, not whether an issue gets linked inside it — for a
  // Retry, how the failed request's dialog was opened.
  const isIssueCreate = restoreDraft ? restoreDraft.openedForIssue === true : Boolean(initialIssue);
  const lastSelectedWorktreeRecipeIdByProject = usePreferencesStore((s) =>
    isIssueCreate
      ? s.lastSelectedIssueWorktreeRecipeIdByProject
      : s.lastSelectedWorktreeRecipeIdByProject
  );
  const setLastSelectedWorktreeRecipeIdByProject = usePreferencesStore((s) =>
    isIssueCreate
      ? s.setLastSelectedIssueWorktreeRecipeIdByProject
      : s.setLastSelectedWorktreeRecipeIdByProject
  );
  const lastSelectedWorktreeAgentIdByProject = usePreferencesStore((s) =>
    isIssueCreate
      ? s.lastSelectedIssueWorktreeAgentIdByProject
      : s.lastSelectedWorktreeAgentIdByProject
  );
  const setLastSelectedWorktreeAgentIdByProject = usePreferencesStore((s) =>
    isIssueCreate
      ? s.setLastSelectedIssueWorktreeAgentIdByProject
      : s.setLastSelectedWorktreeAgentIdByProject
  );
  // Flattened to `[branch, id, name] x N` so the selector stays shallow-comparable
  // while still carrying the owning worktree's identity. One source for both the
  // base picker's "in use" badge and the existing picker's exclusion rule.
  const worktreeBranchEntries = useWorktreeStore(
    useShallow((s) => {
      const entries: string[] = [];
      for (const wt of s.worktrees.values()) {
        if (wt.branch) entries.push(wt.branch, wt.id, wt.name);
      }
      return entries;
    })
  );

  const worktreeByBranch = useMemo(() => {
    const map = new Map<string, BranchWorktreeRef>();
    for (let i = 0; i < worktreeBranchEntries.length; i += 3) {
      map.set(worktreeBranchEntries[i]!, {
        id: worktreeBranchEntries[i + 1]!,
        name: worktreeBranchEntries[i + 2]!,
      });
    }
    return map;
  }, [worktreeBranchEntries]);
  const recipes = useRecipeStore((s) => s.recipes);
  const runRecipeWithResults = useRecipeStore((s) => s.runRecipeWithResults);
  const currentProject = useProjectStore((s) => s.currentProject);
  const projectId = currentProject?.id ?? "";
  const lastSelectedWorktreeRecipeId = lastSelectedWorktreeRecipeIdByProject[projectId];
  const lastSelectedWorktreeAgentId = lastSelectedWorktreeAgentIdByProject[projectId];
  const agentOptions = useFirstAgentOptions();
  const [firstAgentId, setFirstAgentId] = useState<string | null>(null);
  const [firstPrompt, setFirstPrompt] = useState("");
  // This dialog's choice, seeded once per open; Create makes it the remembered one.
  const [includeIssue, setIncludeIssue] = useState(false);
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);
  // A recipe picked while another host is chosen is that host's, so this
  // window's own choice (and the one it remembers) comes back untouched when
  // the Host row does. Undefined until one is picked: the host then runs this
  // window's choice if it can, and no recipe if it can't.
  const [placedRecipeChoice, setPlacedRecipeChoice] = useState<string | null | undefined>(
    undefined
  );
  useEffect(() => {
    if (!isOpen) setPlacedRecipeChoice(undefined);
  }, [isOpen]);
  const [issuePickerOpen, setIssuePickerOpen] = useState(false);
  // The picker reports its own closes; one that goes away with the dialog
  // can't, so its flag must not outlive the dialog either.
  useEffect(() => {
    if (!isOpen) setIssuePickerOpen(false);
  }, [isOpen]);
  // A remembered or restored agent that is no longer launchable reads as "No
  // agent" rather than launching something the picker can't show.
  const firstAgent = agentOptions.find((a) => a.id === firstAgentId);
  // Everything this dialog does with a forge — the issue picker, assigning the
  // linked issue — is the issues role, which may not be the code forge.
  const { issues: issueForge } = useResolvedForgeProvider(currentProject?.id ?? null);
  const forgeEntry = issueForge.entry;
  const forgeName = forgeEntry?.contribution.name ?? "the forge";
  // Any issues provider gets the row: one without an `issueSelector` slot is
  // served by the host's own picker over `listIssues`.
  const showIssueRow = !initialPR && !!forgeEntry;

  // Forge-agnostic viewer identity, resolved per-cwd via the active forge
  // provider's `identity` capability so every project mirrors through the
  // right identity. `null` means "no token / unsupported".
  const [currentUser, setCurrentUser] = useState<string | undefined>(undefined);
  const [currentUserAvatar, setCurrentUserAvatar] = useState<string | undefined>(undefined);

  const { projectSettings, configuredBranchPrefix, resourceEnvironments, environmentsLoaded } =
    useNewWorktreeProjectSettings({ isOpen });

  const hasAnyEnvironments = usableEnvironmentKeys(resourceEnvironments).length > 0;

  const persistedDefaultRecipeId = projectSettings?.defaultWorktreeRecipeId;
  // Shadowed recipes stay listed (dimmed, marked "Overridden") instead of being
  // hidden — hiding an executable target is the silent failure #11510 is about.
  const startingLayoutRecipes = useMemo(() => recipes.filter(isStartingLayoutRecipe), [recipes]);
  const defaultRecipeId = useMemo(
    () => resolveEligibleDefaultRecipeId(startingLayoutRecipes, persistedDefaultRecipeId),
    [startingLayoutRecipes, persistedDefaultRecipeId]
  );

  const {
    branchInput,
    setBranchInput,
    branchInputTouchedRef,
    selectedIssue,
    fromRemote,
    setFromRemote,
    newBranchInputRef,
    parsedBranch,
    handleIssueSelect,
    markBranchInputTouched,
  } = useBranchInput({
    isOpen,
    initialIssue,
    initialPR,
    configuredBranchPrefix,
  });

  // An existing-branch create names its branch in the existing picker, so only
  // a new branch goes back into the input.
  const restoredBranchInput =
    restoreDraft && restoreDraft.branchMode !== "existing" ? restoreDraft.branch : null;

  // Retry-prefill: when the sidebar's error placeholder reopens the dialog with
  // a remembered branch, seed the input AFTER useBranchInput's reset runs.
  // Marking the touched ref blocks the auto-prefix and auto-slug effects so
  // they don't overwrite the prefilled value.
  const appliedInitialBranchRef = useRef(false);
  useEffect(() => {
    if (!isOpen) {
      appliedInitialBranchRef.current = false;
      return;
    }
    if (appliedInitialBranchRef.current) return;
    if (!restoredBranchInput) return;
    appliedInitialBranchRef.current = true;
    setBranchInput(restoredBranchInput);
    branchInputTouchedRef.current = true;
  }, [isOpen, restoredBranchInput, setBranchInput, branchInputTouchedRef]);

  // Seeded once per open. A Retry's agent — including an explicit "No agent" —
  // wins over the project's remembered one.
  const appliedAgentDraftRef = useRef(false);
  useEffect(() => {
    if (!isOpen) {
      appliedAgentDraftRef.current = false;
      return;
    }
    if (appliedAgentDraftRef.current || !projectId) return;
    appliedAgentDraftRef.current = true;
    setFirstAgentId(
      restoreDraft ? (restoreDraft.agentId ?? null) : (lastSelectedWorktreeAgentId ?? null)
    );
    setFirstPrompt(restoreDraft?.prompt ?? "");
    setIncludeIssue(restoreDraft ? restoreDraft.includeIssue === true : includeIssueInFirstPrompt);
    setAgentPickerOpen(false);
  }, [isOpen, projectId, restoreDraft, lastSelectedWorktreeAgentId, includeIssueInFirstPrompt]);

  const isExistingMode = branchMode === "existing" && !initialPR;

  // Create only assigns when it makes the branch, so the toggle is offered only
  // then — a checked "Assign to me" that silently did nothing was the alternative.
  const canAssignIssue = Boolean(currentUser && selectedIssue) && !isExistingMode;

  const {
    isCheckingBranch,
    isGeneratingPath,
    worktreePath,
    setCustomWorktreePath,
    branchWasAutoResolved,
    pathWasAutoResolved,
    consumeBranchResolution,
  } = useBranchValidation({
    branchInput,
    rootPath,
    isOpen,
    skipAvailabilityCheck: isExistingMode,
    overrideBranchName: isExistingMode ? (selectedExistingBranch ?? "") : undefined,
    restoredBranch: restoreDraft?.branch,
    restoredPath: restoreDraft?.path,
  });

  const onSelectBranch = useCallback(
    (name: string, isRemote: boolean) => {
      baseBranchTouchedRef.current = true;
      setBaseBranch(name);
      setFromRemote(isRemote);
    },
    [setFromRemote]
  );

  const handleBaseBranchSelect = useCallback(
    (option: BranchOption) => {
      onSelectBranch(option.name, option.isRemote);
    },
    [onSelectBranch]
  );

  const baseBranchPicker = useBranchPicker({
    branches,
    selectedBranch: baseBranch,
    recentBranchNames,
    worktreeByBranch,
    onSelect: handleBaseBranchSelect,
  });

  // Only branches you could actually check out here: local, and not already held
  // by another worktree.
  const existingBranchCandidates = useMemo(
    () => branches.filter((b) => !b.remote && !worktreeByBranch.has(b.name)),
    [branches, worktreeByBranch]
  );

  const handleExistingBranchSelect = useCallback(
    (option: BranchOption) => {
      setSelectedExistingBranch(option.name);
      clearErrors();
    },
    [clearErrors]
  );

  const existingBranchPicker = useBranchPicker({
    branches: existingBranchCandidates,
    selectedBranch: selectedExistingBranch,
    recentBranchNames,
    worktreeByBranch,
    onSelect: handleExistingBranchSelect,
  });

  // Closing subsumes clearing the query and cursor, so this is the whole reset —
  // and it also guarantees neither picker can survive a mode switch or a dialog
  // reopen still expanded.
  const closeBaseBranchPicker = baseBranchPicker.setOpen;
  const closeExistingBranchPicker = existingBranchPicker.setOpen;

  const handleBranchModeChange = useCallback(
    (mode: BranchMode) => {
      setBranchMode(mode);
      setSelectedExistingBranch(null);
      closeExistingBranchPicker(false);
      clearErrors();
    },
    [clearErrors, closeExistingBranchPicker]
  );

  const onSelectPrefix = useCallback(
    (newValue: string) => {
      setBranchInput(newValue);
      markBranchInputTouched();
    },
    [setBranchInput, markBranchInputTouched]
  );

  const {
    prefixPickerOpen,
    setPrefixPickerOpen,
    prefixSelectedIndex,
    setPrefixSelectedIndex,
    prefixSuggestions,
    prefixListRef,
    handlePrefixKeyDown,
    handlePrefixSelect,
    handleInputFocus: handleBranchInputFocus,
  } = usePrefixPicker({
    branchInput,
    onSelectPrefix,
    newBranchInputRef,
  });

  const {
    selectedRecipeId,
    setSelectedRecipeId,
    recipePickerOpen,
    setRecipePickerOpen,
    recipeSelectionTouchedRef,
    selectedRecipe,
  } = useRecipePicker({
    isOpen,
    defaultRecipeId,
    startingLayoutRecipes,
    lastSelectedWorktreeRecipeId,
    projectId,
    initialRecipeId,
    restoredRecipeId: restoreDraft ? (restoreDraft.recipeId ?? null) : undefined,
    setLastSelectedWorktreeRecipeIdByProject,
  });

  // --- Forge viewer identity ---
  // Probe the active forge's `identity` capability whenever the dialog opens
  // or the project root changes. The capability returns `null` (not throws)
  // for "no token / no viewer", so we treat that as the no-user state without
  // an assignmentError banner. An `isCurrent` ref guards against a stale
  // resolution setting state after `rootPath` switches mid-flight.
  useEffect(() => {
    if (!isOpen || !rootPath) return;
    let isCurrent = true;
    forgeClient
      .getCurrentUser(rootPath)
      .then((user) => {
        if (!isCurrent) return;
        setCurrentUser(user?.login);
        setCurrentUserAvatar(user?.avatarUrl);
      })
      .catch(() => {
        if (!isCurrent) return;
        setCurrentUser(undefined);
        setCurrentUserAvatar(undefined);
      });
    return () => {
      isCurrent = false;
    };
  }, [isOpen, rootPath]);

  // --- Bootstrap: load branches and reset top-level state on open ---
  useEffect(() => {
    if (!isOpen) {
      bootstrappedRef.current = false;
      setBootstrapRan(false);
      setFormShown(false);
      return;
    }
    const isRefetch = bootstrappedRef.current;
    bootstrappedRef.current = true;

    // PR opens bypass the cache: PR-branch resolution may fetch from the
    // remote and must run against a fresh branch list.
    const cached = initialPR ? undefined : branchListCache.get(rootPath);

    setLoading(!cached);
    setBootstrapRan(true);
    setBranchLoadError(null);
    setPrBranchResolved(null);
    setBranches(cached ?? []);
    setBaseBranch("");
    closeBaseBranchPicker(false);
    closeExistingBranchPicker(false);
    isCreatingRef.current = false;
    baseBranchTouchedRef.current = false;
    if (!isRefetch) {
      resetErrors();
      const restoredExisting = restoreDraft?.branchMode === "existing";
      setBranchMode(restoredExisting ? "existing" : "new");
      setSelectedExistingBranch(restoredExisting ? restoreDraft.branch : null);
      setWorktreeMode(restoreDraft?.worktreeMode ?? "local");
      setOpenOnMachineFor(restoreDraft?.openOnMachine ? (restoreDraft.worktreeMode ?? null) : null);
    }
    // resetErrors() is NOT called here — touched refs are managed by individual hooks

    // A Retry's base stands in for the derived default; a PR's head is still
    // resolved below, as it was for the original submit.
    const seedBaseBranch = (list: BranchInfo[]) =>
      restoreDraft?.baseBranch
        ? { name: restoreDraft.baseBranch, fromRemote: restoreDraft.fromRemote ?? false }
        : deriveDefaultBaseBranch(list);

    if (cached) {
      const seed = seedBaseBranch(cached);
      setBaseBranch(seed.name);
      setFromRemote(seed.fromRemote);
    }

    let isCurrent = true;

    worktreeClient
      .getRecentBranches(rootPath)
      .then((recent) => {
        if (isCurrent) setRecentBranchNames(recent);
      })
      .catch(() => {
        if (isCurrent) setRecentBranchNames([]);
      });

    worktreeClient
      .listBranches(rootPath)
      .then(async (branchList) => {
        if (!isCurrent) return;

        branchListCache.set(rootPath, branchList);
        setBranches(branchList);

        if (initialPR?.headRef) {
          // Ambiguous or absent remotes fall through to the PR-number fetch.
          const remoteBranch = findUnambiguousPrRemoteBranch(branchList, initialPR.headRef);
          const localBranch = branchList.find((b) => b.name === initialPR.headRef && !b.remote);
          if (remoteBranch) {
            setBaseBranch(remoteBranch.name);
            setFromRemote(true);
            setPrBranchResolved(true);
          } else if (localBranch) {
            setBaseBranch(localBranch.name);
            setFromRemote(false);
            setPrBranchResolved(true);
          } else {
            try {
              await worktreeClient.fetchPRBranch(rootPath, initialPR.number, initialPR.headRef);
              if (!isCurrent) return;
              const updatedBranches = await worktreeClient.listBranches(rootPath);
              if (!isCurrent) return;
              branchListCache.set(rootPath, updatedBranches);
              setBranches(updatedBranches);
              const fetchedLocal = updatedBranches.find(
                (b) => b.name === initialPR.headRef && !b.remote
              );
              if (fetchedLocal) {
                setBaseBranch(fetchedLocal.name);
                setFromRemote(false);
                setPrBranchResolved(true);
              } else {
                setPrBranchResolved(false);
                const mainBranch =
                  updatedBranches.find((b) => b.name === "main") ||
                  updatedBranches.find((b) => b.name === "master");
                setBaseBranch(mainBranch?.name || updatedBranches[0]?.name || "");
                setFromRemote(false);
              }
            } catch {
              if (!isCurrent) return;
              setPrBranchResolved(false);
              const mainBranch =
                branchList.find((b) => b.name === "main") ||
                branchList.find((b) => b.name === "master");
              const fallback = mainBranch?.name || branchList[0]?.name || "";
              setBaseBranch(fallback);
              setFromRemote(false);
            }
          }
        } else if (!baseBranchTouchedRef.current) {
          const next = seedBaseBranch(branchList);
          setBaseBranch(next.name);
          setFromRemote(next.fromRemote);
        }
      })
      .catch((err) => {
        if (!isCurrent) return;
        if (cached) {
          logError("Failed to refresh branches", err);
          return;
        }
        setBranchLoadError(`Failed to load branches: ${err.message}`);
        setBranches([]);
        setBaseBranch("");
        setFromRemote(false);
      })
      .finally(() => {
        if (!isCurrent) return;
        setLoading(false);
      });

    return () => {
      isCurrent = false;
    };
  }, [
    isOpen,
    rootPath,
    initialIssue,
    initialPR,
    restoreDraft,
    branchLoadAttempt,
    setFromRemote,
    setValidationError,
    clearErrors,
    closeBaseBranchPicker,
    closeExistingBranchPicker,
  ]);

  // Initialize worktreeMode when projectSettings loads asynchronously
  const settingsDefaultMode = projectSettings?.defaultWorktreeMode;
  const settingsResourceEnvs = projectSettings?.resourceEnvironments;
  // A Retry keeps the environment it was submitted with, local included.
  useEffect(() => {
    if (!isOpen || restoreDraft) return;
    const defaultMode = settingsDefaultMode ?? "local";
    const envKeys = Object.keys(settingsResourceEnvs ?? {});
    if (defaultMode !== "local" && envKeys.includes(defaultMode)) {
      setWorktreeMode(defaultMode);
    }
  }, [isOpen, restoreDraft, settingsDefaultMode, settingsResourceEnvs]);

  // A cold open (no cached list, or a PR) is pending from its first commit,
  // before the bootstrap has set `loading`; a stale `loading` left by a close
  // mid-load doesn't count for the next opening.
  const branchesPending =
    isOpen && !bootstrapRan ? !!initialPR || !branchListCache.has(rootPath) : loading;
  // A load inside the onset gate shows no skeleton at all, and one that shows
  // stays up for the floor rather than tearing down in the frame it appeared.
  // The floor drops while closed, so a reopen starts from a fresh gate instead
  // of inheriting the last opening's dwell.
  const skeletonGate = useSkeletonGate(isOpen && branchesPending);
  const showSkeleton = useSkeletonDisplayFloor(
    // The gate's state lags its input by a render: a load that settles in the
    // batch its timer fires in must not start a skeleton under the form.
    isOpen && branchesPending && skeletonGate,
    isOpen ? UI_SKELETON_FLOOR_MS : 0
  );

  // The body inside the gate holds the form's footprint invisibly, unless this
  // opening already has the form up (a Retry, a refetch), which stays put.
  const liveBranchBody: BranchBody = showSkeleton
    ? "skeleton"
    : branchesPending && !formShown
      ? "reserve"
      : "form";
  useEffect(() => {
    if (!isOpen) return;
    setLastBranchBody(liveBranchBody);
    if (liveBranchBody === "form") setFormShown(true);
  }, [isOpen, liveBranchBody]);
  // Closing resets the gate and floor for the next opening while AppDialog is
  // still fading this one out, so the body keeps what it last showed.
  const branchBody = isOpen ? liveBranchBody : lastBranchBody;
  // Pending, or not yet showing the form. While closed the body is frozen, so a
  // Create still mounted for the fade stays held if it was held at the close.
  const formNotReady = branchesPending || branchBody !== "form";

  // Focus the new branch input once the form itself is mounted, not when the
  // load settles under a skeleton the floor is still holding.
  useEffect(() => {
    if (!isOpen || formNotReady) return;
    const timer = setTimeout(() => newBranchInputRef.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [isOpen, formNotReady, newBranchInputRef]);

  // --- Form dirty check and dismiss guard ---
  const formDirty = useMemo(() => {
    // Retry took the failed row down, so this dialog holds the only copy of it.
    if (restoreDraft) return true;
    if (selectedExistingBranch !== null) return true;
    if (errors.touchedFields.branchInput && branchInput.trim()) return true;
    if (errors.touchedFields.issue && selectedIssue !== null) return true;
    if (errors.touchedFields.recipe) return true;
    if (placedRecipeChoice !== undefined) return true;
    if (errors.touchedFields.agent) return true;
    if (errors.touchedFields.includeIssue) return true;
    if (errors.touchedFields.worktreePath && worktreePath.trim()) return true;
    if (worktreeMode !== "local") return true;
    if (firstPrompt.trim()) return true;
    return false;
  }, [
    restoreDraft,
    firstPrompt,
    branchInput,
    worktreePath,
    selectedIssue,
    selectedExistingBranch,
    worktreeMode,
    placedRecipeChoice,
    errors.touchedFields,
  ]);

  // The same unsaved-changes gate the recipe editor uses: Escape, the backdrop,
  // the X and Cancel all ask the nested destructive confirm first.
  const {
    onBeforeClose: handleBeforeClose,
    isConfirmOpen: isDiscardConfirmOpen,
    closeConfirm: closeDiscardConfirm,
  } = useUnsavedChanges({ isDirty: formDirty });

  const handleRequestClose = useCallback(() => {
    if (handleBeforeClose()) onClose();
  }, [handleBeforeClose, onClose]);

  // Names what the user was setting up, the way the recipe editor names its recipe.
  const discardTarget = selectedExistingBranch ?? (branchInput.trim() || initialPR?.headRef);

  // A dialog closed from outside while the confirm was up must not reopen onto it.
  useEffect(() => {
    if (!isOpen) closeDiscardConfirm();
  }, [isOpen, closeDiscardConfirm]);

  // --- Validation hook ---
  const { validate } = useWorktreeFormValidation();

  // Under whichever picker the list feeds, in either mode. It stands in for the
  // base field's own "select a base branch" — the list is what failed, not the
  // pick — and takes that error's id so the field's description still resolves.
  const branchLoadNotice = branchLoadError ? (
    <InlineError
      role="alert"
      id={
        errors.errorField === "base-branch" || errors.errorField === "existing-branch"
          ? "validation-error"
          : undefined
      }
      action={
        <Button
          variant="outline"
          size="xs"
          onClick={() => setBranchLoadAttempt((n) => n + 1)}
          className="-my-1 shrink-0"
        >
          Retry
        </Button>
      }
    >
      {branchLoadError}
    </InlineError>
  ) : null;

  // Null rather than an empty element: `FormRow` skips its hint row on a falsy
  // hint. A submit that fails validation says so once, under the field it is
  // about, which is what the field's `aria-describedby` points at.
  const fieldError = (field: ErrorField) =>
    errors.validationError && errors.errorField === field ? (
      <InlineError id="validation-error" role="alert">
        {errors.validationError}
      </InlineError>
    ) : null;

  // Another host chosen for the worktree: the project continues there, nothing
  // is created here, and the primary creates it on that host instead.
  const [placement, setPlacement] = useState<PlacementCommit | null>(null);
  const placementHost = placement?.hostName ?? null;
  const placementElsewhere = placement !== null;
  // A new cloud machine chosen: the worktree is created here, then opens on
  // the machine made for it, so nothing that runs here (an environment, a
  // layout, an agent) is started for it.
  const [cloudMachine, setCloudMachine] = useState<CloudMachineCommit | null>(null);
  const newMachine = cloudMachine !== null;
  const setupOff = placementElsewhere || newMachine;

  // A worktree made here in an environment can follow its box there: only
  // from a window on this machine that reaches hosts over ssh. Whether the
  // box gets a name is known only from its status once it's provisioned,
  // whichever file or setting the environment came from. Another host or a
  // new cloud machine leaves the environment unused, so there's no box to follow.
  const machineHandoffOffered =
    worktreeMode !== "local" &&
    !setupOff &&
    !!projectId &&
    // A Retry's environment that's no longer listed has no row to show the choice in.
    usableEnvironmentKeys(resourceEnvironments).includes(worktreeMode) &&
    canOfferResourceBoxHandoff();
  const openOnMachine = openOnMachineFor !== null && openOnMachineFor === worktreeMode;
  // Leaving for the box, nothing starts here: an agent or a layout started
  // now would run on this machine, not on the one the worktree opens on.
  const openOnMachineChosen = machineHandoffOffered && openOnMachine;

  const selectedRecipeStartsAgent = selectedRecipe
    ? recipeTerminalsStartAgent(selectedRecipe.terminals)
    : false;
  // Cloning copies the active worktree's terminals, which can include an agent
  // of their own — judged from the same snapshot Create will clone, so the
  // conflict is said here rather than in a toast after the fact.
  const activeWorktreeId = useWorktreeSelectionStore((s) => s.activeWorktreeId);
  // Follows the source layout while the dialog is up — a terminal opened or
  // closed behind it changes what Create launches. The dialog stays mounted
  // while closed, so the subscription exists only while `active`: a store
  // selector would run on every status flush of a streaming agent (#17053).
  const cloneStartsAgent = useCloneStartsAgent(
    isOpen && selectedRecipeId === CLONE_LAYOUT_ID && !!activeWorktreeId && !openOnMachineChosen,
    activeWorktreeId
  );
  // The layout's own agent wins, so the dialog's agent and its prompt never
  // launch. The draft is kept in case the layout changes back.
  const layoutStartsAgent = selectedRecipeStartsAgent || cloneStartsAgent;
  const promptBlocked = firstAgent !== undefined && layoutStartsAgent;

  // The issue goes only where the dialog says it goes: with an agent this
  // window starts, which no layout agent displaces. Create reads the same gate.
  const issuePromptApplies =
    selectedIssue !== null &&
    firstAgent !== undefined &&
    !promptBlocked &&
    !setupOff &&
    !openOnMachineChosen;
  const issuePrompt = useIssuePromptContext({
    enabled: isOpen && includeIssue && issuePromptApplies,
    cwd: rootPath,
    issue: selectedIssue,
    providerId: issueForge.providerId,
    providerName: forgeName,
  });

  // --- Create handler ---
  const handleCreate = () => {
    if (isCreatingRef.current) return;
    isCreatingRef.current = true;

    const result = validate({
      branchMode,
      baseBranch,
      branchInput,
      selectedExistingBranch,
      worktreePath,
    });

    if (!result.valid) {
      const { message, field } = result.error!;
      setValidationError(message, field);
      isCreatingRef.current = false;
      // The error lands under its field, so the cursor goes there too: a
      // failed Create from the button or Cmd/Ctrl+Enter otherwise leaves focus
      // somewhere the message is not. Each error field is named by its
      // control's id.
      if (field) document.getElementById(field)?.focus();
      return;
    }

    clearErrors();

    // Submitting is an acceptance point for a pending auto-increment the user
    // never blurred into the field, so the placeholder, dispatch, recipe and
    // toast all name the branch the host will actually create.
    const resolvedBranchName = isExistingMode ? null : consumeBranchResolution(branchInput);
    const fullBranchName = isExistingMode
      ? selectedExistingBranch!
      : (resolvedBranchName ?? result.fullBranchName!);

    // The machine as the form stands now; the create below takes seconds.
    const snapCloudMachine = cloudMachine?.machine() ?? null;
    if (cloudMachine && !snapCloudMachine) {
      isCreatingRef.current = false;
      return;
    }
    const snapBranchMode = branchMode;
    const snapUseExisting = snapBranchMode === "existing";
    const snapFromRemote = fromRemote;
    const snapWorktreePath = worktreePath.trim();
    const snapWorktreeMode = snapCloudMachine ? "local" : worktreeMode;
    const snapOpenOnMachine = openOnMachineChosen;
    const snapProjectId = projectId;
    const snapIssue = selectedIssue;
    const snapRecipeId = snapCloudMachine ? null : selectedRecipeId;
    const snapSelectedRecipe = snapCloudMachine ? undefined : selectedRecipe;
    const snapInitialPR = initialPR;
    const snapBranches = branches;
    const snapAssignToSelf = assignWorktreeToSelf;
    const snapCurrentUser = currentUser;
    const snapCurrentUserAvatar = currentUserAvatar;
    const snapBaseBranch = baseBranch;
    const snapFirstAgent = snapCloudMachine ? undefined : firstAgent;
    // Captured now, not after the async create: the layout the agent warning
    // judged is the layout that gets cloned.
    const snapSourceWorktreeId = useWorktreeSelectionStore.getState().activeWorktreeId;
    let snapCloneTerminals: ReturnType<
      ReturnType<typeof useRecipeStore.getState>["generateRecipeFromActiveTerminals"]
    > | null = null;
    if (!snapOpenOnMachine && snapRecipeId === CLONE_LAYOUT_ID && snapSourceWorktreeId) {
      try {
        snapCloneTerminals = useRecipeStore
          .getState()
          .generateRecipeFromActiveTerminals(snapSourceWorktreeId);
      } catch (cloneErr) {
        logError("Failed to snapshot the layout to clone", cloneErr);
      }
    }
    const snapFirstPrompt = snapFirstAgent ? firstPrompt : "";
    const snapIncludeIssue = includeIssue;
    // Only what the dialog showed as going ahead of the prompt: an issue still
    // loading, or one that failed, is not sent behind the user's back later.
    const snapIssuePromptText =
      includeIssue && issuePromptApplies && issuePrompt.state.status === "ready"
        ? issuePrompt.state.context.text
        : null;
    // Anchor the sidebar placeholder by the path the host will normalize to as
    // the worktree id. Relative paths can't anchor a placeholder because the
    // host resolves them server-side, so the renderer-keyed Map entry would
    // never match the `worktree-update` event id. Skip the placeholder for
    // that case rather than risk a stuck row.
    const placeholderPath = isHostAbsolutePath(snapWorktreePath) ? snapWorktreePath : null;
    const selectionStore = useWorktreeSelectionStore.getState();

    // Picks become the project's remembered setup only when they create
    // something: a discarded dialog leaves the next one as this one opened.
    // An untouched field keeps following whatever seeded it, and one that
    // was off because the worktree leaves for its machine wasn't used.
    if (projectId && !snapCloudMachine && !snapOpenOnMachine) {
      if (errors.touchedFields.recipe) {
        setLastSelectedWorktreeRecipeIdByProject(projectId, snapRecipeId);
      }
      if (errors.touchedFields.agent) {
        setLastSelectedWorktreeAgentIdByProject(projectId, firstAgentId);
      }
    }
    // Only a choice the user could see and make: the option shows with an
    // issue and an agent.
    if (
      !snapOpenOnMachine &&
      snapFirstAgent &&
      snapIssue &&
      snapIncludeIssue !== includeIssueInFirstPrompt
    ) {
      setIncludeIssueInFirstPrompt(snapIncludeIssue);
    }

    const pendingDraft = {
      branch: fullBranchName,
      issue: snapIssue,
      openedForIssue: isIssueCreate,
      pr: snapInitialPR ?? null,
      baseBranch: snapBaseBranch,
      branchMode: snapBranchMode,
      fromRemote: snapFromRemote,
      worktreeMode: snapWorktreeMode,
      recipeId: snapRecipeId,
      agentId: snapFirstAgent?.id ?? null,
      // The user's own words; a Retry reads the issue afresh.
      prompt: snapFirstPrompt,
      includeIssue: snapIncludeIssue,
      ...(snapOpenOnMachine ? { openOnMachine: true } : {}),
    };
    if (placeholderPath) selectionStore.addPendingCreation(placeholderPath, pendingDraft);

    onClose();

    // Reset locally-captured form state so the next dialog open starts clean.
    setBranchInput("");
    setCustomWorktreePath("");
    setFromRemote(false);

    void (async () => {
      try {
        const useExistingBranch =
          snapUseExisting ||
          (snapInitialPR !== null && snapInitialPR !== undefined
            ? snapBranches.some((b) => b.name === fullBranchName && !b.remote)
            : false);

        const options: CreateWorktreeOptions = {
          baseBranch: snapUseExisting ? selectedExistingBranch! : snapBaseBranch,
          newBranch: fullBranchName,
          path: snapWorktreePath,
          fromRemote: useExistingBranch ? false : snapFromRemote,
          useExistingBranch,
          provisionResource: snapWorktreeMode !== "local" || undefined,
          worktreeMode: snapWorktreeMode,
          ...(snapInitialPR ? buildSourcePrOptions(snapInitialPR) : {}),
        };

        const actionResult = await actionService.dispatch(
          "worktree.create",
          { rootPath, options },
          { source: "user" }
        );
        if (!actionResult.ok) {
          throw new Error(actionResult.error.message, { cause: actionResult.error.details });
        }

        const { worktreeId, branch: createdBranch } = actionResult.result as {
          worktreeId: string;
          branch: string;
        };
        useWorktreeSelectionStore.getState().setPendingWorktree(worktreeId);
        useWorktreeSelectionStore.getState().selectWorktree(worktreeId);
        // Through a symlinked parent the worktree's id is a path the row was not
        // keyed by, so no update for it will ever clear the row.
        if (placeholderPath && placeholderPath !== worktreeId) {
          useWorktreeSelectionStore.getState().resolvePendingCreation(placeholderPath);
        }
        linkProviderIssue(worktreeId, snapIssue);
        // The worktree exists here now: the machine made for it is asked for next,
        // and its card follows the machine from here on.
        if (snapCloudMachine && projectId) {
          void startCloudWorktreePlacement({
            projectId,
            worktreeId,
            branch: createdBranch || fullBranchName,
            machine: snapCloudMachine,
          });
        }

        // Skip when the selected issue already lists the current user as an
        // assignee: the assign call would be a no-op and the resulting Undo
        // would strip a pre-existing assignment this flow never created.
        // Compared case-insensitively — forge logins are, so an "Ada" row would
        // otherwise slip past this guard and hand the user an Undo that removes
        // an assignment they already had.
        const alreadyAssignedToViewer =
          snapCurrentUser != null &&
          snapIssue?.assignees.some(
            (a) => a.login.trim().toLowerCase() === snapCurrentUser.trim().toLowerCase()
          );
        if (
          !snapUseExisting &&
          snapIssue &&
          snapAssignToSelf &&
          snapCurrentUser &&
          !alreadyAssignedToViewer
        ) {
          try {
            await forgeClient.assignIssue(rootPath, snapIssue.number, snapCurrentUser);
            const assignIssueNumber = snapIssue.number;
            const assignUsername = snapCurrentUser;
            // Optimistically patch every cached issue-list slot so the open
            // issues dropdown reflects the assignment immediately instead of
            // waiting out the renderer TTL (#10529). Provider-agnostic: only
            // touches the renderer cache through the forge abstraction. The
            // forge refresh remains the correctness backstop.
            const patchAssigneeCache = (assigned: boolean): void => {
              patchIssueAssigneeCache(
                rootPath,
                assignIssueNumber,
                { login: assignUsername, avatarUrl: snapCurrentUserAvatar },
                assigned
              );
            };
            // A cache-layer throw must not masquerade as an assignment failure:
            // the server-side assign already succeeded by this point.
            try {
              patchAssigneeCache(true);
            } catch (cacheErr) {
              logError("Failed to patch issue cache after self-assign", cacheErr);
            }
            const undoFiredRef = { current: false };
            const undoOnClick = (): void => {
              if (undoFiredRef.current) return;
              undoFiredRef.current = true;
              void forgeClient
                .unassignIssue(rootPath, assignIssueNumber, assignUsername)
                .then(() => {
                  // Same isolation as the forward patch — the unassign already
                  // succeeded, so a cache throw must not report a failed undo.
                  try {
                    patchAssigneeCache(false);
                  } catch (cacheErr) {
                    logError("Failed to patch issue cache after undo", cacheErr);
                  }
                })
                .catch((err: unknown) => {
                  // eslint-disable-next-line no-restricted-syntax -- notify-no-action: ok
                  notify({
                    type: "warning",
                    title: "Couldn't undo assignment",
                    message: `${formatErrorMessage(err, "Couldn't unassign issue")} — you can unassign manually on ${forgeName}`,
                    context: { worktreeId },
                  });
                });
            };
            notify({
              type: "success",
              title: "Issue assigned",
              message: `#${snapIssue.number} assigned to you`,
              correlationId: worktreeId,
              priority: "high",
              context: { worktreeId, eventKind: "uiFeedback" },
              // Auto-dismiss after a short window instead of staying sticky:
              // notify() defaults action-bearing toasts to duration 0, but the
              // Undo here is an optional, time-limited affordance — not a reason
              // to keep the confirmation on screen until manually dismissed.
              duration: UNDO_TOAST_DURATION_MS,
              action: {
                label: "Undo",
                onClick: undoOnClick,
              },
            });
          } catch (assignErr) {
            const message = formatErrorMessage(assignErr, "Couldn't assign issue");
            const issueUrl = snapIssue.url;
            notify({
              type: "warning",
              title: "Couldn't assign issue",
              message: `${message} — you can assign it manually on ${forgeName}`,
              context: { worktreeId },
              actions: issueUrl
                ? [
                    {
                      label: "Open issue",
                      onClick: () => systemClient.openExternal(issueUrl),
                    },
                  ]
                : [],
            });
          }
        }

        // Set when the layout itself starts an agent, so the dialog's agent is
        // handed back to the user rather than becoming a silent second one.
        let layoutAgentConflict: "recipe-has-agent" | "layout-has-agent" | null = null;

        if (snapOpenOnMachine) {
          // Its own wait on setup and the box's status; it reports what
          // becomes of the handoff itself, and never fails the create.
          void openCreatedWorktreeOnMachine({
            worktreeId,
            projectId: snapProjectId,
            environment: snapWorktreeMode,
            // What the host made, which a name taken meanwhile can differ from.
            label: createdBranch || fullBranchName,
          });
        } else if (snapRecipeId === CLONE_LAYOUT_ID && snapSourceWorktreeId) {
          const notifyCloneFailed = (cloneErr: unknown) => {
            const message = formatErrorMessage(cloneErr, "Couldn't clone layout");
            notify({
              type: "warning",
              title: "Couldn't clone layout",
              message: `${message} — the worktree itself was created`,
              context: { worktreeId },
            });
          };
          try {
            const terminals =
              snapCloneTerminals ??
              useRecipeStore.getState().generateRecipeFromActiveTerminals(snapSourceWorktreeId);
            const cloneLayout = () =>
              spawnPanelsFromRecipe({
                terminals,
                worktreeId,
                cwd: snapWorktreePath,
                source: { kind: "clone-layout" },
              }).catch(notifyCloneFailed);
            if (recipeTerminalsStartAgent(terminals)) {
              layoutAgentConflict = "layout-has-agent";
              // Its agent waits for setup, like the dialog's own would.
              void runAgentLayoutWhenReady({ worktreeId, name: "Cloned layout", run: cloneLayout });
            } else {
              await cloneLayout();
            }
          } catch (cloneErr) {
            notifyCloneFailed(cloneErr);
          }
        } else if (snapSelectedRecipe) {
          // Shadowing can swap in a different recipe at run time, so judge
          // the one that will actually execute.
          const executedRecipe =
            useRecipeStore.getState().getRecipeById(snapSelectedRecipe.id) ?? snapSelectedRecipe;
          const recipeStartsAgent = recipeTerminalsStartAgent(executedRecipe.terminals);
          if (recipeStartsAgent) {
            layoutAgentConflict = "recipe-has-agent";
          }
          // From the issue as picked, not the worktree: a provider's link
          // lands on the snapshot only after the attach round-trips.
          const recipeContext: RecipeContext = {
            ...(snapIssue ? recipeIssueContextFromIssue(snapIssue) : {}),
            prNumber: snapInitialPR?.number,
            worktreePath: snapWorktreePath,
            branchName: fullBranchName,
          };
          const runRecipe = async () => {
            try {
              const results = await runRecipeWithResults(
                snapSelectedRecipe.id,
                snapWorktreePath,
                worktreeId,
                recipeContext
              );
              notifyRecipeSpawnFailures(results, {
                recipeName: snapSelectedRecipe.name,
                projectId,
                worktreeId,
              });
            } catch (recipeErr) {
              const message = formatErrorMessage(recipeErr, "Couldn't run recipe");
              const recipeId = snapSelectedRecipe.id;
              const recipePath = snapWorktreePath;
              const recipeWorktreeId = worktreeId;
              notify({
                type: "warning",
                title: "Couldn't run recipe",
                message: `${message} — the worktree itself was created`,
                context: { worktreeId: recipeWorktreeId },
                actions: [
                  {
                    label: "Retry recipe",
                    onClick: () => {
                      runRecipeWithResults(recipeId, recipePath, recipeWorktreeId, recipeContext)
                        .then((results) =>
                          notifyRecipeSpawnFailures(results, {
                            recipeName: snapSelectedRecipe.name,
                            projectId,
                            worktreeId: recipeWorktreeId,
                          })
                        )
                        .catch((err) => logError("Failed to run recipe", err));
                    },
                  },
                ],
              });
            }
          };
          if (recipeStartsAgent) {
            // Its agent waits for setup, like the dialog's own would.
            void runAgentLayoutWhenReady({
              worktreeId,
              name: snapSelectedRecipe.name,
              run: runRecipe,
            });
          } else {
            await runRecipe();
          }
        }

        if (snapFirstAgent && !snapOpenOnMachine) {
          const launch: FirstAgentLaunch = {
            agentId: snapFirstAgent.id,
            agentName: snapFirstAgent.name,
            // A layout with its own agent hands this launch back for the user
            // to start, and the dialog showed the issue as not going then.
            prompt: layoutAgentConflict
              ? snapFirstPrompt
              : composeIssueFirstPrompt(snapIssuePromptText, snapFirstPrompt),
            worktreeId,
            cwd: placeholderPath ?? undefined,
          };
          if (layoutAgentConflict) notifyAgentNotStarted(launch, layoutAgentConflict);
          else
            void startFirstAgentWhenReady(launch).catch((launchErr: unknown) =>
              logError("Failed to start the new worktree's agent", launchErr)
            );
        }

        onWorktreeCreated?.(worktreeId);
        useAnnouncerStore.getState().announce(`Created worktree ${fullBranchName}`);
      } catch (err: unknown) {
        const message = formatErrorMessage(err, "Couldn't create worktree");
        if (placeholderPath) {
          const { addPendingCreation, failPendingCreation } = useWorktreeSelectionStore.getState();
          if (err instanceof Error && isUnknownOutcomeError(err.cause)) {
            failPendingCreation(placeholderPath, message, { outcomeUnknown: true });
          } else {
            // An update for a worktree the failed create left behind can arrive
            // first and take the row down. This does nothing while the row is up.
            addPendingCreation(placeholderPath, pendingDraft);
            failPendingCreation(placeholderPath, message);
          }
        } else {
          // No placeholder anchor (relative path edge case) — surface as a toast
          // since the dialog is already closed. No recovery action: the sidebar's
          // Create button is the retry surface; this path is rare enough that
          // hard-wiring a "Retry" action isn't worth the complexity.
          // eslint-disable-next-line no-restricted-syntax -- notify-no-action: ok
          notify({
            type: "error",
            title: "Couldn't create worktree",
            message,
          });
        }
        useAnnouncerStore.getState().announce("Couldn't create worktree", "assertive");
      } finally {
        isCreatingRef.current = false;
      }
    })();
  };

  // --- Callback wrappers for view components ---
  const handleBranchInputChange = useCallback(
    (value: string) => {
      setBranchInput(value);
      markBranchInputTouched();
      markTouched("branchInput");
      clearErrors();
    },
    [setBranchInput, markBranchInputTouched, markTouched, clearErrors]
  );

  const handleBranchInputBlur = useCallback(
    (event: React.FocusEvent<HTMLInputElement>) => {
      const resolved = consumeBranchResolution(event.currentTarget.value);
      if (resolved) setBranchInput(resolved);
    },
    [consumeBranchResolution, setBranchInput]
  );

  const handleWorktreePathChange = useCallback(
    (value: string) => {
      setCustomWorktreePath(value);
      markTouched("worktreePath");
      clearErrors();
    },
    [setCustomWorktreePath, markTouched, clearErrors]
  );

  const handleBrowseClick = useCallback(async () => {
    try {
      const result = await actionService.dispatch("project.openDialog", undefined, {
        source: "user",
      });
      if (result.ok && result.result) {
        setCustomWorktreePath(result.result as string);
        markTouched("worktreePath");
        clearErrors();
      }
    } catch (err: unknown) {
      logError("Failed to open directory picker", err);
      const message = formatErrorMessage(err, "Failed to open directory picker");
      setValidationError(`Failed to open directory picker: ${message}`, "worktree-path");
    }
  }, [setCustomWorktreePath, markTouched, clearErrors, setValidationError]);

  // Another host runs only a team recipe, from its own copy of the repository:
  // a cloned layout or a recipe kept on this host is never sent (#14991).
  // Provenance first, as `getRecipeScope` reads it: a plugin's id can carry the
  // legacy in-repo prefix.
  const runsElsewhere = (recipe: TerminalRecipe | undefined): recipe is TerminalRecipe =>
    recipe ? !isPluginRecipe(recipe) && isInRepoRecipeId(recipe) : false;
  const placedChoiceRecipe = placedRecipeChoice
    ? startingLayoutRecipes.find((recipe) => recipe.id === placedRecipeChoice)
    : undefined;
  const placedRecipe =
    placedRecipeChoice === undefined
      ? runsElsewhere(selectedRecipe)
        ? selectedRecipe
        : undefined
      : runsElsewhere(placedChoiceRecipe)
        ? placedChoiceRecipe
        : undefined;

  const handleRecipeSelect = useCallback(
    (id: string | null) => {
      clearErrors();
      // Not this window's pick, so not one a create here should remember.
      if (placementElsewhere) {
        setPlacedRecipeChoice(id);
        return;
      }
      markTouched("recipe");
      recipeSelectionTouchedRef.current = true;
      setSelectedRecipeId(id);
    },
    [placementElsewhere, recipeSelectionTouchedRef, markTouched, setSelectedRecipeId, clearErrors]
  );

  const handleIncludeIssueChange = useCallback(
    (checked: boolean) => {
      markTouched("includeIssue");
      setIncludeIssue(checked);
    },
    [markTouched]
  );

  const handleFirstAgentSelect = useCallback(
    (id: string | null) => {
      markTouched("agent");
      setFirstAgentId(id);
    },
    [markTouched]
  );

  const handlePrefixSelectWrap = useCallback(
    (suggestion: { type: { prefix: string; displayName: string } }) => {
      handlePrefixSelect(suggestion.type.prefix);
      markTouched("branchInput");
    },
    [handlePrefixSelect, markTouched]
  );

  const handleIssueSelectWrapper = useCallback(
    (issue: Issue | null) => {
      handleIssueSelect(issue);
      if (issue) markTouched("issue");
      clearErrors();
    },
    [handleIssueSelect, markTouched, clearErrors]
  );

  const placedRecipeId = placedRecipe?.id ?? null;
  // The form as it stands, for another host to create: validated here, so the
  // same errors show on the same fields as a create on this host would. The
  // path is the exception: its field isn't shown for another host, and an
  // empty one leaves the folder to that host's own pattern.
  const getPlacementDraft = (): PlacementDraft | null => {
    // Nothing another host can create yet that this one couldn't: the same
    // gates as local Create (a PR branch that didn't resolve, checks in flight).
    if (
      formNotReady ||
      isCheckingBranch ||
      isGeneratingPath ||
      (initialPR !== null && initialPR !== undefined && prBranchResolved === false)
    ) {
      return null;
    }
    const result = validate({
      branchMode,
      baseBranch,
      branchInput,
      selectedExistingBranch,
      worktreePath,
      requirePath: false,
    });
    if (!result.valid) {
      setValidationError(result.error!.message, result.error!.field);
      return null;
    }
    clearErrors();
    // The branch the host will create, as local Create names it: a pending
    // auto-increment the user never blurred into the field is accepted here too.
    const resolvedBranchName = isExistingMode ? null : consumeBranchResolution(branchInput);
    return {
      newBranch: isExistingMode
        ? selectedExistingBranch!
        : (resolvedBranchName ?? result.fullBranchName!),
      baseBranch: isExistingMode ? selectedExistingBranch! : baseBranch,
      fromRemote: isExistingMode ? false : fromRemote,
      useExistingBranch: isExistingMode,
      path: worktreePath.trim(),
      recipeId: placedRecipeId,
    };
  };
  const placementPending = placement?.status === "pending";
  // A Retry that was to open on its machine waits for the list that says
  // whether it still can: submitted before, it would start its agent here.
  const handoffAwaitingEnvironments = openOnMachineFor !== null && !environmentsLoaded;
  const submitDisabled =
    placementPending ||
    handoffAwaitingEnvironments ||
    (placement?.unavailable ?? null) !== null ||
    (cloudMachine?.blocked ?? null) !== null ||
    formNotReady ||
    isCheckingBranch ||
    isGeneratingPath ||
    (initialPR !== null && initialPR !== undefined && prBranchResolved === false);
  // One primary for the dialog: it creates the worktree wherever the Host row says.
  const submit = (click?: Pick<MouseEvent, "metaKey" | "ctrlKey">) => {
    if (placement) placement.submit(click);
    else void handleCreate();
  };

  // Cmd/Ctrl+Enter submits from anywhere in the dialog. Advertised on the
  // primary button, so it has to actually work from the pickers too — a hint
  // for a shortcut that only fires in one field is worse than no hint.
  //
  // `submit` is not memoised and changes identity every render, so it is
  // held in a ref: depending on it directly would tear down and re-add the
  // window listener on every keystroke in the form.
  const submitRef = useRef({ submit, submitDisabled });
  useEffect(() => {
    submitRef.current = { submit, submitDisabled };
  });

  useEffect(() => {
    // A picker layered over the form owns the keyboard: Cmd/Ctrl+Enter there
    // must not create the worktree mid-selection. Only while its row is shown:
    // a row hidden mid-pick takes the picker with it, unreported.
    if (!isOpen || isDiscardConfirmOpen || (issuePickerOpen && showIssueRow)) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.isComposing) return;
      // An open list (the Host select) keeps Enter for its own options.
      if (e.target instanceof Element && e.target.closest('[role="listbox"]')) return;
      const { submit: create, submitDisabled: blocked } = submitRef.current;
      if (blocked || isCreatingRef.current) return;
      e.preventDefault();
      create();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [isOpen, isDiscardConfirmOpen, issuePickerOpen, showIssueRow]);

  // What the form is actually about to do, said once. Replaces the mono echo
  // line that used to sit under the branch input restating its own value.
  const prBranchUnavailable =
    initialPR !== null && initialPR !== undefined && prBranchResolved === false;
  // "Loading branches…" is said with the skeleton, not before it: a load inside
  // the gate says nothing.
  const outcomeSummary =
    branchBody === "skeleton" ? (
      <span className="truncate">Loading branches…</span>
    ) : formNotReady ? null : prBranchUnavailable ? (
      // The base below is a fallback, not the PR's branch — echoing it as the
      // outcome would promise a checkout this dialog can't make.
      <span className="truncate">The pull request&apos;s branch isn&apos;t available</span>
    ) : isExistingMode ? (
      selectedExistingBranch ? (
        <BranchSummary
          branch={selectedExistingBranch}
          icon={<GitBranch className="w-3 h-3 shrink-0" aria-hidden="true" />}
        />
      ) : (
        <span className="truncate">Pick a branch to continue</span>
      )
    ) : parsedBranch.fullBranchName && baseBranch ? (
      <BranchSummary base={baseBranch} branch={parsedBranch.fullBranchName} />
    ) : (
      // Submit stays enabled on purpose — clicking it names what is missing,
      // which beats a disabled button that explains nothing. This is what keeps
      // the not-yet-ready state from looking identical to the ready one.
      <span className="truncate">
        {branchLoadError && !isExistingMode
          ? "Branches didn't load, so there's no base to pick"
          : parsedBranch.fullBranchName
            ? "Pick a base branch to continue"
            : "Name the branch to continue"}
      </span>
    );

  // Another host chosen, the footer says what stops its primary, or what
  // became of the last attempt, before the branch it creates.
  // Its id describes the primary while it's unavailable: the footer only wires
  // that itself for an action it renders, and this one is the dialog's own.
  const footerHintId = useId();
  // The branch check runs on every keystroke, so it's only named once it has
  // held the primary long enough to notice, as the field's own spinner is.
  const footerBusy = useDohertyGate(isCheckingBranch || isGeneratingPath);
  const footerHint = (
    <span id={footerHintId} className="flex min-w-0 flex-1 items-center gap-1">
      {placement?.unavailable != null ? (
        <span className="truncate">
          {placement.hostName}: {placement.unavailable}
        </span>
      ) : cloudMachine?.blocked != null ? (
        <span className="truncate">{cloudMachine.blocked}</span>
      ) : handoffAwaitingEnvironments ? (
        <span className="truncate">Loading environments…</span>
      ) : footerBusy && (isCheckingBranch || isGeneratingPath) ? (
        <span className="truncate">
          {isCheckingBranch ? "Checking the branch name…" : "Generating the path…"}
        </span>
      ) : placement?.status === "cancelled" ? (
        <span className="truncate">Nothing created on {placement.hostName}</span>
      ) : (
        outcomeSummary
      )}
    </span>
  );
  // A host name too long to share the row with the branch summary gives the
  // summary its own row rather than squeezing it to nothing.
  const longPlacementHost = (placement?.hostName.length ?? 0) > 20;

  // Without saved recipes the layout silently defaults to a clone of the
  // current one, which can itself start an agent — so once an agent is picked
  // the layout choice is shown too.
  // Another host chosen, the layout is shown too: a silently defaulted clone of
  // this one is a layout that host won't make.
  const showRecipeRow =
    startingLayoutRecipes.length > 0 || firstAgent !== undefined || placementElsewhere;
  // A prompt that can't be sent only earns its three lines while it holds a
  // draft the user needs to see is going nowhere.
  const showPromptRow = firstAgent !== undefined && !(promptBlocked && !firstPrompt.trim());

  // While another host is chosen, what it won't apply is said here, before
  // Create, and its controls are off; the choices are kept for this host.
  const placementSkips = [
    showIssueRow ? "issue" : null,
    hasAnyEnvironments ? "environment" : null,
    "agent",
    showPromptRow ? "prompt" : null,
  ].filter((skip): skip is string => skip !== null);

  // The field says what the chosen host will make. This window's own choice,
  // when that host won't make it, is named as kept rather than shown as set.
  const homeName = placement?.homeName ?? null;
  const recipeChoiceName = (id: string | null, recipe: TerminalRecipe | undefined) =>
    id === CLONE_LAYOUT_ID ? "Clone current layout" : (recipe?.name ?? "No recipe");
  const shownRecipeId = placementElsewhere ? placedRecipeId : selectedRecipeId;
  const shownRecipe = placementElsewhere ? placedRecipe : selectedRecipe;
  const shownRecipeName = recipeChoiceName(shownRecipeId, shownRecipe);
  const recipeUnavailableReason =
    homeName === null
      ? undefined
      : (option: RecipeOption) =>
          option.kind === "clone" || (option.kind === "recipe" && !runsElsewhere(option.recipe))
            ? `${homeName} only`
            : null;
  const placedRecipeNote = (() => {
    if (placementHost === null || homeName === null) return null;
    // "No recipe" isn't anything to keep.
    const kept =
      selectedRecipeId !== null && selectedRecipeId !== placedRecipeId
        ? `${recipeChoiceName(selectedRecipeId, selectedRecipe)} is kept for ${homeName}`
        : null;
    // Why the host isn't running this window's choice, unless another was picked for it.
    const why =
      placedRecipeChoice !== undefined || kept === null
        ? null
        : selectedRecipeId === CLONE_LAYOUT_ID
          ? `${placementHost} can't clone this window's layout`
          : `${placementHost} runs only team recipes`;
    const caveat =
      placedRecipeId !== null
        ? `Runs only if ${placementHost}'s copy of the repository has this recipe`
        : null;
    const sentences = [caveat ?? why, kept].filter((part): part is string => part !== null);
    if (sentences.length === 0) return null;
    return sentences.length === 1 ? sentences[0] : `${sentences.join(". ")}.`;
  })();
  const placedRecipeNoteId = useId();

  // Said once, above the first of the rows it turns off: the agent's when no
  // issue or environment row comes before the Recipe row.
  const placementSetupNoteFirst = showIssueRow || hasAnyEnvironments;
  // A new machine keeps the issue (it's linked here), but nothing here runs for the worktree.
  const machineSkips = [
    hasAnyEnvironments ? "environment" : null,
    showRecipeRow ? "recipe" : null,
    "agent",
    showPromptRow ? "prompt" : null,
  ].filter((skip): skip is string => skip !== null);
  const newMachineNote = cloudMachine !== null && (
    <div className="col-span-2" data-testid="new-machine-setup-note">
      <Callout severity="info">
        <p>
          The {setupList.format(machineSkips)} {machineSkips.length === 1 ? "is" : "are"} off for a
          new machine. Your {machineSkips.length === 1 ? "choice is" : "choices are"} kept for{" "}
          {cloudMachine.homeName}.
        </p>
      </Callout>
    </div>
  );
  const placementSetupNote = placementHost !== null && homeName !== null && (
    <div className="col-span-2" data-testid="placement-setup-note">
      <Callout severity="info">
        <p>
          The {setupList.format(placementSkips)} {placementSkips.length === 1 ? "is" : "are"} off on{" "}
          {placementHost}. Your {placementSkips.length === 1 ? "choice is" : "choices are"} kept for{" "}
          {homeName}.
        </p>
      </Callout>
    </div>
  );

  // A Host change that changes the starting layout is said without moving
  // focus off the Host select, even when coming back hides the Recipe row.
  const shownRecipeRef = useRef({ host: placementHost, id: shownRecipeId });
  useEffect(() => {
    const previous = shownRecipeRef.current;
    shownRecipeRef.current = { host: placementHost, id: shownRecipeId };
    if (previous.host === placementHost || previous.id === shownRecipeId) return;
    useAnnouncerStore
      .getState()
      .announce(
        placementHost === null
          ? `Recipe: ${shownRecipeName}`
          : `Recipe on ${placementHost}: ${shownRecipeName}`
      );
  }, [placementHost, shownRecipeId, shownRecipeName]);

  // The Base row's hint. A PR's head is the source, so it is shown, not
  // offered: a different base under "Check out" would build the branch from
  // somewhere the PR isn't. Nothing to pick from when the list failed to load.
  // With neither a notice nor a note there is no hint row at all, since an empty
  // one still costs the 8px a hint sits below its control.
  const baseHintNotice = branchLoadNotice ?? fieldError("base-branch");
  const showBaseHintNote = initialPR ? !prBranchUnavailable : !branchLoadError;

  // Same flags the real sections are built from, so the skeleton is the shape
  // that is actually about to render rather than a generic three-block guess.
  // Rows are modelled individually because a `hint` occupies its own grid row —
  // counting only label/control pairs made Name jump down on resolve.
  //
  // Labels are real text, not bones: they are known before anything loads, and
  // the label rail is sized by them — bones of a guessed width set a different
  // rail and every field jumped sideways on resolve.
  const skeletonSections: { title: string; rows: (string | null)[] }[] = [
    {
      title: "Branch",
      rows: isExistingMode ? ["Branch"] : ["Base", null, "Name"],
    },
    { title: "Destination", rows: ["Path"] },
    {
      title: "Setup",
      rows: [
        showIssueRow ? "Issue" : null,
        hasAnyEnvironments ? "Environment" : null,
        showRecipeRow ? "Recipe" : null,
        "Agent",
        showPromptRow ? "Prompt" : null,
      ].filter((row): row is string => row !== null),
    },
  ];

  // Built from the same flags as the resolved form and rendered in the same
  // FormGrid, so the branch list resolving swaps content in without moving
  // anything. A fixed-shape skeleton would guess the section list wrong
  // whenever Setup is empty or carries extra rows. Bones pulse at once: they
  // only mount as a skeleton once the onset gate has already been waited out.
  const branchPlaceholder = (
    <FormGrid>
      {skeletonSections.map((section) => (
        <FormSection
          key={section.title}
          title={section.title}
          note={section.title === "Setup" ? "Optional" : undefined}
          // The real switch, inert: the header row keeps its height and
          // the rule its length, so the Branch heading doesn't move.
          action={
            section.title === "Branch" &&
            !initialPR && <BranchModeControl branchMode={branchMode} onChange={() => {}} disabled />
          }
        >
          {section.rows.map((row, index) =>
            row === null ? (
              // h-4, not h-3: the resolved hint row is as tall as its 16px
              // checkbox, and 12px here grew the row by 4px on resolve.
              <SkeletonBone key={index} immediate className={cn(HINT_CELL, "h-4 w-44")} />
            ) : (
              <Fragment key={index}>
                <span className="text-xs text-text-secondary">{row}</span>
                <SkeletonBone
                  immediate
                  className={row === "Prompt" ? "h-[76px] w-full" : "h-8 w-full"}
                />
              </Fragment>
            )
          )}
        </FormSection>
      ))}
    </FormGrid>
  );

  return (
    <>
      <AppDialog
        isOpen={isOpen}
        onClose={onClose}
        onBeforeClose={handleBeforeClose}
        size="lg"
        // The surface holds focus until the form is in, rather than a footer
        // button taking it for the frames before the branch field mounts.
        initialFocus={branchBody === "form" ? undefined : "surface"}
        data-testid="new-worktree-dialog"
      >
        <AppDialog.Header>
          {/* Neutral, not accent: the header glyph is decoration, and the primary
            action is this region's one load-bearing signal. */}
          <AppDialog.Title icon={<FolderGit2 className="w-4 h-4 text-text-secondary" />}>
            {initialPR ? "Check out PR branch" : "Create worktree"}
          </AppDialog.Title>
          <AppDialog.CloseButton />
        </AppDialog.Header>

        <AppDialog.Body className="space-y-5">
          {initialPR && <PrHeader pr={initialPR} />}
          {branchBody === "skeleton" ? (
            <Skeleton label="Loading branches">{branchPlaceholder}</Skeleton>
          ) : branchBody === "reserve" ? (
            // Inside the onset gate nothing is drawn, but the form's footprint
            // is held: the dialog has no fixed height, and opening short to
            // grow when the branches land would move everything in it.
            <div aria-hidden="true" inert className="invisible">
              {branchPlaceholder}
            </div>
          ) : (
            // A refetch keeps the form on screen through the onset gate, but
            // out of reach: a field touched against the emptied list would
            // stop the reloaded one from seeding the base.
            <div className="space-y-5" inert={branchesPending || undefined}>
              <FormGrid>
                <FormSection
                  title="Branch"
                  action={
                    !initialPR && (
                      <BranchModeControl
                        branchMode={branchMode}
                        onChange={handleBranchModeChange}
                      />
                    )
                  }
                >
                  {!isExistingMode && (
                    <FormRow
                      label="Base"
                      htmlFor="base-branch"
                      hint={
                        (baseHintNotice || showBaseHintNote) && (
                          <div className="flex flex-col gap-2">
                            {baseHintNotice}
                            {showBaseHintNote &&
                              (initialPR ? (
                                <span
                                  id="base-branch-pr-note"
                                  className="text-xs text-text-secondary"
                                >
                                  Set by pull request #{initialPR.number}
                                </span>
                              ) : (
                                <label className="flex w-fit cursor-pointer items-center gap-2 text-xs text-text-secondary hover:text-text-primary">
                                  <Checkbox
                                    id="from-remote"
                                    checked={fromRemote}
                                    onCheckedChange={(checked) => {
                                      baseBranchTouchedRef.current = true;
                                      setFromRemote(checked === true);
                                    }}
                                  />
                                  Create from remote branch
                                </label>
                              ))}
                          </div>
                        )
                      }
                    >
                      <BaseBranchCombobox
                        baseBranch={baseBranch}
                        controller={baseBranchPicker}
                        errorField={errors.errorField}
                        disabled={!!initialPR}
                        unavailableLabel={
                          prBranchUnavailable ? "Pull request branch unavailable" : undefined
                        }
                        describedBy={
                          initialPR && showBaseHintNote ? "base-branch-pr-note" : undefined
                        }
                      />
                    </FormRow>
                  )}

                  {isExistingMode ? (
                    <FormRow
                      label="Branch"
                      htmlFor="existing-branch"
                      hint={branchLoadNotice ?? fieldError("existing-branch")}
                    >
                      <ExistingBranchPicker
                        selectedBranch={selectedExistingBranch}
                        controller={existingBranchPicker}
                        errorField={errors.errorField}
                      />
                    </FormRow>
                  ) : (
                    <FormRow
                      label="Name"
                      htmlFor="new-branch"
                      hint={
                        fieldError("new-branch") ??
                        (branchWasAutoResolved && <BranchResolvedHint />)
                      }
                    >
                      <NewBranchInput
                        value={branchInput}
                        onChange={handleBranchInputChange}
                        onBlur={handleBranchInputBlur}
                        isCheckingBranch={isCheckingBranch}
                        errorField={errors.errorField}
                        branchWasAutoResolved={branchWasAutoResolved}
                        prefixPickerOpen={prefixPickerOpen}
                        onPrefixPickerOpenChange={setPrefixPickerOpen}
                        prefixSuggestions={prefixSuggestions}
                        prefixSelectedIndex={prefixSelectedIndex}
                        onPrefixKeyDown={handlePrefixKeyDown}
                        onPrefixSelect={handlePrefixSelectWrap}
                        onPrefixCursorChange={setPrefixSelectedIndex}
                        onPrefixInputFocus={handleBranchInputFocus}
                        prefixListRef={prefixListRef}
                        inputRef={newBranchInputRef}
                      />
                    </FormRow>
                  )}
                </FormSection>

                <FormSection title="Destination">
                  {/* The machine first, then the path on it. */}
                  <LazyWorktreePlacementRow
                    projectId={currentProject?.id ?? null}
                    rootPath={rootPath}
                    worktreePath={worktreePath}
                    getDraft={getPlacementDraft}
                    onLeave={onClose}
                    onCommitChange={setPlacement}
                    onCloudChange={setCloudMachine}
                  />
                  {placement ? (
                    // This machine's folder picker can't reach another host's
                    // disk: the path is shown as that host lays it out.
                    <FormRow label="Path" hint={fieldError("worktree-path")}>
                      {/* With no field box around it, the note rides the value's
                          own line rather than a hint row that would float under it;
                          the note gives way first when the row is short. */}
                      <p
                        className="flex h-8 min-w-0 items-center gap-2 text-xs"
                        data-testid="placed-worktree-path"
                      >
                        {placement.relativePath !== null ? (
                          <>
                            <span className="max-w-full shrink-0 truncate font-mono text-text-primary">
                              {placement.relativePath}
                            </span>
                            <span className="min-w-0 truncate text-text-secondary">
                              {placement.relativePath.startsWith("../") ? "Beside" : "Inside"} the
                              project on {placement.hostName}
                            </span>
                          </>
                        ) : (
                          <span className="truncate text-text-secondary">
                            Where {placement.hostName} puts new worktrees
                          </span>
                        )}
                      </p>
                    </FormRow>
                  ) : (
                    <FormRow
                      label="Path"
                      htmlFor="worktree-path"
                      hint={
                        fieldError("worktree-path") ?? (pathWasAutoResolved && <PathResolvedHint />)
                      }
                    >
                      <WorktreePathPicker
                        value={worktreePath}
                        onChange={handleWorktreePathChange}
                        isGeneratingPath={isGeneratingPath}
                        errorField={errors.errorField}
                        pathWasAutoResolved={pathWasAutoResolved}
                        onBrowseClick={handleBrowseClick}
                      />
                    </FormRow>
                  )}
                </FormSection>

                <FormSection title="Setup" note="Optional">
                  {placementSetupNoteFirst && placementSetupNote}
                  {newMachineNote}

                  {showIssueRow && (
                    <FormRow
                      label="Issue"
                      hint={
                        canAssignIssue && (
                          <AssignIssueToggle
                            assignWorktreeToSelf={assignWorktreeToSelf}
                            onSetAssignWorktreeToSelf={setAssignWorktreeToSelf}
                            currentUser={currentUser}
                            currentUserAvatar={currentUserAvatar}
                            disabled={placementElsewhere}
                          />
                        )
                      }
                    >
                      <IssueLinkerView
                        projectPath={rootPath}
                        selectedIssue={selectedIssue}
                        onSelectIssue={handleIssueSelectWrapper}
                        onPickerOpenChange={setIssuePickerOpen}
                        disabled={placementElsewhere}
                      />
                    </FormRow>
                  )}

                  {hasAnyEnvironments && (
                    <FormRow
                      label="Environment"
                      selfLabelled
                      hint={
                        worktreeMode !== "local" &&
                        !setupOff && (
                          <div className="flex min-w-0 flex-col gap-1.5">
                            <EnvironmentHint worktreeMode={worktreeMode} />
                            {machineHandoffOffered && (
                              <OpenOnMachineToggle
                                worktreeMode={worktreeMode}
                                checked={openOnMachine}
                                onCheckedChange={(checked) =>
                                  setOpenOnMachineFor(checked ? worktreeMode : null)
                                }
                              />
                            )}
                          </div>
                        )
                      }
                    >
                      <EnvironmentRadioGroup
                        worktreeMode={worktreeMode}
                        onChange={setWorktreeMode}
                        resourceEnvironments={resourceEnvironments}
                        hasAnyEnvironments={hasAnyEnvironments}
                        describedBy={
                          worktreeMode !== "local" && !setupOff ? "environment-hint" : undefined
                        }
                        disabled={setupOff}
                      />
                    </FormRow>
                  )}

                  {showRecipeRow && (
                    <FormRow
                      label="Recipe"
                      htmlFor="recipe-selector-trigger"
                      hint={
                        placedRecipeNote && (
                          <p
                            id={placedRecipeNoteId}
                            className="text-xs text-balance text-text-secondary"
                            data-testid="placed-recipe-note"
                          >
                            {placedRecipeNote}
                          </p>
                        )
                      }
                    >
                      <RecipePickerPopover
                        recipes={startingLayoutRecipes}
                        selectedRecipeId={shownRecipeId}
                        selectedRecipe={shownRecipe}
                        defaultRecipeId={defaultRecipeId}
                        open={recipePickerOpen}
                        onOpenChange={setRecipePickerOpen}
                        onSelectRecipe={handleRecipeSelect}
                        onMarkTouched={() => {
                          if (!placementElsewhere) markTouched("recipe");
                        }}
                        disabled={newMachine || openOnMachineChosen}
                        listId="recipe-selector"
                        describedBy={placedRecipeNote ? placedRecipeNoteId : undefined}
                        unavailableReason={recipeUnavailableReason}
                      />
                    </FormRow>
                  )}

                  {!placementSetupNoteFirst && placementSetupNote}

                  <FormRow
                    label="Agent"
                    htmlFor="first-agent-selector-trigger"
                    hint={
                      promptBlocked &&
                      !setupOff &&
                      !openOnMachineChosen && (
                        <p
                          id="first-agent-conflict"
                          className="text-xs text-balance text-text-secondary"
                          role="status"
                          aria-live="polite"
                        >
                          {cloneStartsAgent ? "The cloned layout" : "This recipe"} already starts an
                          agent, so {firstAgent.name} won&apos;t start
                          {firstPrompt.trim() ? " or receive your prompt" : ""}
                        </p>
                      )
                    }
                  >
                    <AgentPickerPopover
                      agents={agentOptions}
                      selectedAgentId={firstAgent?.id ?? null}
                      open={agentPickerOpen}
                      onOpenChange={setAgentPickerOpen}
                      onSelectAgent={handleFirstAgentSelect}
                      listId="first-agent-selector"
                      describedBy={
                        promptBlocked && !setupOff && !openOnMachineChosen
                          ? "first-agent-conflict"
                          : undefined
                      }
                      disabled={setupOff || openOnMachineChosen}
                    />
                  </FormRow>

                  {showPromptRow && (
                    <FormRow
                      label="Prompt"
                      htmlFor="first-agent-prompt"
                      // On the first line of text, not the middle of three.
                      labelClassName="self-start mt-2.5"
                      hint={
                        selectedIssue && (
                          <IssuePromptToggle
                            issueRef={issuePromptRef(selectedIssue)}
                            checked={includeIssue}
                            onCheckedChange={handleIncludeIssueChange}
                            disabled={promptBlocked || setupOff || openOnMachineChosen}
                            state={issuePrompt.state}
                            onRetry={issuePrompt.retry}
                          />
                        )
                      }
                    >
                      <Textarea
                        id="first-agent-prompt"
                        data-testid="first-agent-prompt"
                        rows={3}
                        value={firstPrompt}
                        onChange={(e) => setFirstPrompt(e.target.value)}
                        placeholder="First task for the agent (optional)"
                        disabled={promptBlocked || setupOff || openOnMachineChosen}
                        aria-describedby={
                          promptBlocked && !setupOff && !openOnMachineChosen
                            ? "first-agent-conflict"
                            : undefined
                        }
                      />
                    </FormRow>
                  )}
                </FormSection>
              </FormGrid>

              {initialPR && prBranchUnavailable && (
                <Callout
                  severity="error"
                  title="Couldn't fetch the pull request's branch"
                  action={
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => setBranchLoadAttempt((n) => n + 1)}
                    >
                      Retry
                    </Button>
                  }
                >
                  <p>
                    <span className="font-mono">{initialPR.headRef ?? "unknown"}</span> didn&apos;t
                    come down from the remote. Fetch it in a terminal, then retry.
                  </p>
                </Callout>
              )}

              {/* An error about one field sits under that field; this is for the
                  rest — a branch list or folder picker that failed. */}
              {errors.validationError && errors.errorField === null && (
                <Callout severity="error" id="validation-error" role="alert">
                  <p>{errors.validationError}</p>
                </Callout>
              )}
            </div>
          )}
        </AppDialog.Body>

        <AppDialog.Footer hint={footerHint} hintPlacement={longPlacementHost ? "above" : "inline"}>
          <div className={cn("flex items-center gap-3 shrink-0", longPlacementHost && "ml-auto")}>
            <Button variant="ghost" onClick={handleRequestClose}>
              Cancel
            </Button>
            <Button
              variant="contrast"
              loading={placementPending}
              onClick={(event) => {
                if (!submitDisabled) submit(event);
              }}
              aria-disabled={submitDisabled || undefined}
              aria-describedby={submitDisabled ? footerHintId : undefined}
              className={cn(submitDisabled && ARIA_DISABLED_CLASSES)}
              aria-keyshortcuts="Meta+Enter Control+Enter"
              data-testid="create-worktree-button"
            >
              {placement ? (
                <span className={cn("truncate", longPlacementHost ? "max-w-96" : "max-w-60")}>
                  {initialPR ? "Check out on" : "Create on"} {placement.hostName}
                </span>
              ) : newMachine ? (
                initialPR ? (
                  "Check out on new machine"
                ) : (
                  "Create on new machine"
                )
              ) : initialPR ? (
                "Check out"
              ) : (
                "Create worktree"
              )}
              {/* Hidden from the name: `aria-keyshortcuts` already says it. */}
              <span className="inline-flex" aria-hidden="true">
                <KbdChord shortcut="Cmd+Enter" density="compact" foreground="inverse" />
              </span>
            </Button>
          </div>
        </AppDialog.Footer>
      </AppDialog>

      <ConfirmDialog
        isOpen={isDiscardConfirmOpen}
        onClose={closeDiscardConfirm}
        variant="destructive"
        zIndex="nested"
        title={discardTarget ? `Discard changes to '${discardTarget}'?` : "Discard changes?"}
        description="The branch, destination and setup you've chosen aren't kept, and nothing is created."
        confirmLabel="Discard changes"
        onConfirm={() => {
          closeDiscardConfirm();
          onClose();
        }}
      />
    </>
  );
}
