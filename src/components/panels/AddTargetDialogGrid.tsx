import { useState, useRef, useEffect, useCallback, useMemo, memo } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Search, X, Check, Lock, Truck } from "lucide-react";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/InfoHint";
import type { Item, ItemId } from "@/types";
import { useTranslation } from "react-i18next";
import { getItemName } from "@/lib/i18n-helpers";
import { MAX_TARGETS } from "@/data";
import { tierClasses } from "@/lib/tier-styles";
import { cn } from "@/lib/utils";

/* ── Types ── */

type QueuedItem = { itemId: ItemId; rate: number };

export type AddTargetDialogGridProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: Item[];
  existingTargetIds: ItemId[];
  /**
   * Items the calc treats as raws in the current region — they're
   * filtered out of the picker so users don't accidentally pick a raw
   * as a production target. App.tsx passes
   * `rawAvailabilityByDomain.get(currentDomain)`.
   */
  regionRawMaterials: ReadonlySet<ItemId>;
  /**
   * Producible raws with a real producing recipe (Xiragen et al.). These
   * are admitted PAST the `regionRawMaterials` filter so a craftable raw
   * can be requested as a production target — the LP mines its vent up to
   * cap and crafts the overflow. App.tsx passes the roster-derived set.
   */
  producibleRawTargetIds: ReadonlySet<ItemId>;
  /**
   * Items producible in the current factory region but currently locked
   * behind an unresearched AIC plan. Rendered GREYED after the available
   * items (searchable + tier-filterable); clicking one calls
   * `onLockedItemClick` instead of queueing it.
   */
  lockedItems: Item[];
  /**
   * Items available in the current region ONLY via a Metastorage import
   * route (no local production path). Badged with a transfer symbol on
   * the (still fully addable) available tiles.
   */
  metastorageOnlyIds: ReadonlySet<ItemId>;
  /**
   * Subset of `metastorageOnlyIds` that would ALSO become locally
   * producible here once an AIC plan is researched. Badged in a distinct
   * colour (import now, or unlock local production) vs. pure imports.
   */
  metastorageUnlockableIds: ReadonlySet<ItemId>;
  onBatchAddTargets: (targets: QueuedItem[]) => void;
  /** Navigate to Settings + flash the AIC techs that unlock this item. */
  onLockedItemClick: (itemId: ItemId) => void;
};

/* ── Provenance badge (shared by the tiles + the legend) ── */

/** The picker's non-obvious tile badges, whose meaning the legend explains. */
type ProvenanceKind = "locked" | "import" | "importUnlockable";

/** Fixed legend order + the badge's colour/icon, one source of truth. */
const PROVENANCE_KINDS: readonly ProvenanceKind[] = [
  "locked",
  "import",
  "importUnlockable",
];
const PROVENANCE_BADGE: Record<
  ProvenanceKind,
  { bg: string; Icon: typeof Lock; iconClass: string }
> = {
  locked: { bg: "bg-foreground/70", Icon: Lock, iconClass: "text-background" },
  import: { bg: "bg-cyan-500/85", Icon: Truck, iconClass: "text-white" },
  importUnlockable: { bg: "bg-amber-500/90", Icon: Truck, iconClass: "text-white" },
};

/** English fallbacks for the legend labels (real strings live in `dialog`). */
const LEGEND_FALLBACK: Record<ProvenanceKind, string> = {
  locked: "Locked: research its AIC plan to make it here.",
  import: "Only available via Metastorage Transfer.",
  importUnlockable:
    "Via Metastorage now, or research its AIC plan to make it here.",
};

/**
 * The small round tile badge (lock / cyan truck / amber truck). Rendered
 * both as an absolute overlay on a tile (positioning passed via
 * `className`) and inline in the `InfoHint` legend, so the two never drift.
 */
