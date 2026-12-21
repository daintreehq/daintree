import { useId, useMemo, useRef, useState } from "react";
import { ChevronDown, Check } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { selectTriggerVariants } from "@/components/ui/select";
import { PALETTE_ROW_CLASS } from "@/components/ui/paletteRowStyles";
import type { AgentPreset } from "@/config/agents";
import type { ShippedPresets } from "@/utils/shippedPresets";

/**
 * Preset selector — replaces the native `<select>` + `<optgroup>` that can't
 * render color swatches inline. A Popover listbox with a colour dot per preset
 * and grouped sections ("CCR routes" / "Project shared" / the ones the agent comes
 * with, credited to their plugin / "Custom").
 *
 * No search input — preset lists are small (typically 2-6 items). If this
 * grows past ~15 the AgentSelectorDropdown filter pattern can be ported.
 */

export interface PresetSelectorProps {
  selectedPresetId: string | undefined;
  allPresets: AgentPreset[];
  ccrPresets: AgentPreset[];
  /** Per-team shared presets sourced from `.daintree/presets/`. Defaults to empty. */
  projectPresets?: AgentPreset[];
  /** The presets the agent comes with (#18545), less those another source wins. */
  shippedPresets?: ShippedPresets;
  customPresets: AgentPreset[];
  /** The selected id isn't in the lists because its presets haven't loaded, not because it's gone. */
  selectionLoading?: boolean;
  /** Marks the option that new sessions launch with (`null` = the agent default); omitted, nothing is marked. */
  launchPresetId?: string | null;
  triggerTestId?: string;
  onChange: (presetId: string | undefined) => void;
  agentColor: string;
  /** Wires the trigger to the row label that names it. */
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}

type Item = {
  id: string;
  label: string;
  color: string;
  source: "default" | "ccr" | "project" | "shipped" | "custom" | "loading";
};

const DEFAULT_LABEL = "Default settings";
const LOADING_LABEL = "Loading saved preset…";

function stripCcrPrefix(name: string): string {
  return name.replace(/^CCR:\s*/, "");
}

