/**
 * Single source of truth for the **factory domains** (regions) the calc
 * models — today `domain_1` (Valley IV) and `domain_2` (Wuling).
 *
 * A "factory domain" is a `DomainDataTable` entry whose `facTechPackageId`
 * matches a settlement-tech-tree group id (`FacSTTGroupTable`). This is
 * the same filter the AIC extractor has always used; consolidating it here
 * keeps the generated `DomainId` enum (via `extract-ids`) and the domain
 * registry + names (via `extract-aic`) derived from one place.
 */
import { readJson, readJsonWithHashIdsAsStrings } from "./io";
import { tablePath } from "./paths";

export interface FactoryDomain {
  /** e.g. `domain_2`. */
  id: string;
  /** Display order in the settings sheet. */
  sortId: number;
  /** Hex string without `#`, from `domainColor`. */
  color: string;
  /** Localization hash handle for the domain's display name, or null. */
  nameHashId: string | null;
}

interface RawGroup {
  groupId?: string;
}
interface RawDomain {
  domainId: string;
  sortId?: number;
  domainColor?: string;
  facTechPackageId?: string;
  domainName?: { id: string };
}

/**
 * Read the factory domains from the dump, ordered by `sortId`. Reads only
 * (no writes); callers should run `paths.ensureDataDir(...)` first.
 */
export function computeFactoryDomains(): FactoryDomain[] {
  const groups = readJson<Record<string, RawGroup>>(
    tablePath("FacSTTGroupTable"),
  );
  const groupIds = new Set(
    Object.values(groups)
      .map((g) => g.groupId)
      .filter((g): g is string => typeof g === "string"),
  );

  const domains = readJsonWithHashIdsAsStrings<Record<string, RawDomain>>(
    tablePath("DomainDataTable"),
  );

  const out: FactoryDomain[] = [];
  for (const e of Object.values(domains)) {
    if (!e || typeof e !== "object") continue;
    const ftp = e.facTechPackageId;
    if (!ftp || !groupIds.has(ftp)) continue;
    out.push({
      id: e.domainId,
      sortId: e.sortId ?? 0,
      color: e.domainColor ?? "",
      nameHashId: e.domainName?.id ?? null,
    });
  }
  out.sort((a, b) => a.sortId - b.sortId);
  return out;
}
