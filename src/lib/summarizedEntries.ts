import {
  createSafeStringStorage,
  readLocalStorageItemSafely,
  safeJSONParse,
  type SafeStringStorage,
} from "@/store/persistence/safeStorage";

const SUMMARIZED_ENTRIES_STORAGE_KEY = "daintree-summarized-notifications";
/** As many as the inbox holds, so no id is forgotten while its row may still be listed. */
const MAX_IDS = 200;

let storage: SafeStringStorage | null = null;

/**
 * The inbox entries a re-entry summary already reported, in any project view.
 *
 * Views share the storage partition but each holds its own copy of the inbox,
 * and one that was frozen can file a broadcast row late, under the id its
 * siblings used but at a time of its own. The id is what stays the same, so a
 * row is held to one summary by it (#18583).
 */
export function readSummarizedEntryIds(): Set<string> {
  const stored = safeJSONParse<unknown>(
    readLocalStorageItemSafely(SUMMARIZED_ENTRIES_STORAGE_KEY),
    { store: "summarizedEntries", key: SUMMARIZED_ENTRIES_STORAGE_KEY },
    null,
  );
  if (!Array.isArray(stored)) return new Set();
  return new Set(stored.filter((id): id is string => typeof id === "string"));
}

/** Only the one view a return is sent to writes, so no two views race here. */
export function recordSummarizedEntryIds(ids: readonly string[]): void {
  const all = readSummarizedEntryIds();
  for (const id of ids) all.add(id);
  storage ??= createSafeStringStorage();
  storage.setItem(
    SUMMARIZED_ENTRIES_STORAGE_KEY,
    JSON.stringify([...all].slice(-MAX_IDS)),
  );
}