function ProvenanceBadge({
  kind,
  className,
}: {
  kind: ProvenanceKind;
  className?: string;
}) {
  const { bg, Icon, iconClass } = PROVENANCE_BADGE[kind];
  return (
    <span
      className={cn(
        "w-4.5 h-4.5 rounded-full flex items-center justify-center shadow-sm shrink-0",
        bg,
        className,
      )}
    >
      <Icon className={cn("w-2.5 h-2.5", iconClass)} strokeWidth={2.5} />
    </span>
  );
}

/* ── Main Component ── */

export default function AddTargetDialogGrid({
  open,
  onOpenChange,
  items,
  existingTargetIds,
  regionRawMaterials,
  producibleRawTargetIds,
  lockedItems,
  metastorageOnlyIds,
  metastorageUnlockableIds,
  onBatchAddTargets,
  onLockedItemClick,
}: AddTargetDialogGridProps) {
  const { t } = useTranslation("dialog");
  const searchRef = useRef<HTMLInputElement>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [activeTier, setActiveTier] = useState<number | null>(null);
  const [defaultRate, setDefaultRate] = useState(6);
  const [queue, setQueue] = useState<QueuedItem[]>([]);

  const existingTargetCount = existingTargetIds.length;

  /* Reset state when dialog opens */
  useEffect(() => {
    if (open) {
      setSearchQuery("");
      setActiveTier(null);
      setQueue([]);
      /* auto-focus search after dialog animation */
      const raf = requestAnimationFrame(() => searchRef.current?.focus());
      return () => cancelAnimationFrame(raf);
    }
  }, [open]);

  /* ── Derived data ── */

  const availableItems = useMemo(() => {
    const existingSet = new Set<ItemId>(existingTargetIds);
    return items.filter(
      (item) =>
        !existingSet.has(item.id) &&
        item.asTarget !== false &&
        // Region raws are hidden so users don't pick a raw as a target —
        // EXCEPT producible raws (Xiragen et al.), which have a real
        // producing recipe and are legitimate craft targets.
        (!regionRawMaterials.has(item.id) ||
          producibleRawTargetIds.has(item.id)),
    );
  }, [items, existingTargetIds, regionRawMaterials, producibleRawTargetIds]);

  /* Locked (greyed) items, minus any already added as targets. */
  const lockedPickable = useMemo(() => {
    const existingSet = new Set<ItemId>(existingTargetIds);
    return lockedItems.filter(
      (item) => !existingSet.has(item.id) && item.asTarget !== false,
    );
  }, [lockedItems, existingTargetIds]);

  // Which provenance badges actually occur in the current picker contents,
  // computed from the UNFILTERED sets so the legend doesn't flicker while
  // searching/filtering. The InfoHint legend shows only these (and is
  // hidden entirely when none apply), in PROVENANCE_KINDS order.
  const legendKinds = useMemo(() => {
    let hasImport = false;
    let hasImportUnlockable = false;
    for (const item of availableItems) {
      if (!metastorageOnlyIds.has(item.id)) continue;
      if (metastorageUnlockableIds.has(item.id)) hasImportUnlockable = true;
      else hasImport = true;
      if (hasImport && hasImportUnlockable) break;
    }
    const present: Record<ProvenanceKind, boolean> = {
      locked: lockedPickable.length > 0,
      import: hasImport,
      importUnlockable: hasImportUnlockable,
    };
    return PROVENANCE_KINDS.filter((k) => present[k]);
  }, [
    availableItems,
    lockedPickable,
    metastorageOnlyIds,
    metastorageUnlockableIds,
  ]);

  /* Pre-computed lowercase names to avoid repeated i18n lookups while typing */
  const searchIndex = useMemo(
    () =>
      new Map(
        [...availableItems, ...lockedPickable].map((item) => [
          item.id,
          getItemName(item).toLowerCase(),
        ]),
      ),
    [availableItems, lockedPickable],
  );

  const applyFilter = useCallback(
    (source: Item[]) => {
      let result = source;
      if (activeTier !== null) {
        result = result.filter((item) => item.tier === activeTier);
      }
      if (searchQuery) {
        const q = searchQuery.toLowerCase();
        result = result.filter((item) => {
          const name = searchIndex.get(item.id) ?? "";
          return name.includes(q) || item.id.toLowerCase().includes(q);
        });
      }
      return result;
    },
    [searchIndex, activeTier, searchQuery],
  );

  const filteredItems = useMemo(
    () => applyFilter(availableItems),
    [applyFilter, availableItems],
  );

  /* Locked items are rendered AFTER the available ones, still greyed. */
  const filteredLocked = useMemo(
    () => applyFilter(lockedPickable),
    [applyFilter, lockedPickable],
  );

  /* Tier counts for filter chips — union of available + locked. */
  const tierCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const item of availableItems) {
      counts.set(item.tier, (counts.get(item.tier) ?? 0) + 1);
    }
    for (const item of lockedPickable) {
      counts.set(item.tier, (counts.get(item.tier) ?? 0) + 1);
    }
    return counts;
  }, [availableItems, lockedPickable]);

  const uniqueTiers = useMemo(
    () => [...tierCounts.keys()].sort((a, b) => a - b),
    [tierCounts],
  );

  const queuedIds = useMemo(() => new Set(queue.map((q) => q.itemId)), [queue]);

  const remainingSlots = MAX_TARGETS - existingTargetCount - queue.length;

  /* Refs for stable callbacks (rerender-use-ref-transient-values) */
  const queueRef = useRef(queue);
  queueRef.current = queue;
  // A double-click includes a single click that may already have removed
  // the clicked item. Keep the intended batch, including its edited rate.
  const doubleClickBatch = useRef<QueuedItem[]>([]);
  const defaultRateRef = useRef(defaultRate);
  defaultRateRef.current = defaultRate;

  /* Item lookup map for StagingBar (js-index-maps) */
  const itemMap = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);

  /* ── Handlers ── */

  const toggleItem = useCallback(
    (itemId: ItemId) => {
      const current = queueRef.current;
      if (current.some((entry) => entry.itemId === itemId)) {
        doubleClickBatch.current = current;
        setQueue(current.filter((entry) => entry.itemId !== itemId));
      } else if (current.length + existingTargetCount < MAX_TARGETS) {
        const next = [...current, { itemId, rate: defaultRateRef.current }];
        doubleClickBatch.current = next;
        setQueue(next);
      }
    },
    [existingTargetCount],
  );

  const updateQueueRate = useCallback((itemId: ItemId, rate: number) => {
    setQueue((prev) =>
      prev.map((q) => (q.itemId === itemId ? { ...q, rate } : q)),
    );
  }, []);

  const removeFromQueue = useCallback((itemId: ItemId) => {
    setQueue((prev) => prev.filter((q) => q.itemId !== itemId));
  }, []);

  const submitBatch = useCallback((batch: QueuedItem[]) => {
    if (batch.length === 0 || batch.length + existingTargetCount > MAX_TARGETS) return;
    onBatchAddTargets(batch);
    setQueue([]);
    setSearchQuery("");
    onOpenChange(false);
  }, [existingTargetCount, onBatchAddTargets, onOpenChange]);

  const handleConfirm = useCallback(() => submitBatch(queue), [queue, submitBatch]);
  const handleDoubleClick = useCallback(() => submitBatch(doubleClickBatch.current), [submitBatch]);
  const handleClearQueue = useCallback(() => setQueue([]), []);
  const handleCancel = useCallback(() => onOpenChange(false), [onOpenChange]);

  /* ── Render ── */

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-sm:inset-0 max-sm:max-w-none max-sm:h-dvh max-sm:rounded-none max-sm:translate-x-0 max-sm:translate-y-0 sm:max-w-6xl sm:h-[80vh] flex flex-col gap-0 p-0 overflow-hidden">
        {/* ── Header ── */}
        <DialogHeader className="px-3 sm:px-5 pt-5 pb-0 shrink-0">
          <div className="flex items-center gap-1.5">
            <DialogTitle className="tracking-tight">{t("title")}</DialogTitle>
            {/* Badge legend — touch-reachable (InfoHint opens on tap), shown
                only when the current contents actually carry such badges. */}
            {legendKinds.length > 0 && (
              <InfoHint
                ariaLabel={t("legend.aria", {
                  defaultValue: "What the badges mean",
                })}
              >
                <ul className="space-y-1.5">
                  {legendKinds.map((kind) => (
                    <li key={kind} className="flex items-center gap-2">
                      <ProvenanceBadge kind={kind} />
                      <span>
                        {t(`legend.${kind}`, {
                          defaultValue: LEGEND_FALLBACK[kind],
                        })}
                      </span>
                    </li>
                  ))}
                </ul>
              </InfoHint>
            )}
          </div>
          <DialogDescription className="sr-only">
            {t("dialogDescription")}
          </DialogDescription>
        </DialogHeader>

        {/* ── Search + controls bar ── */}
        <div className="px-3 sm:px-5 pt-4 pb-3 space-y-3 shrink-0">
          {/* Search input */}
          <div className="relative">
            <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
            <Input
              ref={searchRef}
              placeholder={t("searchPlaceholder")}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-10 h-11 text-sm bg-muted/50 border-transparent focus:border-border focus:bg-background transition-colors"
            />
          </div>

          {/* Tier filter chips + default rate */}
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 sm:gap-3">
            <div className="flex items-center gap-1.5 flex-wrap">
              {/* All chip */}
              <button
                onClick={() => setActiveTier(null)}
                className={cn(
                  "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium border transition-all cursor-pointer",
                  activeTier === null
                    ? "bg-foreground text-background border-foreground"
                    : "bg-transparent text-muted-foreground border-border hover:border-foreground/30 hover:text-foreground",
                )}
              >
                {t("tierAll")}
                <span className="opacity-60">
                  {availableItems.length + lockedPickable.length}
                </span>
              </button>

              {uniqueTiers.map((tier) => {
                const tc = tierClasses(tier);
                const isActive = activeTier === tier;
                return (
                  <button
                    key={tier}
                    onClick={() => setActiveTier(isActive ? null : tier)}
                    className={cn(
                      "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium border transition-all cursor-pointer",
                      isActive
                        ? cn(tc.chip, "border-current")
                        : "bg-transparent text-muted-foreground border-border hover:border-foreground/30 hover:text-foreground",
                    )}
                  >
                    <span className={cn("w-1.5 h-1.5 rounded-full", tc.dot)} />
                    {t("tierLabel", { tier: tier + 1 })}
                    <span className="opacity-60">
                      {tierCounts.get(tier) ?? 0}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* Default rate */}
            <div className="flex items-center gap-2 shrink-0">
              <Label className="text-xs text-muted-foreground whitespace-nowrap">
                {t("defaultRate")}
              </Label>
              <Input
                type="number"
                value={defaultRate}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === "") {
                    setDefaultRate(0);
                  } else {
                    const num = Number(val);
                    if (!isNaN(num)) setDefaultRate(num);
                  }
                }}
                onBlur={(e) => {
                  if (e.target.value === "" || Number(e.target.value) < 0) {
                    setDefaultRate(0);
                  }
                }}
                className="h-8 w-20 text-xs text-center font-mono"
                min="0"
                step="1"
              />
              <span className="text-xs text-muted-foreground whitespace-nowrap">
                {t("rateUnit")}
              </span>
            </div>
          </div>
        </div>

        {/* ── Divider ── */}
        <div className="mx-3 sm:mx-5 border-t" />

        {/* ── Item grid ── */}
        <div className="flex-1 min-h-0 overflow-auto px-3 sm:px-5 py-4 [scrollbar-gutter:stable]">
          {filteredItems.length === 0 && filteredLocked.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-full gap-2 text-muted-foreground">
              <img
                src={`${import.meta.env.BASE_URL}images/no-results.png`}
                alt=""
                className="w-32 h-32"
                draggable={false}
              />
              <p className="text-sm">
                {availableItems.length + lockedPickable.length === 0
                  ? t("allItemsAdded")
                  : t("noMatchingItems")}
              </p>
            </div>
          ) : (
            <div className="grid gap-2.5 grid-cols-[repeat(auto-fill,minmax(90px,1fr))]">
              {filteredItems.map((item) => (
                <ItemCell
                  key={item.id}
                  item={item}
                  isQueued={queuedIds.has(item.id)}
                  isDisabled={remainingSlots <= 0 && !queuedIds.has(item.id)}
                  metastorageOnly={metastorageOnlyIds.has(item.id)}
                  metastorageUnlockable={metastorageUnlockableIds.has(item.id)}
                  onToggle={toggleItem}
                  onDoubleClick={handleDoubleClick}
                />
              ))}
              {/* Locked (greyed) items — producible here once their AIC
                  plan is researched; click routes to Settings. */}
              {filteredLocked.map((item) => (
                <ItemCell
                  key={item.id}
                  item={item}
                  isQueued={false}
                  isDisabled={false}
                  locked
                  onToggle={toggleItem}
                  onDoubleClick={handleDoubleClick}
                  onLockedClick={onLockedItemClick}
                />
              ))}
            </div>
          )}
        </div>

        {/* ── Staging queue bar ── */}
        <StagingBar
          queue={queue}
          itemMap={itemMap}
          remainingSlots={remainingSlots}
          onUpdateRate={updateQueueRate}
          onRemove={removeFromQueue}
          onClear={handleClearQueue}
          onConfirm={handleConfirm}
          onCancel={handleCancel}
        />
      </DialogContent>
    </Dialog>
  );
}

