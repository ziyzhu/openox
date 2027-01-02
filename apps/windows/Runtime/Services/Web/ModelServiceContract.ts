export const ModelServiceContract = {
  maximumSubmissions: 32,
  maximumResponseBytes: 2_000_000,
  maximumRetainedResponseBytes: 8_000_000,
  list: "listModels",
  start: "startModelGeneration",
  resume: "continueModelGeneration",
  read: "readModelGeneration",
  cancel: "cancelModelGeneration",
  generationIDs: new Set(["startModelGeneration", "continueModelGeneration", "readModelGeneration", "cancelModelGeneration"]),
};

export function isStandardAction(kind: string, id: string) {
  return kind === "web" && ModelServiceContract.generationIDs.has(id);
}

export function exposedActions<T extends { id: string }>(kind: string, actions: T[]) {
  return actions.filter(action => !isStandardAction(kind, action.id));
}