export function PresetSelector({
  selectedPresetId,
  allPresets: _allPresets,
  ccrPresets,
  projectPresets = [],
  shippedPresets,
  customPresets,
  selectionLoading = false,
  launchPresetId,
  triggerTestId = "preset-selector-trigger",
  onChange,
  agentColor,
  "aria-labelledby": ariaLabelledBy,
  "aria-describedby": ariaDescribedBy,
}: PresetSelectorProps) {
  const [open, setOpen] = useState(false);
  const listboxId = useId();
  const valueId = useId();
  const listboxRef = useRef<HTMLDivElement>(null);

  const selectedItem = useMemo((): Item => {
    if (!selectedPresetId) {
      return { id: "", label: DEFAULT_LABEL, color: agentColor, source: "default" };
    }
    // Match precedence order from getMergedPresets: custom wins over project
    // wins over CCR on ID collision. Resolve the badge/label against the
    // entry that actually wins so the trigger reflects the effective preset.
    const custom = customPresets.find((f) => f.id === selectedPresetId);
    if (custom) {
      return {
        id: custom.id,
        label: custom.displayTitle ?? custom.name,
        color: custom.color ?? agentColor,
        source: "custom",
      };
    }
    const project = projectPresets.find((f) => f.id === selectedPresetId);
    if (project) {
      return {
        id: project.id,
        label: project.displayTitle ?? project.name,
        color: project.color ?? agentColor,
        source: "project",
      };
    }
    const ccr = ccrPresets.find((f) => f.id === selectedPresetId);
    if (ccr) {
      return {
        id: ccr.id,
        label: ccr.displayTitle ?? stripCcrPrefix(ccr.name),
        color: ccr.color ?? agentColor,
        source: "ccr",
      };
    }
    const shipped = shippedPresets?.presets.find((f) => f.id === selectedPresetId);
    if (shipped) {
      return {
        id: shipped.id,
        label: shipped.displayTitle ?? shipped.name,
        color: shipped.color ?? agentColor,
        source: "shipped",
      };
    }
    // Not loaded yet: still the saved choice, so Default isn't shown as picked.
    if (selectionLoading) {
      return { id: selectedPresetId, label: LOADING_LABEL, color: agentColor, source: "loading" };
    }
    // Stale selection — fall back to default presentation but don't clear
    // state here (the parent clears stale IDs on launch).
    return { id: "", label: DEFAULT_LABEL, color: agentColor, source: "default" };
  }, [
    selectedPresetId,
    ccrPresets,
    projectPresets,
    shippedPresets,
    customPresets,
    selectionLoading,
    agentColor,
  ]);

  // Flat option order, in the order the groups render, for arrow-key movement.
  const options: Item[] = [
    { id: "", label: DEFAULT_LABEL, color: agentColor, source: "default" },
    ...ccrPresets.map((f): Item => ({
      id: f.id,
      label: f.displayTitle ?? stripCcrPrefix(f.name),
      color: f.color ?? agentColor,
      source: "ccr",
    })),
    ...projectPresets.map((f): Item => ({
      id: f.id,
      label: f.displayTitle ?? f.name,
      color: f.color ?? agentColor,
      source: "project",
    })),
    ...(shippedPresets?.presets ?? []).map((f): Item => ({
      id: f.id,
      label: f.displayTitle ?? f.name,
      color: f.color ?? agentColor,
      source: "shipped",
    })),
    ...customPresets.map((f): Item => ({
      id: f.id,
      label: f.displayTitle ?? f.name,
      color: f.color ?? agentColor,
      source: "custom",
    })),
  ];
  const selectedIndex = Math.max(
    0,
    options.findIndex((o) => o.id === (selectedPresetId ?? "") && o.source === selectedItem.source)
  );
  const [activeIndex, setActiveIndex] = useState(selectedIndex);

  const optionDomId = (index: number) => `${listboxId}-option-${index}`;

  const handleSelect = (id: string) => {
    onChange(id || undefined);
    setOpen(false);
  };

  const handleOpenChange = (next: boolean) => {
    if (next) setActiveIndex(selectedIndex);
    setOpen(next);
  };

  // One tab stop: focus sits on the listbox and the arrows move the active option,
  // which `aria-activedescendant` announces. Enter or Space picks it.
  const handleListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const last = options.length - 1;
    const move = (index: number) => {
      e.preventDefault();
      setActiveIndex(index);
      document.getElementById(optionDomId(index))?.scrollIntoView?.({ block: "nearest" });
    };
    switch (e.key) {
      case "ArrowDown":
        move(Math.min(activeIndex + 1, last));
        break;
      case "ArrowUp":
        move(Math.max(activeIndex - 1, 0));
        break;
      case "Home":
        move(0);
        break;
      case "End":
        move(last);
        break;
      case "Enter":
      case " ": {
        const option = options[activeIndex];
        if (option) {
          e.preventDefault();
          handleSelect(option.id);
        }
        break;
      }
    }
  };

  const renderOption = (item: Item, index: number, testid: string) => (
    <PresetOption
      key={`${item.source}-${item.id}`}
      domId={optionDomId(index)}
      item={item}
      isSelected={item.source === selectedItem.source && item.id === selectedItem.id}
      isActive={index === activeIndex}
      isLaunch={launchPresetId !== undefined && item.id === (launchPresetId ?? "")}
      onSelect={handleSelect}
      onHover={() => setActiveIndex(index)}
      testid={testid}
    />
  );

  const ccrStart = 1;
  const projectStart = ccrStart + ccrPresets.length;
  const shippedStart = projectStart + projectPresets.length;
  const customStart = shippedStart + (shippedPresets?.presets.length ?? 0);

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-expanded={open}
          aria-haspopup="listbox"
          // The row label names the control; the value span says what it is set to.
          aria-labelledby={ariaLabelledBy ? `${ariaLabelledBy} ${valueId}` : undefined}
          aria-describedby={ariaDescribedBy}
          // A select's field chrome, focus-visible ring included: Radix hands focus
          // back to the trigger when the list closes, so a `focus:` indicator
          // would stay lit after every pick.
          className={selectTriggerVariants()}
          data-testid={triggerTestId}
        >
          <span
            className="w-2.5 h-2.5 rounded-full shrink-0 border border-border-default"
            style={{ backgroundColor: selectedItem.color }}
            aria-hidden="true"
          />
          <span id={valueId} className="flex-1 text-left truncate">
            {selectedItem.label}
          </span>
          <ChevronDown
            data-animated-chevron
            size={14}
            aria-hidden="true"
            className={cn(
              "shrink-0 text-text-secondary transition-transform duration-150 ease-out",
              open && "rotate-180"
            )}
          />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={4}
        motion="drop"
        className="p-1"
        style={{ width: "var(--radix-popover-trigger-width)" }}
        data-testid="preset-selector-listbox"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          listboxRef.current?.focus();
          // Bring the current preset's row into view on opening.
          document.getElementById(optionDomId(activeIndex))?.scrollIntoView?.({ block: "nearest" });
        }}
      >
        <div
          ref={listboxRef}
          id={listboxId}
          role="listbox"
          aria-label="Preset"
          tabIndex={0}
          aria-activedescendant={optionDomId(activeIndex)}
          onKeyDown={handleListKeyDown}
          // eslint-disable-next-line component-contract/no-unpaired-outline-suppression -- focus is drawn on the aria-activedescendant option by PALETTE_ROW_CLASS (the highlight fill)
          className="overflow-y-auto max-h-80 focus:outline-hidden"
        >
          {renderOption(options[0]!, 0, "preset-option-default")}
          {ccrPresets.length > 0 && (
            <div role="group" aria-label="CCR routes">
              <Divider label="CCR routes" />
              {options
                .slice(ccrStart, projectStart)
                .map((item, i) => renderOption(item, ccrStart + i, `preset-option-${item.id}`))}
            </div>
          )}
          {projectPresets.length > 0 && (
            <div role="group" aria-label="Project shared">
              <Divider label="Project shared" />
              {options
                .slice(projectStart, shippedStart)
                .map((item, i) =>
                  renderOption(item, projectStart + i, `preset-option-project-${item.id}`)
                )}
            </div>
          )}
          {shippedPresets && (
            <div role="group" aria-label={shippedPresets.label}>
              <Divider label={shippedPresets.label} testid="preset-group-shipped" />
              {options
                .slice(shippedStart, customStart)
                .map((item, i) =>
                  renderOption(item, shippedStart + i, `preset-option-shipped-${item.id}`)
                )}
            </div>
          )}
          {customPresets.length > 0 && (
            <div role="group" aria-label="Custom">
              <Divider label="Custom" />
              {options
                .slice(customStart)
                .map((item, i) => renderOption(item, customStart + i, `preset-option-${item.id}`))}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function Divider({ label, testid }: { label: string; testid?: string }) {
  return (
    <div
      className="truncate px-2 pt-2 pb-1 text-xs font-medium text-text-secondary"
      data-testid={testid ?? `preset-group-${label.toLowerCase().replace(/\s+/g, "-")}`}
      aria-hidden="true"
    >
      {label}
    </div>
  );
}

function PresetOption({
  domId,
  item,
  isSelected,
  isActive,
  isLaunch,
  onSelect,
  onHover,
  testid,
}: {
  domId: string;
  item: Item;
  isSelected: boolean;
  isActive: boolean;
  isLaunch: boolean;
  onSelect: (id: string) => void;
  onHover: () => void;
  testid?: string;
}) {
  return (
    <div
      id={domId}
      role="option"
      // The palettes' contract: `aria-selected` is the row Enter acts on, and the
      // shared row class draws it as the highlight fill. The committed value is
      // `aria-current` with a check mark, so the two never compete for one
      // treatment.
      aria-selected={isActive}
      aria-current={isSelected ? "true" : undefined}
      data-testid={testid}
      onClick={() => onSelect(item.id)}
      onPointerMove={onHover}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          onSelect(item.id);
        }
      }}
      className={cn(
        PALETTE_ROW_CLASS,
        "flex items-center gap-2 px-2 py-1.5 rounded-[var(--radius-sm)] cursor-pointer text-sm text-text-primary"
      )}
    >
      <span
        className="w-2.5 h-2.5 rounded-full shrink-0 border border-border-default"
        style={{ backgroundColor: item.color }}
        aria-hidden="true"
      />
      <span className="flex-1 truncate">{item.label}</span>
      {isLaunch && (
        <span className="shrink-0 text-xs text-text-secondary" data-testid="preset-launch-marker">
          Launch
        </span>
      )}
      {isSelected && <Check size={12} className="shrink-0" aria-hidden="true" />}
    </div>
  );
}