/* ── Item grid cell (memoized — rerender-memo) ── */

type ItemCellProps = {
  item: Item;
  isQueued: boolean;
  isDisabled: boolean;
  /** Locked: producible here once its AIC plan is researched. */
  locked?: boolean;
  /** Available here only via a Metastorage import (no local production). */
  metastorageOnly?: boolean;
  /**
   * Metastorage-only AND locally unlockable: importable now, but an AIC
   * plan would also make it producible here. Distinct badge colour + hint.
   */
  metastorageUnlockable?: boolean;
  onToggle: (itemId: ItemId) => void;
  onDoubleClick: (itemId: ItemId) => void;
  /** Called on click when `locked` — routes to Settings instead of queueing. */
  onLockedClick?: (itemId: ItemId) => void;
};

const ItemCell = memo(function ItemCell({
  item,
  isQueued,
  isDisabled,
  locked = false,
  metastorageOnly = false,
  metastorageUnlockable = false,
  onToggle,
  onDoubleClick,
  onLockedClick,
}: ItemCellProps) {
  const tc = tierClasses(item.tier);
  const { t } = useTranslation("dialog");

  const lockedHint = locked
    ? t("lockedItemHint", {
        name: getItemName(item),
        defaultValue:
          "{{name}}: locked. Click to open the AIC plan and see what to research.",
      })
    : undefined;

  const metastorageHint = !metastorageOnly
    ? undefined
    : metastorageUnlockable
      ? t("metastorageUnlockableHint", {
          name: getItemName(item),
          defaultValue:
            "{{name}}: available via Metastorage Transfer now, or research its AIC plan to produce it here.",
        })
      : t("metastorageOnlyHint", {
          name: getItemName(item),
          defaultValue:
            "{{name}}: only available here via Metastorage Transfer.",
        });

  // Locked / metastorage-only tiles surface their hint on the button's title
  // (mouse tooltip) AND aria-label, so keyboard + screen-reader users get it,
  // not just hover (the badge icons are non-interactive). Plain tiles keep the
  // item name as their title and derive their accessible name from the icon
  // alt + label, as before. Both hints embed the item name and are mutually
  // exclusive (an item is never both locked and import-only); locked wins.
  const tileHint = lockedHint ?? metastorageHint;

  return (
    <button
      onClick={(e) => {
        if (locked) {
          if (e.detail === 1) onLockedClick?.(item.id);
          return;
        }
        if (e.detail === 1) onToggle(item.id);
      }}
      onDoubleClick={() => {
        if (!locked) onDoubleClick(item.id);
      }}
      disabled={isDisabled}
      title={tileHint ?? getItemName(item)}
      aria-label={tileHint}
      className={cn(
        "group relative aspect-square rounded-lg overflow-hidden border-l-2 border border-border transition-all duration-150 cursor-pointer",
        tc.border,
        isQueued
          ? cn("ring-2", tc.ring, tc.bg)
          : "hover:shadow-md hover:border-foreground/20 active:scale-[0.97]",
        isDisabled && !isQueued && "opacity-35 cursor-not-allowed",
        // Locked: greyed + desaturated, but still clickable (routes to
        // Settings). The lock badge disambiguates from a queued/disabled
        // tile.
        locked && "opacity-45 saturate-50 hover:opacity-70",
      )}
    >
      {/* Check badge */}
      {isQueued && (
        <div
          className={cn(
            "absolute top-1 right-1 z-20 w-4.5 h-4.5 rounded-full flex items-center justify-center pill-enter shadow-sm",
            tc.dot,
          )}
        >
          <Check className="w-2.5 h-2.5 text-white" strokeWidth={3} />
        </div>
      )}

      {/* Lock badge */}
      {locked && (
        <ProvenanceBadge kind="locked" className="absolute top-1 right-1 z-20" />
      )}

      {/* Metastorage badge (top-LEFT to clear the queued-check slot; an
          imported item can still be queued). Amber when the item is ALSO
          locally unlockable via an AIC plan, cyan for a pure import. The
          hint lives on the button's title + aria-label (above), so hovering
          the icon falls through to it and AT users get it too. */}
      {metastorageOnly && (
        <ProvenanceBadge
          kind={metastorageUnlockable ? "importUnlockable" : "import"}
          className="absolute top-1 left-1 z-20"
        />
      )}

      {/* Icon — fills the cell, z-0 keeps it behind the gradient scrim (z-10) */}
      <div className="absolute inset-1 bottom-5 z-0 flex items-center justify-center">
        {item.iconUrl ? (
          <img
            src={item.iconUrl}
            alt={getItemName(item)}
            className="w-full h-full object-contain drop-shadow-sm transition-transform duration-150 group-hover:scale-110"
            draggable={false}
          />
        ) : (
          <div className="w-10 h-10 bg-muted rounded flex items-center justify-center">
            <span className="text-[9px] text-muted-foreground">?</span>
          </div>
        )}
      </div>

      {/* Name overlay at bottom with tier-colored gradient scrim */}
      <div className="absolute inset-x-0 bottom-0 z-10">
        <div
          className={cn(
            "bg-linear-to-t to-transparent pt-1 pb-1.5 px-1.5",
            tc.gradient,
          )}
        >
          <span className="block text-[11px] leading-tight text-center text-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)] line-clamp-2">
            {getItemName(item)}
          </span>
        </div>
      </div>
    </button>
  );
});

