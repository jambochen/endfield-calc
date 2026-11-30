import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Toaster } from "sonner";
import { TooltipProvider } from "@/components/ui/tooltip";

import { items, recipes, facilities } from "./data";
import { useProductionPlan } from "./hooks/useProductionPlan";
import { usePortrait } from "./hooks/usePortrait";
import AppHeader from "./components/layout/AppHeader";
import MobileNav, { type MobileView } from "./components/layout/MobileNav";
import LeftPanel from "./components/panels/LeftPanel";
import PlanPanel from "./components/panels/PlanPanel";
import BottomDock from "./components/panels/BottomDock";
import PortraitDrawer from "./components/panels/PortraitDrawer";
import ProductionViewTabs from "./components/production/ProductionViewTabs";
import AddTargetDialogGrid from "./components/panels/AddTargetDialogGrid";
import AppFooter from "./components/layout/AppFooter";
import { SettingsSheet } from "./components/settings/SettingsSheet";
import { ThemeProvider } from "./components/ui/theme-provider";
import { useTheme } from "./components/ui/theme-context";
import { DomainSettingsProvider } from "./contexts/DomainSettingsProvider";
import { useDomainSettingsContext } from "./contexts/domain-settings-context";
import type { SettingsFocus } from "./contexts/settings-focus-context";
import { usePlanningRegion } from "./hooks/usePlanningRegion";
import {
  computeTargetGatesForRegion,
  resolveGateAction,
} from "./lib/target-gate-helpers";
import { producibleRaws } from "./data";
import { namespaceStorageKey } from "./lib/storage-namespace";
import type { Item, ItemId } from "./types";
/**
 * Producible raws that actually have a producing recipe in the roster
 * (Xiragen, Inergen — NOT the producer-less ores/sand/muck). Only these
 * are worth surfacing as pickable targets: a raw with no recipe would
 * just mine itself. Static (roster is a module constant), so computed
 * once at load. The Add-Target picker admits these past its region-raw
 * filter so a craftable raw can be requested as a production target.
 */
const producibleRawTargetIds: ReadonlySet<ItemId> = new Set(
  [...producibleRaws].filter((id) =>
    recipes.some((r) => r.outputs.some((o) => o.itemId === id)),
  ),
);

/**
 * Theme-aware Sonner toast portal. Lives inside ThemeProvider so it can
 * read the current theme. Top-right by default to avoid colliding with
 * the bottom-pinned LeftPanel collapse button and the portrait drawer.
 */
function ThemedToaster() {
  const { theme } = useTheme();
  return (
    <Toaster
      theme={theme === "dark" ? "dark" : "light"}
      position="top-right"
      richColors
      closeButton
      duration={4000}
    />
  );
}

/**
 * Inner App body. Reads domain settings from context and derives the
 * AIC-filtered recipe set + targetable item list before threading them
 * into the calc and the picker.
 *
 * Separated from `App` so that `useDomainSettingsContext()` can read
 * the provider's value (the hook errors when called above its provider).
 */
