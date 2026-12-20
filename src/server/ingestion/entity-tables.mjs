export const ENTITY_KINDS = Object.freeze(["tender", "award", "contract"]);
export const ENTITY_TABLES = Object.freeze({
  tender: "tender",
  award: "award",
  contract: "contract",
});

export function entityTable(kind) {
  if (!Object.hasOwn(ENTITY_TABLES, kind)) {
    const failure = new Error("NORMALIZATION_FAILED");
    failure.code = "NORMALIZATION_FAILED";
    throw failure;
  }
  return ENTITY_TABLES[kind];
}

export function entityCategory(kind) {
  return `${entityTable(kind)}s`;
}