/* ── Staging queue bar ── */

type StagingBarProps = {
  queue: QueuedItem[];
  itemMap: Map<ItemId, Item>;
  remainingSlots: number;
  onUpdateRate: (itemId: ItemId, rate: number) => void;
  onRemove: (itemId: ItemId) => void;
  onClear: () => void;
  onConfirm: () => void;
  onCancel: () => void;
};

const StagingBar = memo(function StagingBar({
  queue,
  itemMap,
  remainingSlots,
  onUpdateRate,
  onRemove,
  onClear,
  onConfirm,
  onCancel,
}: StagingBarProps) {
  const { t } = useTranslation("dialog");
  const hasQueue = queue.length > 0;

  return (
    <div className="shrink-0 border-t bg-muted/30">
      {/* Queue items row — always visible to avoid layout shift */}
      <div className="px-3 sm:px-5 pt-3 pb-0">
        <div className="flex items-center justify-between mb-2">
          <span className="text-xs font-medium text-muted-foreground tracking-wide uppercase">
            {t("queueTitle")}
            <span className="ml-1.5 text-foreground">{queue.length}</span>
          </span>
          {hasQueue && (
            <button
              onClick={onClear}
              className="text-xs text-muted-foreground hover:text-destructive transition-colors cursor-pointer"
            >
              {t("clearQueue")}
            </button>
          )}
        </div>

        <div className="flex gap-2 overflow-x-auto pb-2 min-h-10 [scrollbar-gutter:stable]">
          {queue.map((q) => {
            const item = itemMap.get(q.itemId);
            if (!item) return null;
            const tc = tierClasses(item.tier);

            return (
              <div
                key={q.itemId}
                className={cn(
                  "pill-enter shrink-0 flex items-center gap-2 pl-1.5 pr-1 py-1 rounded-lg border border-foreground/15",
                  tc.bg,
                )}
              >
                {/* Tiny icon */}
                {item.iconUrl && (
                  <img
                    src={item.iconUrl}
                    alt=""
                    className="w-6 h-6 object-contain shrink-0"
                    draggable={false}
                  />
                )}

                {/* Name — hidden on mobile, icon is enough */}
                <span className="hidden sm:inline text-xs whitespace-nowrap max-w-[100px] truncate">
                  {getItemName(item)}
                </span>

                {/* Rate input */}
                <Input
                  type="number"
                  value={q.rate}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === "") {
                      onUpdateRate(q.itemId, 0);
                    } else {
                      const num = Number(val);
                      if (!isNaN(num)) onUpdateRate(q.itemId, num);
                    }
                  }}
                  onFocus={(e) => e.target.select()}
                  onBlur={(e) => {
                    if (e.target.value === "" || Number(e.target.value) < 0) {
                      onUpdateRate(q.itemId, 0);
                    }
                  }}
                  className="h-6 w-14 text-[11px] text-center font-mono px-1 bg-background"
                  min="0"
                  step="1"
                />

                {/* Remove */}
                <button
                  onClick={() => onRemove(q.itemId)}
                  className="p-0.5 rounded hover:bg-destructive/15 hover:text-destructive transition-colors cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {/* Action bar */}
      <div className="px-3 sm:px-5 py-3 flex items-center justify-between">
        <div className="hidden sm:block text-xs text-muted-foreground">
          {remainingSlots <= 0
            ? t("maxReached", { max: MAX_TARGETS })
            : hasQueue
              ? t("hint", {
                  selected: queue
                    .map((q) => {
                      const item = itemMap.get(q.itemId);
                      return item ? getItemName(item) : q.itemId;
                    })
                    .join(", "),
                })
              : t("queueEmpty")}
        </div>

        <div className="flex items-center gap-2 sm:ml-0 ml-auto">
          <Button
            variant="outline"
            size="sm"
            onClick={onCancel}
            className="h-8 px-4 text-xs cursor-pointer"
          >
            {t("cancel")}
          </Button>
          <Button
            size="sm"
            onClick={onConfirm}
            disabled={queue.length === 0}
            className="h-8 px-4 text-xs cursor-pointer"
          >
            {t("addN", { count: queue.length })}
          </Button>
        </div>
      </div>
    </div>
  );
});