function AppContent() {
  const { i18n } = useTranslation("app");
  const settings = useDomainSettingsContext();

  const region = usePlanningRegion(settings);
  const { availableRecipes, reachableItems, metastorageOnlyItemIds, regionRawMaterials } = region;

  // Items the picker may show as targets: those reachable via the AIC-
  // and chain-filtered recipe set. Forced raws are in `reachableItems`
  // but typically carry `asTarget !== false` to exclude them; the
  // dialog further excludes already-targeted items.
  const targetableItems = useMemo(
    () =>
      items.filter(
        (item) => reachableItems.has(item.id) && item.asTarget !== false,
      ),
    [reachableItems],
  );

  // Per-region target-gate map (item → the AIC techs that gate it in the
  // current factory region). Memoized on `currentDomain` ALONE: it's
  // derived from the maximal-unlock reference set, so live research/roster
  // changes never invalidate it — only a region switch does. Replaces the
  // former build-time generated `targetGates` map.
  const regionTargetGates = useMemo(
    () => computeTargetGatesForRegion(settings.currentDomain),
    [settings.currentDomain],
  );

  // Items the picker shows GREYED: producible in the current factory
  // region but currently unreachable purely because an AIC plan is
  // unresearched (`regionTargetGates` + a resolvable action against live
  // state). Items that can't be made in this region at all have no gate
  // action here and stay hidden. Clicking one navigates Settings to the
  // earliest blocking plan region (see `handleLockedTargetClick`).
  const lockedTargetItems = useMemo(() => {
    const out: Item[] = [];
    for (const item of items) {
      if (item.asTarget === false) continue;
      if (reachableItems.has(item.id)) continue;
      const gate = regionTargetGates.get(item.id);
      if (!gate) continue;
      if (
        resolveGateAction(
          gate,
          settings.currentDomain,
          settings.activeDomains,
          settings.aic.researched,
        )
      ) {
        out.push(item);
      }
    }
    return out;
  }, [
    regionTargetGates,
    reachableItems,
    settings.currentDomain,
    settings.activeDomains,
    settings.aic.researched,
  ]);

  // Of the Metastorage-only items, those that would ALSO become locally
  // producible in the current region once an AIC plan is researched (a
  // resolvable target gate exists). The picker badges these differently
  // from pure imports: you can import one now, OR unlock local production.
  // Subset of `metastorageOnlyItemIds`, so an item is never both.
  const metastorageUnlockableIds = useMemo(() => {
    const out = new Set<ItemId>();
    for (const id of metastorageOnlyItemIds) {
      const gate = regionTargetGates.get(id);
      if (
        gate &&
        resolveGateAction(
          gate,
          settings.currentDomain,
          settings.activeDomains,
          settings.aic.researched,
        )
      ) {
        out.add(id);
      }
    }
    return out;
  }, [
    metastorageOnlyItemIds,
    regionTargetGates,
    settings.currentDomain,
    settings.activeDomains,
    settings.aic.researched,
  ]);

  const {
    targets,
    dialogOpen,
    activeTab,
    plan,
    tableData,
    stats,
    error,
    warnings,
    capIssueCount,
    rawMaterialCapMap,
    handleTargetChange,
    handleTargetRemove,
    handleTargetLockToggle,
    handleBatchAddTargets,
    maxEnabledByTarget,
    maxedIndices,
    optimizeState,
    handleMaximizeTarget,
    handleFitToLimits,
    showFitPill,
    autoFit,
    setAutoFit,
    handleToggleRawMaterial,
    handleRecipeChange,
    handleRecipePinReset,
    handleAddClick,
    setDialogOpen,
    setActiveTab,
    ceilMode,
    setCeilMode,
    binFusion,
    setBinFusion,
    powerSustain,
    setPowerSustain,
    machinesPerVaporizer,
    setMachinesPerVaporizer,
    powerTargets,
    powerSustainUnavailable,
    handleSavePlan,
    handleOpenPlan,
    isLoading,
    pinnedItemIds,
    ineffectivePins,
  } = useProductionPlan(region);

  // Content-keyed (same pattern as `metastorageRouteSig` above): lock
  // toggles produce a new `targets` identity without changing any
  // itemId:rate pair — a fresh Map here would ripple through the tree
  // mappers (and ELK layout) for no visual difference.
  const targetRatesSig = targets
    .map((t) => `${t.itemId}:${t.rate}`)
    .join(",");
  const targetRates = useMemo(
    () => new Map(targets.map((t) => [t.itemId as ItemId, t.rate])),
    // `targetRatesSig` fully captures the map's content (see above).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [targetRatesSig],
  );

  // Optimizer UI signals derived from the single search-state object:
  // per-button spinner (max index / fit), plus mutual exclusion (all
  // optimizer affordances disable while any search runs).
  const maximizingIndex =
    optimizeState?.kind === "max" ? optimizeState.index : null;
  const optimizerBusy = optimizeState !== null;
  const fitRunning = optimizeState?.kind === "fit";
  // Zero-arg wrapper: the manual pill scales ALL unlocked targets (no
  // excluded index — that parameter is for auto-fit / priority-Max).
  const handleFitPillClick = useCallback(() => {
    void handleFitToLimits();
  }, [handleFitToLimits]);

  const isPortrait = usePortrait();

  // Portrait-only top-level view switch (bottom nav). Always lands on
  // Plan — the targets grid is what drives everything, so it's the
  // entry point even for shared/saved plan links (the ticker at the
  // bottom still surfaces live totals; results are one tap away).
  // Deliberately NOT auto-switched after adding targets.
  const [mobileView, setMobileView] = useState<MobileView>("plan");

  // Settings-sheet visibility lives here (not in AppHeader) so both the
  // header gear and the left-rail Options card can open it. Stable
  // callback: LeftPanel / PortraitDrawer are memoised.
  const [settingsOpen, setSettingsOpen] = useState(false);
  const handleOpenSettings = useCallback(() => setSettingsOpen(true), []);

  // Settings-sheet focus request, set when a greyed (locked) target is
  // clicked in the Add-Target picker: resolves the earliest blocking plan
  // region for the current factory region, closes the picker, and opens
  // Settings on that region with the required tech nodes flagged for
  // flashing. The `nonce` re-fires the navigation/flash even when the
  // same target is clicked twice.
  const [settingsFocus, setSettingsFocus] = useState<SettingsFocus | null>(
    null,
  );
  // Monotonic counter for the focus `nonce` — guarantees a fresh value
  // per click (Date.now() could collide within the same millisecond) so
  // the navigation/flash effects always re-fire.
  const focusNonceRef = useRef(0);
  const handleLockedTargetClick = useCallback(
    (itemId: ItemId) => {
      const gate = regionTargetGates.get(itemId);
      if (!gate) return;
      const action = resolveGateAction(
        gate,
        settings.currentDomain,
        settings.activeDomains,
        settings.aic.researched,
      );
      if (!action) return;
      setSettingsFocus({
        nonce: ++focusNonceRef.current,
        domainId: action.domainId,
        techIds: action.techIds,
      });
      setDialogOpen(false);
      setSettingsOpen(true);
    },
    [
      regionTargetGates,
      settings.currentDomain,
      settings.activeDomains,
      settings.aic.researched,
      setDialogOpen,
    ],
  );

  // Clear the focus once the flash has played, so re-opening or
  // re-visiting the region doesn't replay it. A fresh locked-item click
  // sets a new focus (new nonce) and re-triggers.
  useEffect(() => {
    if (!settingsFocus) return;
    const timer = setTimeout(() => setSettingsFocus(null), 2500);
    return () => clearTimeout(timer);
  }, [settingsFocus]);

  const handleLanguageChange = (lang: string) => {
    i18n.changeLanguage(lang);
  };

  return (
    <div className="h-screen flex flex-col p-4 pb-0 gap-4 overflow-x-hidden [@media(orientation:portrait)]:pb-[max(1rem,env(safe-area-inset-bottom))]">
      <AppHeader
        onLanguageChange={handleLanguageChange}
        onSavePlan={handleSavePlan}
        onOpenPlan={handleOpenPlan}
        onOpenSettings={handleOpenSettings}
      />

      <div className={`flex-1 flex gap-4 ${!isPortrait && activeTab === "tree" ? "min-h-96" : "min-h-0"}`}>
        <div className={isPortrait ? "hidden" : "contents"}>
              <LeftPanel
                targets={targets}
                items={items}
                maxEnabledByTarget={maxEnabledByTarget}
                ceilMode={ceilMode}
                onCeilModeChange={setCeilMode}
                autoFit={autoFit}
                onAutoFitChange={setAutoFit}
                powerSustain={powerSustain}
                onPowerSustainChange={setPowerSustain}
                machinesPerVaporizer={machinesPerVaporizer}
                onMachinesPerVaporizerChange={setMachinesPerVaporizer}
                powerTargets={powerTargets}
                powerSustainUnavailable={powerSustainUnavailable}
                onOpenSettings={handleOpenSettings}
                onTargetChange={handleTargetChange}
                onTargetRemove={handleTargetRemove}
                onTargetLockToggle={handleTargetLockToggle}
                onMaximizeTarget={handleMaximizeTarget}
                maximizingIndex={maximizingIndex}
                optimizerBusy={optimizerBusy}
                maxedIndices={maxedIndices}
                showFitPill={showFitPill}
                fitRunning={fitRunning}
                onFitToLimits={handleFitPillClick}
                onAddClick={handleAddClick}
              />
        </div>

        {/* Portrait "Plan" tab panel — the discoverable home for the
            plan console (it used to hide inside the drawer). Second
            simultaneous mount of the PlanPanel next to LeftPanel's
            (the orientation/tab swap is CSS-only), same dual-host
            pattern PortraitDrawer used before. */}
        <div
          className={
            isPortrait && mobileView === "plan"
              ? "flex-1 min-w-0 flex flex-col overflow-y-auto"
              : "hidden"
          }
        >
          <PlanPanel
            targets={targets}
            items={items}
            maxEnabledByTarget={maxEnabledByTarget}
            ceilMode={ceilMode}
            onCeilModeChange={setCeilMode}
            autoFit={autoFit}
            onAutoFitChange={setAutoFit}
            powerSustain={powerSustain}
            onPowerSustainChange={setPowerSustain}
            machinesPerVaporizer={machinesPerVaporizer}
            onMachinesPerVaporizerChange={setMachinesPerVaporizer}
            powerTargets={powerTargets}
            powerSustainUnavailable={powerSustainUnavailable}
            onOpenSettings={handleOpenSettings}
            onTargetChange={handleTargetChange}
            onTargetRemove={handleTargetRemove}
            onTargetLockToggle={handleTargetLockToggle}
            onMaximizeTarget={handleMaximizeTarget}
            maximizingIndex={maximizingIndex}
            optimizerBusy={optimizerBusy}
            maxedIndices={maxedIndices}
            showFitPill={showFitPill}
            fitRunning={fitRunning}
            onFitToLimits={handleFitPillClick}
            onAddClick={handleAddClick}
          />
        </div>

        <div
          className={
            isPortrait && mobileView === "plan" ? "hidden" : "contents"
          }
        >
          <ProductionViewTabs
            plan={plan}
            tableData={tableData}
            items={items}
            recipes={availableRecipes}
            facilities={facilities}
            activeTab={activeTab}
            onTabChange={setActiveTab}
            onRecipeChange={handleRecipeChange}
            onRecipePinReset={handleRecipePinReset}
            onToggleRawMaterial={handleToggleRawMaterial}
            pinnedItemIds={pinnedItemIds}
            ineffectivePins={ineffectivePins}
            targetRates={targetRates}
            ceilMode={ceilMode}
            binFusion={binFusion}
            onBinFusionChange={setBinFusion}
            loading={isLoading}
          />
        </div>
      </div>

      <div className={isPortrait ? "hidden" : "contents"}>
        <BottomDock
          stats={stats}
          facilities={facilities}
          items={items}
          error={error}
          warnings={warnings}
          capIssueCount={capIssueCount}
          ceilMode={ceilMode}
          rawMaterialCapMap={rawMaterialCapMap}
        />
      </div>

      {/* Portrait: stats ticker/drawer on BOTH nav tabs (live feedback
          while adding targets), then the bottom nav itself. */}
      <div className={isPortrait ? "contents" : "hidden"}>
        <PortraitDrawer
          items={items}
          facilities={facilities}
          stats={stats}
          error={error}
          warnings={warnings}
          capIssueCount={capIssueCount}
          rawMaterialCapMap={rawMaterialCapMap}
          ceilMode={ceilMode}
        />
        <MobileNav view={mobileView} onViewChange={setMobileView} />
      </div>

      <AddTargetDialogGrid
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        items={targetableItems}
        lockedItems={lockedTargetItems}
        metastorageOnlyIds={metastorageOnlyItemIds}
        metastorageUnlockableIds={metastorageUnlockableIds}
        existingTargetIds={targets.map((t) => t.itemId)}
        regionRawMaterials={regionRawMaterials}
        producibleRawTargetIds={producibleRawTargetIds}
        onBatchAddTargets={handleBatchAddTargets}
        onLockedItemClick={handleLockedTargetClick}
      />

      <SettingsSheet
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        focus={settingsFocus}
      />

      <AppFooter />
    </div>
  );
}

export default function App() {
  return (
    <ThemeProvider defaultTheme="light" storageKey={namespaceStorageKey("vite-ui-theme")}>
      <DomainSettingsProvider>
        <TooltipProvider>
          <AppContent />
          <ThemedToaster />
        </TooltipProvider>
      </DomainSettingsProvider>
    </ThemeProvider>
  );
}
